import { Worker } from 'node:worker_threads'
import type { BundleRequest, OverviewBundle } from './types.js'

type WorkerResult = OverviewBundle | { processed: number; remaining: number }
type WorkerResponse = { id: number; ok: true; result: WorkerResult } | { id: number; ok: false; error: string }
type Pending = {
  id: number; key?: string; operation: 'compute' | 'catchup'; request?: BundleRequest
  resolve: (result: WorkerResult) => void; reject: (error: Error) => void
}

const CACHE_TTL_MS = 60_000
const cache = new Map<string, { expiresAt: number; value: OverviewBundle }>()
const inFlight = new Map<string, Promise<OverviewBundle>>()
const queue: Pending[] = []
const subscriptions = new Map<string, { tokens: Set<string>; anonymous: boolean }>()
let active: Pending | undefined
let deadline: NodeJS.Timeout | undefined
let stopping = false
let worker: Worker | null = null
let nextId = 1
let rollupTimer: NodeJS.Timeout | null = null

function finish(error?: Error, result?: WorkerResult) {
  clearTimeout(deadline)
  const task = active
  active = undefined
  if (task) error ? task.reject(error) : task.resolve(result!)
}

function spawnWorker(): Worker {
  const isSourceTs = import.meta.url.endsWith('.ts')
  const url = new URL(isSourceTs ? './workerBootstrap.mjs' : './worker.js', import.meta.url)
  const instance = new Worker(url, { execArgv: [], resourceLimits: { maxOldGenerationSizeMb: 192 } })
  instance.on('message', (message: WorkerResponse) => {
    if (worker !== instance || active?.id !== message.id) return
    if (message.ok) finish(undefined, message.result)
    else finish(new Error(message.error))
    next()
  })
  instance.on('error', error => {
    if (worker === instance) void terminateActive(error)
  })
  instance.on('exit', code => {
    if (worker !== instance) return
    worker = null
    finish(new Error('overview worker exited with code ' + code))
    next()
  })
  worker = instance
  return instance
}

async function terminateActive(error: Error) {
  if (stopping) return
  stopping = true
  const instance = worker
  worker = null
  finish(error)
  try { if (instance) await instance.terminate() }
  finally { stopping = false; next() }
}

function next() {
  if (stopping || active || !queue.length) return
  active = queue.shift()!
  const instance = worker ?? spawnWorker()
  const task = active
  deadline = setTimeout(() => void terminateActive(new Error('overview query timeout')), task.operation === 'compute' ? 30_000 : 15_000)
  deadline.unref()
  instance.postMessage({ id: task.id, operation: task.operation, request: task.request })
}

function callWorker(operation: 'compute', request: BundleRequest, key: string): Promise<OverviewBundle>
function callWorker(operation: 'catchup'): Promise<{ processed: number; remaining: number }>
function callWorker(operation: 'compute' | 'catchup', request?: BundleRequest, key?: string): Promise<any> {
  return new Promise((resolve, reject) => {
    queue.push({ id: nextId++, operation, request, key, resolve, reject })
    next()
  })
}

export function subscribeOverview(key: string, uid: number, token?: string) {
  const entry = subscriptions.get(key) ?? { tokens: new Set<string>(), anonymous: false }
  if (token && /^[a-z0-9-]{16,64}$/i.test(token)) entry.tokens.add(uid + ':' + token)
  else entry.anonymous = true
  subscriptions.set(key, entry)
}

export function cancelOverviewSubscription(uid: number, token: string) {
  for (const [key, entry] of subscriptions) {
    if (!entry.tokens.delete(uid + ':' + token) || entry.tokens.size || entry.anonymous) continue
    subscriptions.delete(key)
    inFlight.delete(key)
    const index = queue.findIndex(task => task.key === key)
    if (index >= 0) {
      const [task] = queue.splice(index, 1)
      task.reject(new Error('overview canceled'))
    }
    if (active?.key === key) void terminateActive(new Error('overview canceled'))
  }
}

export function releaseOverviewSubscription(key: string) {
  if (!inFlight.has(key)) subscriptions.delete(key)
}

export async function getOverviewBundle(
  request: BundleRequest,
  options: { cacheKey: string; refresh?: boolean },
): Promise<OverviewBundle> {
  const started = performance.now()
  const existing = inFlight.get(options.cacheKey)
  if (existing) {
    console.log(JSON.stringify({
      type: 'overview_bundle_request', cache: 'coalesced', key: options.cacheKey,
      queue_length: queue.length + (active ? 1 : 0),
    }))
    return existing
  }
  if (!options.refresh) {
    const cached = cache.get(options.cacheKey)
    if (cached && cached.expiresAt > Date.now()) {
      console.log(JSON.stringify({
        type: 'overview_bundle_request', cache: 'hit', key: options.cacheKey,
        total_ms: Math.round(performance.now() - started), data_source: cached.value.data_source,
        generated_at: cached.value.generated_at, queue_length: queue.length + (active ? 1 : 0),
      }))
      return cached.value
    }
  }

  if (inFlight.size >= 8) throw new Error('overview queue full')
  const task = callWorker('compute', request, options.cacheKey).then((value) => {
    for (const [key, entry] of cache) {
      if (entry.expiresAt <= Date.now() || cache.size >= 64) cache.delete(key)
    }
    cache.set(options.cacheKey, { expiresAt: Date.now() + CACHE_TTL_MS, value })
    console.log(JSON.stringify({
      type: 'overview_bundle_request', cache: 'miss', key: options.cacheKey,
      total_ms: Math.round(performance.now() - started), data_source: value.data_source,
      generated_at: value.generated_at, queue_length: queue.length + (active ? 1 : 0),
    }))
    return value
  }).finally(() => {
    if (inFlight.get(options.cacheKey) === task) { inFlight.delete(options.cacheKey); subscriptions.delete(options.cacheKey) }
  })
  inFlight.set(options.cacheKey, task)
  return task
}

export function startOverviewRollupTimer(): void {
  if (rollupTimer) return
  let catchingUp = false
  const tick = () => {
    if (catchingUp) return
    catchingUp = true
    callWorker('catchup').catch((error) => {
      console.error('[overview-rollup] catchup failed', error)
    }).finally(() => { catchingUp = false })
  }
  rollupTimer = setInterval(tick, 30_000)
  rollupTimer.unref()
  setTimeout(tick, 1_000).unref()
}

export async function stopOverviewWorker(): Promise<void> {
  if (rollupTimer) clearInterval(rollupTimer)
  rollupTimer = null
  for (const task of queue.splice(0)) task.reject(new Error('overview stopped'))
  subscriptions.clear()
  if (worker || active) await terminateActive(new Error('overview stopped'))
}

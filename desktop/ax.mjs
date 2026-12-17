import { Worker } from 'node:worker_threads'

const DEFAULT_BUDGET_MS = 150
const CLOSE_GRACE_MS = 300

function roundMs(n) {
  return Math.round(n * 100) / 100
}

// Isolated single-inflight AX collector. Never blocks the main thread, skips
// while busy or stalled, drops late results after timeout, and recovers once
// the worker finishes without spawning extra workers.
export function createAxCollector({
  platform = process.platform,
  WorkerType = Worker,
  workerUrl = new URL('./ax-worker.mjs', import.meta.url),
  workerData = { platform },
  defaultBudgetMs = DEFAULT_BUDGET_MS,
  now = () => performance.now(),
} = {}) {
  let worker = null
  let closed = false
  let closePromise = null
  let nextId = 0
  let inFlight = null
  let stalled = false

  function detachInFlight(entry) {
    if (!entry) return
    clearTimeout(entry.timer)
    if (entry.signal && entry.onAbort) {
      entry.signal.removeEventListener('abort', entry.onAbort)
    }
  }

  function settle(entry, result) {
    if (!entry || entry.settled) return
    entry.settled = true
    detachInFlight(entry)
    entry.resolve(result)
  }

  function handleWorkerFailure(failedWorker, reason) {
    if (worker !== failedWorker) return
    worker = null
    stalled = false
    const active = inFlight
    inFlight = null
    if (active && !active.settled) {
      settle(active, { ok: false, reason, stats: { elapsedMs: roundMs(now() - active.startedAt) } })
    }
  }

  function ensureWorker() {
    if (worker) return worker
    const w = new WorkerType(workerUrl, { workerData })
    worker = w
    w.on('message', (msg) => {
      if (worker !== w || !msg || typeof msg !== 'object') return
      const active = inFlight
      if (!active || active.id !== msg.id) return
      inFlight = null
      stalled = false
      if (active.settled) {
        // Late response after timeout/abort: discard without overwriting current state.
        return
      }
      const result = msg.result && typeof msg.result === 'object' ? msg.result : { ok: false, reason: 'invalid_result' }
      const totalMs = roundMs(now() - active.startedAt)
      result.stats = { ...(result.stats ?? {}), totalMs }
      settle(active, result)
    })
    w.on('error', () => handleWorkerFailure(w, 'worker_error'))
    w.on('exit', () => handleWorkerFailure(w, 'worker_exit'))
    return w
  }

  function dispatch(type, request = {}, signal) {
    if (closed) return Promise.resolve({ ok: false, reason: 'closed', stats: { elapsedMs: 0 } })
    if (platform !== 'darwin') {
      return Promise.resolve({ ok: false, reason: 'unsupported_platform', stats: { elapsedMs: 0 } })
    }
    if (signal?.aborted) {
      return Promise.resolve({ ok: false, reason: 'aborted', stats: { elapsedMs: 0 } })
    }
    if (inFlight) {
      return Promise.resolve({
        ok: false,
        reason: stalled ? 'collector_stalled' : 'busy',
        stats: { elapsedMs: 0 },
      })
    }

    const budgetMs = Math.max(15, request.budgetMs ?? defaultBudgetMs)
    const startedAt = now()
    const sentAt = Date.now()
    const id = (nextId = (nextId + 1) >>> 0 || 1)

    return new Promise((resolve) => {
      const entry = { id, startedAt, resolve, signal, onAbort: null, timer: null, settled: false }
      inFlight = entry

      entry.timer = setTimeout(() => {
        if (inFlight !== entry || entry.settled) return
        stalled = true
        settle(entry, {
          ok: false,
          reason: 'timeout',
          stats: { elapsedMs: roundMs(now() - startedAt), budgetExceeded: true },
        })
      }, budgetMs)
      entry.timer.unref?.()

      if (signal) {
        entry.onAbort = () => {
          if (inFlight !== entry || entry.settled) return
          stalled = true
          settle(entry, {
            ok: false,
            reason: 'aborted',
            stats: { elapsedMs: roundMs(now() - startedAt) },
          })
        }
        signal.addEventListener('abort', entry.onAbort, { once: true })
      }

      try {
        const w = ensureWorker()
        w.postMessage({ id, type, request: { ...request, budgetMs, sentAt } })
      } catch {
        inFlight = null
        stalled = false
        settle(entry, {
          ok: false,
          reason: 'worker_error',
          stats: { elapsedMs: roundMs(now() - startedAt) },
        })
      }
    })
  }

  return {
    snapshot: (request, signal) => dispatch('snapshot', request, signal),
    hitTest: (request, signal) => dispatch('hitTest', request, signal),
    status: () => ({ active: Boolean(worker), busy: Boolean(inFlight), stalled, closed }),
    close() {
      if (closePromise) return closePromise
      closed = true
      const active = inFlight
      const wasStalled = stalled || Boolean(active)
      inFlight = null
      stalled = false
      if (active && !active.settled) {
        settle(active, { ok: false, reason: 'closed', stats: { elapsedMs: roundMs(now() - active.startedAt) } })
      }
      const w = worker
      worker = null
      if (!w) {
        closePromise = Promise.resolve()
        return closePromise
      }
      if (wasStalled) {
        closePromise = Promise.resolve(w.terminate?.()).catch(() => {})
        return closePromise
      }
      closePromise = new Promise((resolve) => {
        let done = false
        const finish = () => {
          if (done) return
          done = true
          clearTimeout(timer)
          resolve()
        }
        const timer = setTimeout(() => {
          Promise.resolve(w.terminate?.())
            .catch(() => {})
            .finally(finish)
        }, CLOSE_GRACE_MS)
        timer.unref?.()
        w.once?.('exit', finish)
        try {
          w.postMessage({ type: 'close' })
        } catch {
          Promise.resolve(w.terminate?.())
            .catch(() => {})
            .finally(finish)
        }
      })
      return closePromise
    },
  }
}

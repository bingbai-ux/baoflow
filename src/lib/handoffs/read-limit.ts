// Only the per-process number of in-flight list reads is shared.
// A permit never carries a client, a request parameter or a result.
export class HandoffReadBusy extends Error {
  constructor() { super('納期・引き継ぎの読み込みが混み合っています。少し待って再読み込みしてください。') }
}

export function createHandoffLimit(parallel: number, maxWaiting: number, waitMs: number) {
  if (![parallel,maxWaiting,waitMs].every(Number.isSafeInteger) || parallel < 1 || maxWaiting < 0 || waitMs < 1) {
    throw new RangeError('Invalid handoff read limits')
  }
  let active = 0
  const waiting = new Set<() => boolean>()

  function release() {
    for (const wake of waiting) {
      waiting.delete(wake)
      if (wake()) return
    }
    active--
  }

  function acquire() {
    if (active < parallel) {
      active++
      return
    }
    if (waiting.size >= maxWaiting) throw new HandoffReadBusy()
    const deadline = performance.now() + waitMs
    return new Promise<void>((resolve,reject) => {
      const timeout = setTimeout(() => {
        if (waiting.delete(wake)) reject(new HandoffReadBusy())
      },waitMs)
      function wake() {
        clearTimeout(timeout)
        if (performance.now() >= deadline) {
          reject(new HandoffReadBusy())
          return false
        }
        resolve()
        return true
      }
      waiting.add(wake)
    })
  }

  return async function read<T>(request: () => PromiseLike<T>): Promise<T> {
    const ready = acquire()
    if (ready) await ready
    try {
      return await request()
    } finally {
      release()
    }
  }
}

// Calibrated on the isolated staff/customer mix. Serialising every read
// slowed the tail, while 500 simultaneous sockets failed before HTTP.
// This budget is instance-local and does not limit other routes or writes.
export const handoffConcurrency = 32
export const readHandoffPage = createHandoffLimit(handoffConcurrency,1000,3500)

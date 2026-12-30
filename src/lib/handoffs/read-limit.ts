import {createReadQueue,readConcurrency} from '../supabase/read-queue'

// Only the per-process number of in-flight list reads is shared.
// A permit never carries a client, a request parameter or a result.
export class HandoffReadBusy extends Error {
  constructor() { super('納期・引き継ぎの読み込みが混み合っています。少し待って再読み込みしてください。') }
}

export function createHandoffLimit(parallel: number, maxWaiting: number, waitMs: number) {
  return createReadQueue(parallel,maxWaiting,waitMs,()=>new HandoffReadBusy())
}

// Calibrated on the isolated staff/customer mix. Serialising every read
// slowed the tail, while 500 simultaneous sockets failed before HTTP.
// This budget is instance-local and does not limit other routes or writes.
export const handoffConcurrency = readConcurrency
export const readHandoffPage = createHandoffLimit(handoffConcurrency,1000,3500)

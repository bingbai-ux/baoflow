import type { Job, JobReader, JobRequest } from '../contracts/work'

// A fixed, acyclic delegation plan. Both managers use the same draft operation.
// The other roles read results or set limits; none can send or change a price.
export const roleVersion='growth-roles-2'
export const roles = {
  director: {delegates:['sales','marketing'],tools:['read-outcomes']},
  sales: {delegates:['writer'],tools:['read-lead','assign-draft']},
  marketing: {delegates:['writer'],tools:['read-segment','assign-draft']},
  writer: {delegates:[],tools:['draft']},
  reviewer: {delegates:[],tools:['check-evidence','hold','recommend']},
} as const
type Role = keyof typeof roles
type Tool = typeof roles[Role]['tools'][number]
for(const role of Object.values(roles)){
  Object.freeze(role.delegates)
  Object.freeze(role.tools)
  Object.freeze(role)
}
Object.freeze(roles)

export function requireTool(role:Role,tool:Tool){
  if(!Object.hasOwn(roles,role) || !(roles[role].tools as readonly string[]).includes(tool))
    throw Error('この担当には許可されていない操作です')
}

export type PilotPolicy = Readonly<{
  version:string; roleVersion:typeof roleVersion; model:string; prompt:string; knowledge:string; evaluation:string
  maxCalls:number; maxUnits:number; unitsPerCall:number; timeoutMs:number; disabled:boolean
}>
export type DraftLease = Job & { attempts:number; lease_until:string|null; result_id:string|null }
export interface DraftReader extends JobReader {
  lookup(request:JobRequest):Promise<DraftLease|null>
}

function sameJob(job: DraftLease|null, request: JobRequest): job is DraftLease {
  return !!job && request.kind==='draft' && job.kind===request.kind &&
    job.owner_id===request.owner_id && job.source_id===request.source_id &&
    job.request_id===request.request_id && job.revision===request.revision &&
    Number.isSafeInteger(job.attempts) && job.attempts>=1 && job.attempts<=3
}

export function checkDraft(job: DraftLease|null, request: JobRequest, attempt: number, replayAt?: number) {
  if (!sameJob(job, request) || job.attempts!==attempt)
    throw Error('下書きの受付と処理回を照合してください')
  if (job.status==='running' && replayAt!==undefined) {
    remainingLease(job,request,replayAt)
    return
  }
  if (job.status!=='done' || job.lease_until!==null || job.result_id!==request.request_id)
    throw Error('下書きの完了と結果の版を照合してください')
}

export function remainingLease(job: DraftLease|null, request: JobRequest, at: number) {
  const ms = Date.parse(job?.lease_until??'') - at
  if (!sameJob(job,request) || job.status!=='running' || job.result_id!==null ||
      !Number.isFinite(ms) || ms<=0)
    throw Error('下書きの受付・担当・処理期限を照合してください')
  return ms
}

export type ExerciseModel<I> = {
  kind:'synthetic'
  version:string
  generate:(input:I,signal:AbortSignal)=>Promise<{units:number; output:unknown}>
}

type Attempt = Readonly<{
  job:JobRequest; version:PilotPolicy; attempt:number; result:'reserved'|'review'|'received'
  units:number; at:number
}>

/** Ephemeral counter for one isolated evaluation. No queue, polling or outbound
 * provider. A real adapter needs durable accounting and fresh authorization. */
export class AgentExercise {
  readonly #history: Attempt[]=[]
  readonly #policy:PilotPolicy
  readonly #domains = new Set<string>()
  #held=false
  #spent=0
  constructor(policy:PilotPolicy) {
    if (policy.roleVersion!==roleVersion || ![policy.maxCalls,policy.maxUnits,policy.unitsPerCall,policy.timeoutMs].every(n=>Number.isSafeInteger(n)&&n>0) ||
        policy.timeoutMs>30_000 || [policy.version,policy.model,policy.prompt,policy.knowledge,policy.evaluation].some(s=>!s?.trim()))
      throw Error('予算・時間・設定版を確認してください')
    this.#policy=Object.freeze({...policy})
  }
  get policy(){return this.#policy}
  get stopped(){return this.#held || this.#policy.disabled!==false}
  get units(){return this.#spent}
  get history(){return this.#history.slice()}
  stop(){this.#held=true}

  // Reserve synchronously before any model work. Only a known result can free
  // unused capacity. A lost result consumes the reservation and stops the run.
  async run<I,O>(request:JobRequest, lease:DraftLease|null, now:number, suppressionKeys:readonly string[],
    model:ExerciseModel<I>, input:I, validate:(output:unknown)=>O) {
    requireTool('writer','draft')
    const policy=this.#policy
    const timeout=Math.min(policy.timeoutMs,remainingLease(lease,request,now))
    if (this.stopped || model.kind!=='synthetic' || model.version!==policy.model)
      throw Error('処理を停止しています。設定版を確認してください')
    const keys=['request:'+request.request_id,...suppressionKeys]
    if (!suppressionKeys.length || keys.some(key=>!key.trim()||this.#domains.has(key)))
      throw Error('同じ営業先・受付の処理があります。重複する下書きは作成できません')
    if (this.#history.length>=policy.maxCalls || policy.unitsPerCall>policy.maxUnits-this.#spent)
      throw Error('利用回数または予算の上限です。担当者が手動で確認してください')
    keys.forEach(k=>this.#domains.add(k))
    this.#spent+=policy.unitsPerCall
    const attempt=lease!.attempts
    const entry={job:Object.freeze({...request}),version:policy,attempt,units:policy.unitsPerCall,at:now}
    const index=this.#history.push(Object.freeze({...entry,result:'reserved'}))-1
    const abort=new AbortController()
    let timer:ReturnType<typeof setTimeout> | undefined
    try {
      const timeoutSignal=new Promise<never>((_,reject)=>{
        timer=setTimeout(()=>{abort.abort();reject(Error('下書きの処理期限を超えました'))},timeout)
      })
      const answer=await Promise.race([model.generate(input,abort.signal),timeoutSignal])
      if (this.stopped || !Number.isSafeInteger(answer.units) || answer.units<0 || answer.units>policy.unitsPerCall)
        throw Error('利用量を確定できません')
      const value=validate(answer.output)
      this.#spent-=policy.unitsPerCall-answer.units
      this.#history[index]=Object.freeze({...entry,units:answer.units,result:'received'})
      return value
    } catch {
      this.stop()
      this.#history[index]=Object.freeze({...entry,result:'review'})
      throw Error('生成結果または費用が不明です。再実行せず受付を照合してください')
    } finally {
      if(timer!==undefined)clearTimeout(timer)
    }
  }
}

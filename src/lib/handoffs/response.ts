import { answerChoices, type Message } from '../operations/records'
import type { RecordedReply, Task } from './types'

const channels = new Set(['email','link','phone','meeting','wechat'])
const identified = (message:Message) => channels.has(message.medium)
  && /^[0-9a-f]{64}$/.test(message.stamp) && Number.isFinite(Date.parse(message.happened))

// Only a person can pair a message and its reply. Never choose the latest
// one, mark a message read, or infer recipient, delivery or approval.
export function responseOptions(task:Task, messages:Message[]) {
  const opened = Date.parse(task.openedAt)
  const ours = task.party === 'us'
  if (task.blocked || task.closedAt || !Number.isFinite(opened)) return []
  const outgoing = ours ? messages.filter(m => m.party==='staff' && identified(m)
    && m.medium !== 'link' && Date.parse(m.happened)>=opened) : []
  const answerAt=new Map(outgoing.map(m=>[m.id,Date.parse(m.happened)]))
  const newest=outgoing.reduce((time,m)=>Math.max(time,Date.parse(m.happened)),-Infinity)
  return messages.flatMap(incoming => {
    if (!identified(incoming) || !['client','factory'].includes(incoming.party)) return []
    if (!ours) return incoming.party===task.party && Date.parse(incoming.happened)>=opened
      ? [{incoming,answers:[] as Message[]}] : []
    const a=incoming.assessment
    if (!a || !['open','pending','matched'].includes(a.state)) return []
    const latest=a.state==='matched' ? answerAt.get(a.replyId||'') : newest
    if (latest===undefined || latest<Date.parse(incoming.happened)) return []
    // Keep one set of messages even on a long case. Compute replies only
    // for a selected question, never an array per possible pairing.
    return [{incoming,get answers(){
      return answerChoices(outgoing,incoming).filter(m=>a.state!=='matched'||a.replyId===m.id)
    }}]
  })
}

export function recordedReply(
  task:Task, options:ReturnType<typeof responseOptions>, revision:number,
  incoming:string, outgoing:string, confirmed:boolean,
):RecordedReply|null {
  const row=options.find(r=>r.incoming.id===incoming)
  if (!confirmed || !row || !Number.isSafeInteger(revision) || revision<0) return null
  const link={incoming, incomingVersion:row.incoming.stamp, confirmed:true as const}
  if(task.party!=='us')return !outgoing && row.incoming.party===task.party ? link : null
  const answer=row.answers.find(m=>m.id===outgoing)
  return answer ? {...link,outgoing,outgoingVersion:answer.stamp,revision} : null
}

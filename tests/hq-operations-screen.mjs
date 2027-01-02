// The pair already owns one open #9 task. Exercise only the independent
// pending appointment and its stop. Never complete, take or transfer here.
import assert from 'node:assert/strict'
import {randomUUID} from 'node:crypto'
import {writeFileSync,readFileSync,unlinkSync} from 'node:fs'
import {expect} from '@playwright/test'
import {operationExercise,operationPath} from './hq-operations-source.mjs'

export async function verifyOperationsScreen({page,staff,dealId,taskId,reopen,facts}){
  const file=operationPath()
  const route=new URL(page.url())
  assert.ok(route.origin==='http://127.0.0.1:3200'&&route.pathname==='/deals/'+dealId)
  const {data:session,error}=await staff.auth.getUser()
  assert.ok(!error&&session.user?.id)
  const actorId=session.user.id
  assert.equal(operationExercise(actorId,dealId),'ordinary')
  async function work(){
    const {data,error}=await staff.rpc('phase1_handoff_details',
      {p_deal_id:dealId,p_audience:'staff',p_before:null})
    assert.ok(!error&&data?.audience==='staff'&&data.readonly===false&&data.summary?.criteriaClient)
    const rows=data.tasks.filter(task=>task.id===taskId)
    const [task]=rows
    assert.ok(rows.length===1&&data.summary.next?.id===taskId&&task.threadId===taskId&&
      task.ownerId===actorId&&task.party==='us'&&task.closedAt===null&&task.respondedAt===null&&!task.blocked)
    return {clientId:data.summary.criteriaClient,dueAt:task.dueAt}
  }
  const initial=await work()
  const assignment={...initial,dealId,taskId,threadId:taskId,ownerId:actorId,salesId:actorId,
    state:'pending',revision:'isolated-operation-1',requestId:randomUUID()}
  const heading=facts.getByText('引き継ぎの確認事項',{exact:true})
  const sales=facts.getByText('営業の確認事項',{exact:true})
  const notice=facts.getByText('案件の引き継ぎ状況を確認できません。担当と作業記録を確認してください。',{exact:true})
  async function instruction(label){
    await expect(sales).toHaveCount(0)
    await expect(notice).toHaveCount(0)
    await expect(heading).toHaveCount(1)
    const panel=heading.locator('..')
    if(await panel.getAttribute('open')===null)await heading.click()
    await expect(panel.getByRole('link')).toHaveCount(1)
    await expect(panel.getByRole('link',{name:label,exact:true})).toHaveAttribute('href','#handoff-'+dealId)
    await expect(panel).toContainText('（日本時間）')
    return panel
  }
  async function inspect(stopped,check){
    const input=JSON.stringify({assignment,stopped})
    writeFileSync(file,input,{flag:'wx',mode:0o600})
    try{
      await reopen()
      await check()
    }finally{
      if(readFileSync(file,'utf8')!==input)throw Error('Isolated operations appointment changed')
      unlinkSync(file)
    }
  }
  await inspect(false,async()=>{
    assert.equal(operationExercise(randomUUID(),dealId),null)
    const panel=await instruction('担当作業と引取記録を確認')
    await expect(panel).toContainText('引取未確認')
    await expect(panel).not.toContainText('引取済み')
  })
  await inspect(true,async()=>{
    await expect(notice).toHaveCount(1)
    await expect(sales).toHaveCount(0)
    await expect(heading).toHaveCount(0)
    await expect(facts.locator('a[href="#handoff-'+dealId+'"]')).toHaveCount(0)
  })
  // Restore the ordinary open panel for the original pair script's click.
  assert.deepEqual(await work(),initial)
  await reopen()
  await instruction('引き継ぎ内容を確認')
  console.log('PASS HQ operations / single pending assignment, stop, and ordinary case restored. No receipt or transfer written.')
}

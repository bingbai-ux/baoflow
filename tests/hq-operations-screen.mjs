// Only the independent delivery check is completed by the original human
// operator. The held specialist receipt is not claimed or transferred here.
import assert from 'node:assert/strict'
import {randomUUID} from 'node:crypto'
import {writeFileSync,readFileSync,unlinkSync} from 'node:fs'
import {expect} from '@playwright/test'
import {operationExercise,operationPath} from './hq-operations-source.mjs'

export async function verifyOperationsScreen({page,staff,dealId,taskId,leadId,handoffTitle,reopen,facts,folder}){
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
  async function inspect(stopped,check,review){
    let input=JSON.stringify({assignment,stopped,review})
    writeFileSync(file,input,{flag:'wx',mode:0o600})
    try{
      await reopen()
      await check(next=>{
        assert.equal(readFileSync(file,'utf8'),input)
        unlinkSync(file)
        input=JSON.stringify({assignment,stopped,review:next})
        writeFileSync(file,input,{flag:'wx',mode:0o600})
      })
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
  assert.deepEqual(await work(),initial)
  const lead=await staff.from('sales_lead_queue').select('version,owner_id,client_id').eq('id',leadId).single()
  assert.ok(!lead.error&&lead.data.owner_id===actorId&&lead.data.client_id===initial.clientId)
  const review={leadId,leadVersion:lead.data.version,revision:1,reviewer:randomUUID(),dependency:'same-draft'}
  async function held(reason){
    await expect(sales).toHaveCount(0)
    await expect(heading).toHaveCount(1)
    const panel=heading.locator('..')
    if(await panel.getAttribute('open')===null)await heading.click()
    await expect(panel).toContainText(reason)
    await expect(panel.getByRole('link')).toHaveCount(1)
    await expect(panel.getByRole('link',{name:'元の受付を確認',exact:true})).toHaveAttribute('href','/leads/'+leadId)
    assert.ok(!(await panel.innerText()).includes(assignment.requestId))
    return panel
  }
  await inspect(false,async()=>{
    const panel=await held('同じ原稿の審査を保留中')
    await expect(panel.locator('a[href="#handoff-'+dealId+'"]')).toHaveCount(0)
    assert.deepEqual(await work(),initial)
    await panel.screenshot({path:folder+'/operations-held.png'})
  },review)

  const independent={...review,revision:2,dependency:'independent'}
  const evidence='合成　納期回答と発注予定を確認'
  await inspect(false,async change=>{
    const source=operationExercise(actorId,dealId)
    assert.ok(source&&source!=='ordinary'&&'pendingReview' in source)
    const prior=await source.pendingReview(actorId,dealId)
    assert.ok(prior?.requestId===assignment.requestId&&!prior.invalidated.aborted)
    const panel=await instruction('引き継ぎ内容を確認')
    await panel.getByRole('link').click()
    const list=page.locator('#handoff-'+dealId).getByRole('region',{name:'並行して進める作業'})
    const row=list.getByRole('listitem').filter({hasText:handoffTitle})
    await expect(row).toHaveCount(1)
    await row.getByText('応答・差し戻し・完了',{exact:true}).click()
    await row.getByRole('button',{name:'作業を完了',exact:true}).click()
    const dialog=page.getByRole('dialog',{name:'作業を完了'})
    const field=dialog.locator('textarea[name="evidence"]')
    await field.fill(evidence)
    // Replace only the isolated specialist binding, not the owner of the
    // open #9 delivery check. The old service immediately loses its grant.
    change({...independent,revision:3,reviewer:randomUUID()})
    assert.equal(await source.pendingReview(actorId,dealId),null)
    assert.ok(prior.invalidated.aborted)
    const latest=operationExercise(actorId,dealId)
    assert.ok(latest&&latest!=='ordinary'&&'pendingReview' in latest)
    const updated=await latest.pendingReview(actorId,dealId)
    assert.ok(updated?.revision===3&&updated.requestId===prior.requestId)
    await expect(field).toHaveValue(evidence)
    await dialog.getByRole('button',{name:'作業を完了',exact:true}).click()
    await expect(dialog).toHaveCount(0)
    await reopen()
    const result=await held('通常作業は完了・専任審査は保留中')
    await result.screenshot({path:folder+'/operations-receipt.png'})
    const history=await staff.rpc('phase1_handoff_details',{p_deal_id:dealId,p_audience:'staff',p_before:null})
    assert.ok(!history.error&&!history.data.tasks.some(t=>t.id===taskId))
    const completed=history.data.recent.filter(t=>t.id===taskId)
    assert.ok(completed.length===1&&completed[0].outcome==='complete'&&completed[0].evidence===evidence)
    assert.ok(!history.data.recent.some(t=>t.id===assignment.requestId))
  },independent)
  console.log('PASS HQ operations / same-draft dependency held. Independent delivery completed once with typed evidence across a specialist change. Only the original consultation is linked.')
}

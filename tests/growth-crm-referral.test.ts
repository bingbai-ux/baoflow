import assert from 'node:assert/strict'
import test from 'node:test'
import { PGlite } from '@electric-sql/pglite'
import { CrmReadError } from '../src/lib/growth/crm'
import { readCrmReferral } from '../src/lib/growth/crm-referral'
import type { Source } from '../src/lib/leads/lead'
import { id, reviewer } from './fixtures/growth'
import { prepareGrowthCrm } from './fixtures/growth-crm'
import { nextFollow } from './fixtures/growth-crm-save'
import { referralCase } from './fixtures/growth-crm-referral'
import { sales } from './fixtures/standard-cup'

const refused=(reason:CrmReadError['reason'])=>(error:unknown)=>error instanceof CrmReadError&&error.reason===reason

test('G03 | #9の案件だけで参照版と保留根拠を確認。紹介・代行の確定はしない',async t=>{
  const db=new PGlite()
  try{
    const crm=await prepareGrowthCrm(db)
    async function scenario(source:Source){
      const c=await referralCase(crm,source)
      const {dealId}=c
      const read=(key=dealId)=>readCrmReferral(db,sales,key)
      // Only the in-memory fixture's synthetic prerequisite to #9's view.
      async function agreement(key=dealId,missing=false){
        await db.exec('reset role')
        await db.query(`insert into order_agreements values ($1,$2,'agreed',
          case when $3 then null else now() end,1)`,[id(key===dealId?998:999),key,missing])
        await db.exec('set role authenticated')
      }
      return {...c,read,agreement}
    }
    type Case=Awaited<ReturnType<typeof scenario>>
    const check=(name:string,source:Source,run:(c:Case)=>Promise<void>)=>t.test(name,async()=>{
      await db.exec('begin')
      try{await run(await scenario(source))}finally{await db.exec('rollback')}
    })

    for(const source of ['web','unknown','referral','agency'] as const)
      await check('相談の流入元 '+source,source,async({read})=>{
        const result=await read()
        assert.deepEqual(result,{source,status:'hold',leadVersion:3,evidenceVersion:1,
          selectedRevision:null,latestRevision:null,retiredForNew:false,cancelledRevision:null,
          coverage:null,check:null,reason:source==='web'?'紹介・代行の登録なし。紹介料の有無は未確認です':
            source==='unknown'?'相談の流入元を確認してください':'紹介・代行の条件が未登録です'})
      })

    await check('同一相談の2件に別版。新規適用の停止は既存候補を取り消さない','agency',async c=>{
      await c.terms()
      assert.match((await c.read()).reason,/未指定/)
      await c.assign('1')
      const other=await c.sibling()
      await c.terms('including_repeats')
      await c.assign('2',other)
      await c.save({action:'retire',note:'新規のみ停止'})
      const before=await db.query('select version,term_revision,action from sales_lead_events order by version')
      assert.deepEqual(await c.read(),{source:'agency',status:'hold',leadVersion:9,evidenceVersion:1,
        selectedRevision:1,latestRevision:2,retiredForNew:true,cancelledRevision:null,coverage:'first',
        check:'waiting',reason:'受注前の候補です。契約後に対象期間を照合します。'})
      const next=await c.read(other)
      assert.deepEqual([next.selectedRevision,next.coverage,next.check],[2,'including_repeats','waiting'])
      assert.deepEqual(await db.query('select version,term_revision,action from sales_lead_events order by version'),before)
      await c.cancel()
      const cancelled=await c.read()
      assert.deepEqual([cancelled.selectedRevision,cancelled.cancelledRevision,cancelled.latestRevision],[null,1,2])
      assert.match(cancelled.reason,/取消済/)
      assert.equal((await c.read(other)).selectedRevision,2)
    })

    await check('合意後も独立審査なし。再登録時は別版の相談、同日受注で初回を再確認','referral',async c=>{
      await c.terms()
      await c.assign('1')
      await c.agreement()
      const applied=await c.read()
      assert.equal(applied.check,'verify')
      assert.match(applied.reason,/独立/)
      await c.cancel()
      assert.equal((await c.read()).cancelledRevision,1)
      await c.assign('1')
      const again=await c.read()
      assert.deepEqual(again,{...applied,leadVersion:applied.leadVersion+2})
      const other=await c.sibling()
      await c.agreement(other)
      const first=await c.read()
      assert.equal(first.check,'first')
      assert.match(first.reason,/初回限定/)
      assert.equal((await c.read(other)).check,null)
    })

    await check('合意時点欠落は確認待ち','referral',async c=>{
      await c.terms()
      await c.assign('1')
      await c.agreement(c.dealId,true)
      const result=await c.read()
      assert.equal(result.check,'conflict')
      assert.match(result.reason,/契約日時/)
    })
    await check('許諾未確認の案件、欠落した取消履歴と候補の食い違いを受け入れない','agency',async c=>{
      await c.terms()
      await c.assign('1')
      await c.cancel()
      // Simulate the transport losing the previous revision. A blank
      // assignment on its own cannot establish that there was no candidate.
      const incomplete:Parameters<typeof readCrmReferral>[0]={async query<T>(sql:string,args:(string|number)[]){
        const result=await db.query<T>(sql,args)
        return {rows:result.rows.map(row=>({...row,lastRevision:null}))}
      }}
      await assert.rejects(readCrmReferral(incomplete,sales,c.dealId),refused('mismatch'))
      await c.unknown()
      await assert.rejects(c.read(),refused('permission'))
    })
    await check('現担当以外・未割当・停止後は版も返さない','referral',async c=>{
      await assert.rejects(readCrmReferral(db,reviewer,c.dealId),refused('mismatch'))
      await assert.rejects(readCrmReferral(db,{...sales,actorId:id(998)},c.dealId),refused('mismatch'))
      await assert.rejects(c.read(id(998)),refused('mismatch'))
      await c.stop()
      await assert.rejects(c.read(),refused('permission'))
    })
    for(const change of ['取消','停止','担当移管','取得不能'] as const)
      await check('再読中の'+change+'で旧版を出さない','referral',async c=>{
        await c.terms()
        await c.assign('1')
        let count=0
        const reader:Parameters<typeof readCrmReferral>[0]={async query<T>(sql:string,args:(string|number)[]){
          const result=await db.query<T>(sql,args)
          if(++count===1){
            if(change==='取消')await c.cancel()
            if(change==='停止')await c.stop()
            if(change==='担当移管')await c.save({action:'follow',...nextFollow,owner_id:reviewer.actorId,note:'引継ぎ'})
            if(change==='取得不能')throw Error('非公開')
          }
          return result
        }}
        const reason=change==='取得不能'?'unavailable':change==='停止'?'permission':'mismatch'
        await assert.rejects(readCrmReferral(reader,sales,c.dealId),refused(reason))
        assert.equal(count,change==='取得不能'?1:2)
      })
  }finally{await db.close()}
})

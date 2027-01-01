import assert from 'node:assert/strict'
import test from 'node:test'
import { PGlite } from '@electric-sql/pglite'
import { CrmReadError, type CrmTarget } from '../src/lib/growth/crm'
import { readCrmAccount } from '../src/lib/growth/crm-account'
import { account, id, reviewer } from './fixtures/growth'
import { prepareGrowthCrm } from './fixtures/growth-crm'
import { nextFollow, openCrmDraft } from './fixtures/growth-crm-save'
import { sales } from './fixtures/standard-cup'

const refused=(reason:CrmReadError['reason'])=>(error:unknown)=>error instanceof CrmReadError&&error.reason===reason

test('G02 | #9の担当相談で名簿と年間購買の申告額を照合。年間必要数・実績・提案へ転用しない',async t=>{
  const db=new PGlite()
  try{
    const crm=await prepareGrowthCrm(db)
    const {target,evidence}=await openCrmDraft(crm)
    const {lead}=target
    const profile=async(yen:string)=>{
      const result=await crm.save({action:'profile',lead_id:lead.leadId,version:String(lead.version),
        company_name:account.name,title:'合成の紙カップ相談',source:'web',
        challenge:'年間10万個、新商品用との自由記載',potential_yen:yen,acquisition_yen:'88'})
      return {...target,lead:{...lead,version:result.version}}
    }
    const read=(expected:CrmTarget=target)=>readCrmAccount(db,sales,expected)
    const record=()=>crm.one(`select l.version,l.potential_sen,l.owner_id,l.client_id,
      (select count(*) from sales_lead_events e where e.lead_id=l.id) as events,
      (phase1_lead_evidence(l.id,l.client_id,1,null)->>'revision') as revision
      from sales_leads l where id=$1`,[lead.leadId])
    for(const yen of [null,'0','13200','999999999999'])await t.test('既存欄 '+(yen??'未記入'),async()=>{
      await db.exec('begin')
      try{
        const reference=yen===null?target:await profile(yen)
        const before=await record()
        const result=await readCrmAccount(db,sales,target.dealId)
        assert.deepEqual(await read(reference),result)
        assert.deepEqual(result,{
          status:'hold',companyNameMatched:true,leadVersion:reference.lead.version,evidenceVersion:1,
          declaredAnnualJpy:yen===null?null:Number(yen),annualUnits:null,annualSpendJpy:null,potentialJpy:null,
          missing:['corporationNumber','signal','annual','reference','annualSpendJpy',
            ...(yen===null?['declaredAnnualJpy']:[])],
          canContact:false,canOrder:false,
        })
        assert.deepEqual(await record(),before)
        if(yen!==null)await assert.rejects(read(),refused('mismatch'))
      }finally{await db.exec('rollback')}
    })

    await t.test('取引先の名称と案件の現担当を相談と別に検査する',async()=>{
      // Isolated prerequisite rows, rolled back after each change. All
      // application reads use #9's authenticated synthetic salesperson.
      for(const [sql,key] of [
        ["update clients set company_name='合成・別の法人' where id=$1",lead.clientId],
        ["update clients set company_name=short_name where id=$1",lead.clientId],
        ['update deals set sales_user_id=null where id=$1',target.dealId],
      ]){
        await db.exec('begin; reset role')
        try{
          assert.equal((await db.query(sql,[key])).affectedRows,1)
          await db.exec('set role authenticated')
          await assert.rejects(readCrmAccount(db,sales,target.dealId),refused('mismatch'))
          await assert.rejects(read(),refused('mismatch'))
        }finally{await db.exec('rollback')}
      }
    })

    await t.test('別の審査担当・相談・会社・窓口・案件・受付・許諾版では返さない',async()=>{
      await assert.rejects(readCrmAccount(db,sales,id(993)),refused('mismatch'))
      await assert.rejects(readCrmAccount(db,reviewer,target.dealId),refused('mismatch'))
      await assert.rejects(readCrmAccount(db,reviewer,target),refused('mismatch'))
      await assert.rejects(readCrmAccount(db,{...sales,actorId:id(607)},target),refused('mismatch'))
      for(const change of [{leadId:id(992)},{clientId:id(992)},{contactId:id(992)}])
        await assert.rejects(read({...target,lead:{...lead,...change}}),refused('mismatch'))
      for(const change of [{dealId:id(993)},{requestId:id(993)},{evidenceVersion:0}])
        await assert.rejects(read({...target,...change}),refused('mismatch'))
    })

    for(const change of ['停止','担当移管','金額訂正','別相談の停止','取得不能'] as const)
      await t.test('読み直し中の'+change+'で前の結果を返さない',async()=>{
        await db.exec('begin')
        try{
          let reads=0
          const reader:Parameters<typeof readCrmAccount>[0]={
            async query<T>(sql:string,params:(string|number)[]){
              const result=await db.query<T>(sql,params)
              if(sql.includes('l.potential_sen')&&++reads===1){
                if(change==='停止')await crm.record(lead,1,{...evidence,stopped:true})
                if(change==='担当移管')await crm.save({...nextFollow,action:'follow',lead_id:lead.leadId,
                  version:String(lead.version),owner_id:reviewer.actorId,note:'別担当へ交替'})
                if(change==='金額訂正')await profile('100')
                if(change==='別相談の停止'){
                  const other=await crm.save({...nextFollow,action:'open',company_name:account.name,client_id:account.clientId,
                    source:'web',title:'別相談での停止'})
                  await crm.record({...lead,leadId:other.lead_id,version:other.version},0,{...evidence,stopped:true})
                }
                if(change==='取得不能')throw Error('非公開')
              }
              return result
            }
          }
          await assert.rejects(readCrmAccount(reader,sales,target),
            refused(change==='取得不能'?'unavailable':change==='別相談の停止'?'permission':'mismatch'))
          assert.equal(reads,1)
        }finally{await db.exec('rollback')}
      })
  }finally{await db.close()}
})

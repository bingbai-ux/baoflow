import assert from 'node:assert/strict'
import test from 'node:test'
import { PGlite } from '@electric-sql/pglite'
import { createClient } from '@supabase/supabase-js'
import { createCaseInbox } from '../src/lib/growth/case-inbox'
import { CrmReadError, type CrmTarget } from '../src/lib/growth/crm'
import { readCrmAccount, readCrmAccountTask } from '../src/lib/growth/crm-account'
import { account, id, reviewer } from './fixtures/growth'
import { prepareGrowthCrm } from './fixtures/growth-crm'
import { nextFollow, openCrmDraft } from './fixtures/growth-crm-save'
import { sales } from './fixtures/standard-cup'

const refused=(reason:CrmReadError['reason'])=>(error:unknown)=>error instanceof CrmReadError&&error.reason===reason

test('G02 | #9の担当相談で名簿と年間購買の申告額を照合。年間必要数・実績・提案へ転用しない',async t=>{
  const db=new PGlite()
  try{
    const crm=await prepareGrowthCrm(db)
    const client=createClient('https://account.invalid','local-only',{accessToken:async()=>null,
      global:{fetch:async()=>assert.fail('企業確認は営業本人の接続だけを使います')}})
    const login=async()=>({actor:sales.actorId,db:client})
    const access={ownerDb:async(actor:string)=>actor===sales.actorId?db:null}
    const inbox=createCaseInbox(access,login)
    const blocked=(reason:string)=>({status:'hold',next:null,reason,canContact:false,canOrder:false})
    let initial=''
    const {target,evidence}=await openCrmDraft({...crm,async save(command,key){
      const result=await crm.save(command,key)
      if(command.action==='project'&&result.deal_id){
        initial=result.deal_id
        assert.deepEqual(await inbox.accountTask(initial),blocked('permission'))
      }
      return result
    }})
    const {lead}=target
    await t.test('案件受付だけでは許可も原稿割当も推定しない。本人・接続が欠けても金額なし',async()=>{
      assert.equal(initial,target.dealId)
      assert.deepEqual(await inbox.draftTask(initial),
        {state:'hold',reason:'unavailable',action:null,next:null,canContact:false,canOrder:false})
      assert.deepEqual(await inbox.accountTask(target.requestId),blocked('mismatch'))
      assert.deepEqual(await createCaseInbox({ownerDb:async()=>null},login).accountTask(initial),blocked('unavailable'))
      assert.deepEqual(await createCaseInbox(access,async()=>null).accountTask(initial),blocked('unassigned'))
      assert.deepEqual(await createCaseInbox({ownerDb:async()=>db},
        async()=>({actor:reviewer.actorId,db:client})).accountTask(initial),blocked('mismatch'))
    })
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
        assert.deepEqual(await readCrmAccountTask(db,sales,target.dealId),{
          ...result,contact:'matched',brand:'unspecified',site:'unspecified',ownerChanged:false,
          next:yen===null?'年間購買見込みの申告があるか確認する':'法人番号を確認する',
        })
        assert.deepEqual(await inbox.accountTask(target.dealId),{
          status:'hold',contact:'matched',brand:'unspecified',site:'unspecified',ownerChanged:false,
          declaredAnnualJpy:yen===null?null:Number(yen),canContact:false,canOrder:false,
          next:yen===null?'年間購買見込みの申告があるか確認する':'法人番号を確認する',
        })
        assert.deepEqual(await record(),before)
        if(yen!==null)await assert.rejects(read(),refused('mismatch'))
      }finally{await db.exec('rollback')}
    })

    const brand=id(731),another=id(732),foreign=id(733),site=id(734),other=id(735),successor=id(736)
    const task=()=>readCrmAccountTask(db,sales,target.dealId)
    // Only the surrounding synthetic directory changes in these transactions.
    // The sales user reads #9's own decisions, without direct address access.
    const setup=async(sql:string,values:string[])=>{
      await db.exec('reset role')
      try{await db.query(sql,values)}finally{await db.exec('set role authenticated')}
    }
    const directory=(name:string,run:()=>Promise<void>)=>t.test(name,async()=>{
      await db.exec('begin')
      try{
        await setup("insert into clients(id,company_name) values($1,'合成・別の取引先')",[other])
        await setup(`insert into brands(id,client_id,name) values
          ($1,$4,'合成・店舗A'),($2,$4,'合成・店舗B'),($3,$5,'合成・店舗A')`,[brand,another,foreign,lead.clientId,other])
        await setup("insert into client_addresses values($1,$2,'合成・住所を返さない拠点')",[site,lead.clientId])
        await run()
      }finally{await db.exec('rollback')}
    })
    const selectBrand=(value:string)=>setup('update deals set brand_id=$1 where id=$2',[value,target.dealId])
    for(const change of ['本人','ログアウト','別ログイン','接続なし','別の接続','権限喪失','担当移管','許諾停止','読取障害'])
      await directory('企業確認の本人再照合 | '+change,async()=>{
        const reference=await profile('13200')
        let logins=0,connections=0
        const queries=[0,0]
        const reader=createCaseInbox({async ownerDb(actor){
          assert.equal(actor,sales.actorId)
          const index=connections++
          if(index===1){
            if(change==='接続なし')return null
            if(change==='別の接続')await db.query("select set_config('test.actor',$1,true)",[reviewer.actorId])
            if(change==='読取障害')throw Error('非公開の接続診断')
          }
          return {async query<T>(sql:string,args:(string|number)[]){
            assert.doesNotMatch(sql,/bao_jobs|test_growth/)
            if(sql.includes('l.potential_sen'))queries[index]++
            return db.query<T>(sql,args)
          }}
        }},async()=>{
          if(++logins===2){
            if(change==='ログアウト')return null
            if(change==='別ログイン')return {actor:reviewer.actorId,db:client}
            if(change==='権限喪失')await setup("update profiles set role='admin' where id=$1",[sales.actorId])
            if(change==='担当移管')await crm.save({...nextFollow,action:'follow',lead_id:lead.leadId,
              version:String(reference.lead.version),owner_id:reviewer.actorId,note:'合成の担当移管'})
            if(change==='許諾停止')await crm.record(reference.lead,1,{...evidence,stopped:true})
          }
          return login()
        })
        const result=await reader.accountTask(target.dealId)
        assert.equal(logins,2)
        assert.equal(connections,['ログアウト','別ログイン'].includes(change)?1:2)
        if(change==='本人'){
          assert.deepEqual(queries,[1,1])
          assert.equal('declaredAnnualJpy' in result&&result.declaredAnnualJpy,13200)
          assert.equal(result.next,'法人番号を確認する')
        }else{
          assert.deepEqual(queries,[1,0])
          const unavailable=['接続なし','読取障害'].includes(change)
          // A recorded stop advances the permission revision. The first read
          // is no longer current, even before checking the new decision.
          assert.deepEqual(result,blocked(unavailable?'unavailable':'mismatch'))
          if(change==='許諾停止')assert.deepEqual(await inbox.accountTask(target.dealId),blocked('permission'))
        }
      })
    await directory('ブランドと登録拠点は当該法人の最新許諾で照合。住所・名称・識別子は表示しない',async()=>{
      await selectBrand(brand)
      assert.equal((await task()).brand,'projectOnly')
      await crm.record(lead,1,{...evidence,brand_id:brand,address_id:site})
      const reference=await profile('13200')
      const before=await record()
      const checked=await readCrmAccountTask({async query<T>(sql:string,args:(string|number)[]){
        const rows=await db.query<T>(sql,args)
        if(sql.includes('l.potential_sen')){
          assert.deepEqual(Object.keys(rows.rows[0] as object).sort(),['brand','marker','permission','sen','site'])
          assert.doesNotMatch(JSON.stringify(rows.rows),/合成|example.invalid|模擬受付/)
        }
        return rows
      }},sales,target.dealId)
      assert.deepEqual(checked,{
        status:'hold',companyNameMatched:true,leadVersion:reference.lead.version,evidenceVersion:2,
        declaredAnnualJpy:13200,annualUnits:null,annualSpendJpy:null,potentialJpy:null,
        missing:['corporationNumber','signal','annual','reference','annualSpendJpy'],
        contact:'matched',brand:'matched',site:'evidenceOnly',ownerChanged:false,
        canContact:false,canOrder:false,next:'法人番号を確認する',
      })
      await assert.rejects(read(reference),refused('mismatch'))
      assert.deepEqual(await record(),before)
    })
    await directory('許諾のブランドだけを案件へ転記しない。異なる場合は金額も開示しない',async()=>{
      const reference=await profile('13200')
      await crm.record(reference.lead,1,{...evidence,brand_id:brand})
      const result=await task()
      assert.equal(result.brand,'evidenceOnly')
      assert.equal(result.declaredAnnualJpy,13200)
      assert.equal(result.next,'許諾に記録したブランドが今回の案件に当てはまるか確認する')
      await selectBrand(another)
      assert.deepEqual(await task(),{status:'hold',brand:'different',canContact:false,canOrder:false,
        next:'案件と許諾記録のブランドを照合する'})
      assert.deepEqual(await inbox.accountTask(target.dealId),await task())
      await assert.rejects(readCrmAccount(db,sales,target.dealId),refused('mismatch'))
      await crm.record(reference.lead,2,{...evidence,brand_id:another})
      assert.equal((await task()).brand,'matched')
    })
    await directory('他社の同名ブランド・別法人へ移った拠点・差替えた窓口では照合不可',async()=>{
      await selectBrand(foreign)
      await assert.rejects(task(),refused('mismatch'))
      await selectBrand(brand)
      await crm.record(lead,1,{...evidence,brand_id:brand,address_id:site})
      await setup('update client_addresses set client_id=$1 where id=$2',[other,site])
      await assert.rejects(task(),refused('permission'))
      await setup('update client_addresses set client_id=$1 where id=$2',[lead.clientId,site])
      await setup("update client_contacts set email='changed@example.invalid' where id=$1",[lead.contactId])
      await assert.rejects(task(),refused('permission'))
    })
    await directory('相談と案件を同じ新担当へ引き継いだ後だけ新担当が確認できる',async()=>{
      await setup("insert into profiles values($1,'sales','合成・引継先')",[successor])
      const next={...sales,actorId:successor}
      await crm.save({...nextFollow,action:'follow',lead_id:lead.leadId,
        version:String(lead.version),owner_id:successor,note:'合成の担当移管'})
      await assert.rejects(task(),refused('mismatch'))
      await db.query("select set_config('test.actor',$1,true)",[successor])
      await assert.rejects(readCrmAccountTask(db,next,target.dealId),refused('mismatch'))
      await setup('update deals set sales_user_id=$1 where id=$2',[successor,target.dealId])
      const result=await readCrmAccountTask(db,next,target.dealId)
      assert.ok('ownerChanged' in result&&result.ownerChanged)
      const reassigned=createCaseInbox({ownerDb:async actor=>actor===successor?db:null},
        async()=>({actor:successor,db:client}))
      const moved=await reassigned.accountTask(target.dealId)
      assert.equal('ownerChanged' in moved&&moved.ownerChanged,true)
      assert.deepEqual(await inbox.accountTask(target.dealId),blocked('mismatch'))
      assert.equal(result.canContact,false)
      await assert.rejects(task(),refused('mismatch'))
      await assert.rejects(readCrmAccountTask(db,reviewer,target.dealId),refused('mismatch'))
    })
    for(const change of ['案件ブランド','ブランドの改名','拠点の表記変更','許諾版','停止','取得不能'] as const)
      await directory('同じ案件の再照合中の'+change+'で旧結果を返さない',async()=>{
        await selectBrand(brand)
        if(change==='拠点の表記変更')await crm.record(lead,1,{...evidence,address_id:site})
        let reads=0
        const result=readCrmAccountTask({async query<T>(sql:string,args:(string|number)[]){
          const rows=await db.query<T>(sql,args)
          if(sql.includes('l.potential_sen')&&++reads===1){
            if(change==='案件ブランド')await selectBrand(another)
            if(change==='ブランドの改名')await setup("update brands set name='合成・別ブランド' where id=$1",[brand])
            if(change==='拠点の表記変更')await setup("update client_addresses set label='合成・拠点変更' where id=$1",[site])
            if(change==='許諾版')await crm.record(lead,1,{...evidence,address_id:site})
            if(change==='停止')await crm.record(lead,1,{...evidence,stopped:true})
            if(change==='取得不能')throw Error('合成の非公開診断')
          }
          return rows
        }},sales,target.dealId)
        await assert.rejects(result,refused(change==='取得不能'?'unavailable':'mismatch'))
        assert.equal(reads,['案件ブランド','ブランドの改名','拠点の表記変更'].includes(change)?2:1)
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

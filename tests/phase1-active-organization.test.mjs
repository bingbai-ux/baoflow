import {test} from 'node:test'
import assert from 'node:assert/strict'
import {randomUUID} from 'node:crypto'
import {readFile} from 'node:fs/promises'
import {PGlite} from '@electric-sql/pglite'

const sql=filename=>readFile(new URL('../supabase/migrations/'+filename,import.meta.url),'utf8')
async function existing(file,name){
  const source=await sql(file)
  const start=source.indexOf('create or replace function public.'+name+'()')
  const end=source.indexOf('$$;',start)
  assert.ok(start>=0 && end>start)
  return source.slice(start,end+3)
}

test('current role and retained affiliation must both match, on the same and subsequent sessions',async()=>{
  const db=new PGlite()
  const user=randomUUID(),customer=randomUUID(),plant=randomUUID()
  const original=await existing('036_portal_extensions.sql','my_factory_id')
  const upgrade=await sql('20261230122000_phase1_active_organization.sql')
  try{
    await db.exec(`
      create schema auth;
      create function auth.uid() returns uuid language sql stable as $$select current_setting('test.actor',true)::uuid$$;
      create table public.profiles(id uuid primary key,role text,client_id uuid,factory_id uuid);
      insert into public.profiles values('${user}','factory','${customer}','${plant}');
      set test.actor='${user}';
      ${await existing('034_role_based_rls.sql','my_client_id')}
      ${original}
    `)
    const check=async()=> (await db.query('select my_client_id() as customer,my_factory_id() as plant')).rows[0]
    assert.deepEqual(await check(),{customer,plant})
    await db.exec(original.replace('select factory_id','select null::uuid'))
    await assert.rejects(db.exec(upgrade),/MEMBERSHIP_REVIEW_REQUIRED/)
    assert.deepEqual(await check(),{customer,plant:null})
    await db.exec(original)
    await db.exec(upgrade)
    assert.deepEqual(await check(),{customer:null,plant})
    for(const role of ['logistics','client','factory','sales','admin','unknown']){
      await db.query('update profiles set role=$1',[role])
      assert.deepEqual(await check(),{customer:role==='client'?customer:null,plant:role==='factory'?plant:null})
    }
    await db.exec("update profiles set role='client',client_id=null")
    assert.deepEqual(await check(),{customer:null,plant:null})
    await db.exec(`update profiles set role='factory';set test.actor='${randomUUID()}'`)
    assert.deepEqual(await check(),{customer:null,plant:null})
    await assert.rejects(db.exec(upgrade),/MEMBERSHIP_REVIEW_REQUIRED/)
  }finally{await db.close()}
})

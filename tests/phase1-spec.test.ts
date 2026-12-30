import test from 'node:test'
import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import {TEMPLATE_FIELDS, emptySpec, cleanSpec, displayedFields, specIssues, sharedFields, filmFromInputs,
  quantityText, quantityUnit, quoteCandidates, exportUnit} from '../src/lib/process/package-spec'
import {ROLL_FIELDS, updateRollField, visibleSizeNote} from '../src/lib/process/roll-spec-notes'
import {compareSpecifications,specAttributes} from '../src/lib/process/variant-comparison'
import {previewTerms, contractNotes} from '../src/lib/process/contract-terms'
import {artworkFormat, MAX_ARTWORK_BYTES, proofState, type Proof} from '../src/lib/process/artwork'
import {financeNextAction, type FinanceEvidence} from '../src/lib/deals/finance-next-action'
import {orderWork, type OrderFact} from '../src/lib/process/order-work'

test('package catalogue · fields, choices, conditionals, units and required flags match server validation',()=>{
  const sql=readFileSync('supabase/migrations/20261230090000_phase1_specifications.sql','utf8')
  const data=JSON.parse(sql.split('$catalog$')[1])
  const expected=Object.fromEntries(Object.entries(TEMPLATE_FIELDS).map(([k,fields])=>{
    const rows=fields.map(f=>{
      assert.ok(f.label&&f.zh)
      if(f.type==='decimal')assert.ok(f.unit,k+'.'+f.id)
      return [f.id,[f.type,f.required,f.type==='choice'?f.options:null,f.when??null]]
    })
    assert.equal(new Set(fields.map(f=>f.id)).size,fields.length)
    return [k,Object.fromEntries(rows)]
  }))
  assert.deepEqual(data,expected)
})
test('paper cup · a gram weight never substitutes for thickness, hidden options and units are not guessed',()=>{
  const a=emptySpec('cup')
  a.fields={capacity:250,rim:'86.5',base:60,height:88,basisWeight:310,coating:'その他',lid:'N86',
    printing:'黒と赤 2色',foodContact:'あり',packing:'箱詰め'}
  assert.deepEqual(specIssues(a),['紙厚','コーティングの指定'])
  a.fields.thickness='0.35'
  a.fields.coatingDetail='水性'
  assert.deepEqual(specIssues(a),[])
  a.fields.coating='両面PE'
  assert.ok(!displayedFields(a).some(f=>f.id==='coatingDetail'))
  const b=cleanSpec(a)
  assert.equal(b.fields.thickness,.35)
  assert.equal(b.fields.coatingDetail,undefined)
  assert.ok(sharedFields({specification:b}).includes('紙厚　0.35mm'))
  assert.ok(sharedFields({specification:b},'zh').includes('纸张厚度　0.35mm'))
  assert.deepEqual(specIssues({...a,fields:{...a.fields,lid:'未確認'}}),['蓋の互換性・品番'])
  for(const v of ['-1',0,'0.0','1e3','1000000001','2.3mm','1,000','Infinity']){
    assert.throws(()=>cleanSpec({...a,fields:{...a.fields,thickness:v}}),/数値/)
  }
  assert.throws(()=>cleanSpec({...a,drawing:{number:'https://example.test/x',version:'A',position:'上部'}}),/URL/)
  const extra=[{label:' 基準面',value:'左',unit:''},{label:'基準面 ',value:'右',unit:''}]
  assert.throws(()=>cleanSpec({...a,extra}),/異なる/)
})
test('roll film · preserve custom details and drawing reference, require tape and splice evidence, no repeated raw lines',()=>{
  const base=emptySpec('film')
  const values:Record<string,string>={width:'305.2',thickness:'90',pitch:'190',length:'1000',weight:'6.5',outer:'450',
    core:'76.2',splice:'1',side:'外巻き',winding:'図面で指定',tape:'中央',requestedUnit:'kg'}
  let note='個別の切り取り位置'
  for(const f of ROLL_FIELDS)if(!['tapeDetail','splicePosition'].includes(f.key))
    note=updateRollField(note,f,values[f.key]||'確認した条件 '+f.key)
  const film=filmFromInputs(base,note)
  assert.equal(film.fields.width,305.2)
  assert.equal(film.fields.requestedUnit,undefined)
  assert.deepEqual(specIssues(film),['図面番号・版・参照位置','テープの正式名称・基準','継ぎ目の位置・条件'])
  film.fields.tapeDetail=' 未定　'
  film.fields.splicePosition='要確認'
  film.drawing={number:'FILM-1',version:'未確認',position:'中央'}
  assert.deepEqual(specIssues(film),['図面番号・版・参照位置','テープの正式名称・基準','継ぎ目の位置・条件'])
  film.fields.tapeDetail='接続部の中央'
  film.fields.splicePosition='先端から10mを除く'
  film.drawing={number:'REF',version:'03',position:'B2'}
  assert.deepEqual(specIssues(cleanSpec(film)),[])
  assert.deepEqual(specIssues({...film,extra:[{label:'目印',value:'未定',unit:''}]}),['追加仕様の項目名・内容'])
  const fields=sharedFields({size_note:note,specification:cleanSpec(film)})
  assert.equal(fields[0],'個別の切り取り位置')
  assert.equal(fields.filter(v=>v.includes('305.2')).length,1)
  assert.equal(fields.at(-1),'図面　REF / 03 / B2')
  assert.throws(()=>cleanSpec({...film,fields:{...film.fields,splice:'1.5'}}),/数値/)
  assert.equal(cleanSpec({...film,fields:{...film.fields,splice:0}}).fields.splice,0)
})
test('quantity alternatives · a saved empty selection cannot restore previous prices as orders',()=>{
  assert.deepEqual(quoteCandidates(null,[200,null,100,100,0,-1,1.5]),[100,200])
  assert.deepEqual(quoteCandidates([],[100]),[])
  assert.deepEqual(quoteCandidates([800,400],[2200]),[400,800])
  assert.equal(quantityText(14200,'巻'),'14,200巻')
  assert.equal(exportUnit('巻'),'卷')
  assert.equal(quantityUnit(null),'個')
  assert.throws(()=>quantityUnit('箱'),/単位/)
})
test('terms · gross amount and fractional advances use the agreed timing only',()=>{
  const t={freight:' 納品先まで ',schedule:'日程を別途合意'}
  assert.equal(previewTerms(2787,{...t,choice:''}),null)
  assert.equal(previewTerms(0,{...t,choice:'full'}),null)
  for(const [choice,upfront,shipment] of [['full',2787,2787],['half',1394,2787],['later',1394,1394],['credit',0,0]] as const){
    const terms=previewTerms(2787,{...t,choice})!
    assert.equal(terms.payment_conditions?.upfront_jpy,String(upfront))
    assert.equal(terms.payment_conditions?.shipment_required_jpy,String(shipment))
    assert.ok(contractNotes(terms).includes('送料　納品先まで'))
  }
  assert.throws(()=>contractNotes({payment_conditions:{upfront_jpy:'1',shipment_required_jpy:'1',mode:'other',balance_due:'later'}}))
})
test('closing · only net receipts settle the delivered contract, not the prepayment or an absent invoice',()=>{
  const rows:FinanceEvidence[]=[{document_type:'invoice',status:'active',current_price:true,decision:null,upfront_jpy:'1394',payment_totals:{net_jpy:'1394'}}]
  assert.equal(financeNextAction(rows),undefined)
  assert.match(financeNextAction(rows,'2787')!.reason,/未収 1,393円/)
  assert.match(financeNextAction([],2787)!.label,/照合/)
  assert.match(financeNextAction(rows,null)!.label,/照合/)
  rows[0].payment_totals.net_jpy='2788'
  assert.match(financeNextAction(rows,2787)!.reason,/超過 1円/)
  rows[0].payment_totals.net_jpy='2787'
  assert.equal(financeNextAction(rows,2787),undefined)
  rows[0].payment_totals.net_jpy='1393'
  assert.match(financeNextAction(rows,2787)!.label,/前払/)
})
test('proofs · enforce file type, structural limits and reject embedded actions',()=>{
  const doc=(body:string)=>Buffer.from('%PDF-1.7\n'+body+'\n%%EOF\n')
  assert.equal(artworkFormat(doc('minimal'),'application/pdf'),'pdf')
  for(const key of ['JavaScript','OpenAction','AA','Encrypt','SubmitForm','EmbeddedFile']){
    assert.equal(artworkFormat(doc('1 0 obj /'+key+' 2 0 R endobj')),null)
  }
  assert.equal(artworkFormat(doc('minimal'),'image/png'),null)
  assert.equal(artworkFormat(new Uint8Array(MAX_ARTWORK_BYTES+1)),null)
  assert.equal(artworkFormat(Buffer.from('%PDF-1.7 missing terminator')),null)
  const jpg=Buffer.from([255,216,255,...new Array(24).fill(0),255,217])
  assert.equal(artworkFormat(jpg),'jpg')
  assert.equal(artworkFormat(jpg.subarray(0,-1)),null)
})
test('proofs · previous decisions do not approve a different file and staff cannot stand in for a party',()=>{
  const next={id:'file',version:'02',at:'2026-12-30T01:00Z',digest:'new',decisions:[]}
  const row:Proof={dealId:'d',variantId:'v',revision:'r',orderId:'o',label:'紙カップ',role:'staff',started:false,
    diagram:null,history:[next,{...next,id:'earlier',digest:'old',version:'01',decisions:[{party:'client',basis:'変更',at:next.at,verdict:'return'}]}]}
  assert.equal(proofState(row).canReview,false)
  assert.equal(proofState({...row,role:'client'}).canReview,true)
  assert.equal(proofState(row).complete,false)
  row.history[0].decisions.push({party:'client',basis:'照合',at:next.at,verdict:'approve'})
  assert.equal(proofState({...row,role:'client'}).canReview,false)
  assert.deepEqual(proofState(row).waiting,['factory'])
  row.history[0].decisions.push({party:'factory',basis:'照合',at:next.at,verdict:'approve'})
  assert.equal(proofState(row).complete,true)
  assert.equal(proofState(row).canUpload,false)
})
test('parallel purchase orders · one outstanding proof, receipt or sample holds the work',()=>{
  const ready:OrderFact={id:'one',proposed:true,terms:true,funded:true,reported:true,proof:'approved',started:null,forecast:null,customerReady:true}
  const sample={party:'client' as const,step:10,label:'サンプルを確認',reason:'確認が必要です'}
  const work=(x:Partial<OrderFact>,status:'paid'|'data_confirmed'='paid',required=false)=>
    orderWork(status,2,[ready,{...ready,id:'two',...x}],sample,{sampleRequired:required})
  assert.match(work({proof:'returned'}).label,/修正/)
  assert.equal(work({proof:'client'}).party,'client')
  assert.equal(work({proof:'factory'}).party,'factory')
  assert.match(work({funded:false}).label,/工場の着金/)
  assert.match(work({customerReady:false}).label,/返金/)
  assert.match(work({}).label,/引き継ぐ/)
  assert.equal(work({},'data_confirmed',true),sample)
  assert.equal(work({},'data_confirmed').party,'factory')
})

test('比較表は図面版・単位・ゼロ・未記録を区別し、違う旧メモを残す',()=>{
  const field=(key:string)=>ROLL_FIELDS.find(f=>f.key===key)!
  const note=updateRollField(updateRollField(updateRollField('輪転機の左端から',field('width'),'320.0'),field('requestedUnit'),'巻'),field('splice'),'0')
  const film=emptySpec('film')
  film.fields={width:320,splice:0,layers:'PE / PET'}
  film.drawing={number:'図-1',position:'左',version:'A'}
  film.extra=[{label:'入数',value:'50',unit:'枚'},{label:'入数',value:'100',unit:'枚'}]
  assert.equal(visibleSizeNote(note),note)
  assert.equal(visibleSizeNote(note,film.fields),'輪転機の左端から\n【ロール仕様】希望する見積単位（未連携）：巻')
  const changed=visibleSizeNote(note,{...film.fields,width:350})
  assert.match(changed,/原反幅.*320/)
  assert.doesNotMatch(changed,/継ぎ目/)
  assert.equal(specAttributes(film).find(x=>x.label==='原反幅')?.value,'320 mm')
  const other=structuredClone(film)
  delete other.fields.splice
  other.drawing!.version='B'
  other.extra[1].unit='袋'
  const rows=compareSpecifications([film,other].map((specification,i)=>({specification,summary:'',notes:'',quantities:i?'12kg':'12巻'})))
  assert.deepEqual(rows.filter(row=>row.different).map(r=>r.id),['quantity','issues','film/splice',JSON.stringify(['extra','入数',2]),'drawing'])
  assert.deepEqual(rows.find(row=>row.id==='film/splice')?.values,['0',null])
  assert.deepEqual(rows.find(row=>row.id==='drawing')?.values,['図-1 / A','図-1 / B'])
  assert.deepEqual(film.fields,{width:320,splice:0,layers:'PE / PET'})
})

// Run in a full HQ snapshot. Verify traceability and import boundaries, not production readiness.
import assert from 'node:assert/strict'
import {createHash} from 'node:crypto'
import {execFileSync} from 'node:child_process'
import {readFileSync} from 'node:fs'
import {posix as path} from 'node:path'
import ts from 'typescript'

const git=(...a)=>execFileSync('git',a,{encoding:'utf8'}).trim()
const list=(...a)=>git(...a).split('\n').filter(Boolean)
const files=new Set(list('ls-files'))
const doc=readFileSync('docs/BAO_HQ_ACCEPTANCE.md','utf8')
const ids=Object.entries({B:7,C:8,G:7,O:11,S:5,K:10,D:9}).flatMap(([prefix,count])=>
  Array.from({length:count},(_,n)=>prefix+String(n+1).padStart(2,'0')))
const index=doc.split('\n').filter(l=>/^\| [A-Z]\d+ /.test(l)).map(s=>s.split('|').slice(1,-1).map(c=>c.trim()))
assert.deepEqual(index.map(row=>row[0]),ids,'Missing or repeated requirement')
for(const row of index){
  assert.equal(row.length,8)
  const [id,name,state,owners,link,observed,next,condition]=row
  assert(name&&state&&/^#\d+( #\d+)*$/.test(owners)&&observed.length>=10&&next.length>=5&&condition.length>=10,id)
  assert.match(link,/^`[\w./-]+`$/)
  assert(files.has(link.slice(1,-1)),'Missing evidence '+id+' '+link)
}
// The source pack stays with its owner. Optionally compare the original
// register on stdin without printing, copying or uploading its contents.
if(process.argv.length>2){
  assert.deepEqual(process.argv.slice(2),['--ledger-stdin'])
  const original=readFileSync(0)
  const hash=createHash('sha256').update(original).digest('hex')
  assert.equal(hash,'16a85b6f617e5b4915cd743362754caaf27a8be8fe82f532bc7c7e32f9abbfcf','Unexpected source ledger')
  assert(doc.includes(hash))
  const keys=Array.from(original.toString('utf8').matchAll(/^\| ([A-Z]\d{2}) \|/gm),m=>m[1])
  assert.deepEqual(keys,ids,'Different source register')
  console.log('Verified original ledger digest and order')
}
// One current implementation stage per bounded task. Pending external
// evidence is an independent flag, never a second completed capability.
const stages=['コード未実装','実装済み','通常接続候補','通常接続済み（隔離）','包括検証済み']
const features=index.filter(([id])=>!['B','D'].includes(id[0]))
assert.equal(features.length,41)
assert(features.every(row=>stages.includes(row[2])))
const totals=stages.map(stage=>stage+' '+features.filter(row=>row[2]===stage).length)
assert(doc.includes(totals.join('、')),'Counts by stage out of date')
const external=features.filter(row=>row[7].startsWith('外部待ち　'))
assert(external.every(row=>row[7].slice(5).trim().length>0))
assert(doc.includes('外部待ちを併記した領域は '+external.length+' 件'),'External dependencies out of date')
const screenshots=[...new Set(Array.from(doc.matchAll(/\]\((hq\/[\w-]+\.png)\)/g),m=>'docs/'+m[1]))]
assert.deepEqual(screenshots.sort(),[...files].filter(f=>f.startsWith('docs/hq/')).sort())
assert.equal(screenshots.length,12)
for(const file of screenshots){
  const data=readFileSync(file)
  assert(data.length>1000&&data.length<500000&&data.toString('hex',0,8)==='89504e470d0a1a0a',file)
  assert([320,360,390,1280].includes(data.readUInt32BE(16)),file)
}
assert.equal(doc.split('\n').filter(l=>/^\| \[.+?\]\(hq\/.+?\.png\) \| #/.test(l)).length,10)
// These exercises are separate from the 11 regular entries and from each other.
function checkExercise(group,images) {
  const prefix='docs/hq-'+group+'/'
  const paths=Object.keys(images).map(name=>prefix+name+'.png')
  assert.deepEqual([...files].filter(f=>f.startsWith(prefix)).sort(),[...paths].sort())
  for(const [name,dimensions] of Object.entries(images)){
    const file=prefix+name+'.png'
    const data=readFileSync(file)
    const hash=createHash('sha256').update(data).digest('hex')
    assert(data.length>1000&&data.length<500000&&data.toString('hex',0,8)==='89504e470d0a1a0a',file)
    assert.deepEqual([data.readUInt32BE(16),data.readUInt32BE(20)],dimensions,file)
    assert(doc.split('\n').some(line=>line.includes(']('+file.slice(5)+')')&&line.includes(hash)),file)
  }
}
checkExercise('five',{'case-wide':[1280,900],'spec-wide':[1280,900],'customer-phone':[390,844],
  'changes-phone':[390,844],'invite-phone':[390,844],'factory-phone':[390,844],'quote-wide':[1280,900],
  'quote-phone':[390,844],'export-phone':[390,844],'release-phone':[390,844],
  'recover-phone':[390,844],'direct-phone':[390,844],'sign-phone':[390,844],
  'handover-phone':[390,844],'inbound-phone':[390,844],'contract-phone':[390,844],'report-small':[320,640],
  'lost-phone':[390,844],'reopened-phone':[390,844],'reopened-wide':[1280,900],'schedule-phone':[390,844],
  'shortage-phone':[390,844],'returned-phone':[390,844]})
checkExercise('history',{order:[1280,900],expiry:[390,844],'portal-wide':[1280,900],
  'repeat-wide':[1280,900],'review-mobile':[390,924],'quote-mobile':[390,844]})
checkExercise('sales',{'review-wide':[1280,900],'plan-mobile':[390,844],'lookup-mobile':[390,844]})
checkExercise('creative',{'review-wide':[1280,900],'decision-mobile':[390,844],'breakdown-mobile':[390,1738],
  'active-wide':[940,685],'active-mobile':[390,844],'active-breakdown':[390,844],
  'outcome-wide':[1280,900],'outcome-detail':[390,844],'outcome-pending':[390,844],
  'campaign-wide':[908,451],'campaign-mobile':[390,844],'campaign-breakdown':[390,844]})
checkExercise('checkout',{'cart-mobile':[390,820],'confirm-mobile':[390,820],'receipt-wide':[1280,900],
  'cup-quote-mobile':[346,876],'cup-quote-wide':[898,690],
  'usage-wide':[1280,900],'usage-confirm':[390,844],'usage-saved':[390,844],
  'usage-input':[1280,900],'usage-agree':[390,844],'usage-current':[390,844],
  'trial-wide':[1280,900],'trial-phone':[390,844]})
// Check the actual review menu against the ledger, including the interactive-only study.
const navigation=readFileSync('tests/previews/hq-navigation.tsx','utf8').split('const entries={')[1]?.split('} as const')[0]
const menu=Array.from(navigation?.matchAll(/^  \w+:\['([^']+)'/gm)??[],m=>m[1])
const overview=doc.split('### 操作見本の一覧')[1]?.split('### 採用')[0]
const documented=Array.from(overview?.matchAll(/^\| \[([^\]]+)\]\([^)]+\) \| #/gm)??[],m=>m[1])
assert.equal(menu.length,11)
assert.equal(new Set(menu).size,menu.length)
assert.deepEqual(documented,menu,'Missing, reordered or stale mock entry')
const phase1='d3c60a9815b451a95325f0e14e1181233a575f2b'
const perf='e101c8297b90c0f60157662c3f9fb981ac2296c7'
assert.equal(git('diff','--name-only',phase1,'HEAD','--','supabase','tests/local','tests/e2e'),'')
const baseline=git('merge-tree','--write-tree',phase1,perf)
assert.match(baseline,/^[a-f0-9]{40}$/)
// Only the #9 recovery and offline partial adapter are included.
// Routes, database clients and job configuration remain pinned.
const action='src/lib/actions/fulfillment.ts',partialAction='src/lib/actions/partial-inbound.ts'
assert.deepEqual(git('diff','--name-only',baseline,'HEAD','--','src/app','src/lib/actions','src/lib/supabase','.github').split('\n'),
  [action,partialAction])
assert.equal(git('ls-tree',baseline,'--',partialAction),'')
assert.equal(git('rev-parse','HEAD:'+partialAction),'532893fbb2447ec5101c4dc4f4c3fad2ff53dad1')
assert.equal(git('rev-parse',baseline+':'+action),'f44830a6bd0d4ce15eeca8cbafa768501e553e7e')
assert.equal(git('rev-parse','HEAD:'+action),'21b22277d0280e0e9482c530c9fa97b65bc7053d')
const area=/^src\/(?:lib|components)\/(contracts|product|commerce|finance|growth)\//
const input=[...files].filter(f=>area.test(f)&&/\.tsx?$/.test(f))
// Check owner boundaries even for erased imports. Only executable edges can loop at runtime.
function imports(file,source){
  const tree=ts.createSourceFile(file,source,ts.ScriptTarget.Latest,true)
  const entries=[]
  const onlyTypes=bindings=>bindings?.elements?.length>0&&bindings.elements.every(e=>e.isTypeOnly)
  function walk(node){
    if(ts.isImportDeclaration(node)){
      const c=node.importClause
      entries.push([node.moduleSpecifier.text,!!c?.isTypeOnly||(!c?.name&&onlyTypes(c?.namedBindings))])
    }else if(ts.isExportDeclaration(node)&&node.moduleSpecifier){
      entries.push([node.moduleSpecifier.text,node.isTypeOnly||onlyTypes(node.exportClause)])
    }else if(ts.isImportTypeNode(node)&&ts.isLiteralTypeNode(node.argument)){
      entries.push([node.argument.literal.text,true])
    }else if(ts.isCallExpression(node)&&(node.expression.kind===ts.SyntaxKind.ImportKeyword||
      (ts.isIdentifier(node.expression)&&node.expression.text==='require'))){
      assert.ok(node.arguments.length&&ts.isStringLiteralLike(node.arguments[0]),'Check non-static module in '+file)
      entries.push([node.arguments[0].text,false])
    }else if(ts.isImportEqualsDeclaration(node)&&ts.isExternalModuleReference(node.moduleReference)){
      entries.push([node.moduleReference.expression.text,node.isTypeOnly])
    }
    ts.forEachChild(node,walk)
  }
  walk(tree)
  return entries
}
assert.deepEqual(imports('test.ts',`import type { A } from './a'
import {type B} from './b'
import {type C, d} from './c'
export type {E} from './e'
export * from './f'
import './g'
const h=import('./h')`),[
  ['./a',true],['./b',true],['./c',false],['./e',true],['./f',false],['./g',false],['./h',false]
])
const graph=new Map()
let erased=0
for(const file of input){
  const refs=imports(file,readFileSync(file,'utf8'))
  const edges=[]
  for(const [name,typeOnly] of refs){
    if(!/^(?:@\/|\.)/.test(name))continue
    const p=name.startsWith('@/')?'src/'+name.slice(2):path.join(path.dirname(file),name)
    if(!area.test(p)||p.endsWith('.css'))continue
    const target=[p,p+'.ts',p+'.tsx',p+'/index.ts',p+'/index.tsx'].find(f=>files.has(f))
    assert.ok(target,'Unresolved '+file+' -> '+name)
    const [,owner]=file.match(area)
    const [,next]=target.match(area)
    assert.ok(owner===next||next==='contracts','Use a shared interface: '+file+' -> '+target)
    if(typeOnly)erased++
    else edges.push(target)
  }
  graph.set(file,edges)
}
const visiting=new Set(),done=new Set()
function visit(file){
  assert(!visiting.has(file),'Cycle in new area: '+[...visiting,file].join(' -> '))
  if(done.has(file))return
  visiting.add(file)
  for(const next of graph.get(file)||[])visit(next)
  visiting.delete(file)
  done.add(file)
}
for(const file of input)visit(file)
console.log('Verified history, sales, creative and checkout images against the linked digests')
console.log('Verified',ids.length,'IDs,',menu.length,'mock entries,',screenshots.length,'images,',
  input.length,'source files,',Array.from(graph.values()).flat().length,'runtime links,',erased,'type links, no new routes or migrations')

// Run in a full HQ snapshot. Verify traceability and import boundaries, not production readiness.
import assert from 'node:assert/strict'
import {execFileSync} from 'node:child_process'
import {readFileSync} from 'node:fs'
import {posix as path} from 'node:path'
import ts from 'typescript'

const git=(...a)=>execFileSync('git',a,{encoding:'utf8'}).trim()
const list=(...a)=>git(...a).split('\n').filter(Boolean)
const files=new Set(list('ls-files'))
const doc=readFileSync('docs/BAO_HQ_ACCEPTANCE.md','utf8')
const ids=Object.entries({C:8,G:7,O:11,S:5,K:10}).flatMap(([prefix,count])=>
  Array.from({length:count},(_,n)=>prefix+String(n+1).padStart(2,'0')))
const index=doc.split('\n').filter(l=>/^\| [CGOSK]\d+ /.test(l)).map(s=>s.split('|').slice(1,-1).map(c=>c.trim()))
assert.deepEqual(index.map(row=>row[0]),ids,'Missing or repeated requirement')
for(const row of index){
  assert.equal(row.length,6)
  const [id,name,state,owners,link,condition]=row
  assert(name&&state&&/^#\d+( #\d+)*$/.test(owners)&&condition.length>=10,id)
  assert.match(link,/^`[\w./-]+`$/)
  assert(files.has(link.slice(1,-1)),'Missing evidence '+id+' '+link)
}
const screenshots=[...new Set(Array.from(doc.matchAll(/\]\((hq\/[\w-]+\.png)\)/g),m=>'docs/'+m[1]))]
assert.deepEqual(screenshots.sort(),[...files].filter(f=>f.startsWith('docs/hq/')).sort())
assert(screenshots.length>=10)
for(const file of screenshots){
  const data=readFileSync(file)
  assert(data.length>1000&&data.length<500000&&data.toString('hex',0,8)==='89504e470d0a1a0a',file)
  assert([320,360,390,1280].includes(data.readUInt32BE(16)),file)
}
assert.equal(doc.split('\n').filter(l=>/^\| \[.+?\]\(hq\/.+?\.png\) \| #/.test(l)).length,10)
const phase1='d3c60a9815b451a95325f0e14e1181233a575f2b'
const perf='e101c8297b90c0f60157662c3f9fb981ac2296c7'
assert.equal(git('diff','--name-only',phase1,'HEAD','--','supabase','tests/local','tests/e2e'),'')
const baseline=git('merge-tree','--write-tree',phase1,perf)
assert.match(baseline,/^[a-f0-9]{40}$/)
assert.equal(git('diff','--name-only',baseline,'HEAD','--','src/app','src/lib/actions','src/lib/supabase','.github'),'')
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
console.log('Verified',ids.length,'IDs, 10 mock entries,',screenshots.length,'images,',
  input.length,'source files,',Array.from(graph.values()).flat().length,'runtime links,',erased,'type links, no new routes or migrations')

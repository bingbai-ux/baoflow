import { displayedFields, SPEC_TEMPLATES, specIssues, type PackageSpec } from './package-spec'

type Attribute = { id:string; label:string; value:string }
type ComparisonLine = { id:string; label:string; values:(string|null)[]; different:boolean }

export function specAttributes(spec:PackageSpec|null|undefined):Attribute[]{
  if(!spec)return []
  if(spec.schema_version!==1||!Object.hasOwn(SPEC_TEMPLATES,spec.template))return [
    {id:'revision',label:'仕様の版',value:'内容を確認してください'},
  ]
  const lines:Attribute[]=[]
  for(const f of displayedFields(spec)){
    const raw=spec.fields[f.id]
    if(raw==null||raw==='')continue
    // A bare "60" means different things for film and for cardboard.
    const unit=f.unit||''
    const suffix=unit?'（'+unit+'）':''
    const label=suffix&&f.label.endsWith(suffix)?f.label.slice(0,-suffix.length):f.label
    lines.push({id:spec.template+'/'+f.id,label,value:String(raw)+(unit?' '+unit:'')})
  }
  const counts=new Map<string,number>()
  for(const item of spec.extra){
    const n=(counts.get(item.label)??0)+1
    counts.set(item.label,n)
    lines.push({id:JSON.stringify(['extra',item.label,n]),label:item.label+(n>1?'（'+n+'）':''),
      value:item.value+(item.unit?' '+item.unit:'')})
  }
  if(spec.drawing){
    const d=spec.drawing
    lines.push({id:'drawing',label:'図面・版',value:d.number+' / '+d.version},
      {id:'position',label:'図面上の位置',value:d.position})
  }
  return lines
}

type Column = { specification?:PackageSpec|null; summary:string; notes:string; quantities:string }
export function compareSpecifications(columns:readonly Column[]){
  const lines=new Map<string,ComparisonLine>()
  columns.forEach(({specification:spec,summary,notes,quantities},index)=>{
    const add=({id,label,value}:Attribute)=>{
      if(!value)return
      const line=lines.get(id)??{id,label,values:Array<string|null>(columns.length).fill(null),different:false}
      line.values[index]=value
      lines.set(id,line)
    }
    add({id:'quantity',label:'見積候補',value:quantities})
    if(spec&&Object.hasOwn(SPEC_TEMPLATES,spec.template)){
      add({id:'template',label:'仕様の種類',value:SPEC_TEMPLATES[spec.template]})
      if(spec.schema_version===1)add({id:'issues',label:'製造までに確認',value:specIssues(spec).join('\n')})
    }
    add({id:'summary',label:'基本仕様',value:summary})
    for(const row of specAttributes(spec))add(row)
    add({id:'notes',label:'補足メモ',value:notes})
  })
  const order=['quantity','issues','revision','template','summary']
  const rank=(id:string)=>{ const n=order.indexOf(id);return n<0?order.length:n }
  return Array.from(lines.values()).sort((x,y)=>rank(x.id)-rank(y.id)).map(line=>({
    ...line,different:new Set(line.values).size>1,
  }))
}

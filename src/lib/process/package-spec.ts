import { ROLL_FIELDS, freeSizeNote, readRollField, validRollValue } from './roll-spec-notes'

export const QUANTITY_UNITS = ['個','巻','m','kg'] as const
export type QuantityUnit = typeof QUANTITY_UNITS[number]
export function isQuantityUnit(value: unknown): value is QuantityUnit {
  return QUANTITY_UNITS.some(unit => unit === value)
}
// Only a missing legacy column denotes the former piece-only format. Never turn
// an unrecognised value into pieces, or derive the unit from a note.
export function quantityUnit(value: unknown): QuantityUnit {
  if (value == null) return '個'
  if (!isQuantityUnit(value)) throw new Error('数量単位が不明です。仕様の単位を確認してください。')
  return value
}
export function quantityText(n: number, unit: unknown) {
  return n.toLocaleString('ja-JP') + quantityUnit(unit)
}
export function quoteCandidates(stored: number[] | null | undefined, oldRows: (number|null|undefined)[]) {
  const candidates = stored ?? oldRows
  return [...new Set(candidates.filter((q): q is number => Number.isSafeInteger(q) && Number(q)>0))].sort((a,b)=>a-b)
}
export const SPEC_TEMPLATES = {cup:'紙カップ',bag:'紙袋',box:'箱',film:'ロールフィルム',custom:'その他'} as const
export type SpecKind = keyof typeof SPEC_TEMPLATES
export type ExtraField = {label:string; value:string; unit:string}
export type PackageSpec = {
  schema_version: 1
  template: SpecKind
  fields: Record<string,string|number>
  extra: ExtraField[]
  // A public drawing reference is a document number and version, never a storage URL.
  drawing: {number:string; version:string; position:string} | null
}
export type SpecField = {
  id:string; label:string; zh:string; unit?:string; type:'decimal'|'integer'|'text'|'choice'
  options?:readonly string[]; required:boolean; when?:[string,string]; parameter?:string
}
const numeric = (id:string,label:string,zh:string,unit:string,parameter?:string):SpecField =>
  ({id,label,zh,unit,type:'decimal',required:true,parameter})
const text = (id:string,label:string,zh:string,required=true):SpecField => ({id,label,zh,type:'text',required})
const choice = (id:string,label:string,zh:string,options:string[]):SpecField => ({id,label,zh,type:'choice',options,required:true})
const paper = numeric('basisWeight','紙の坪量','纸张克重','g/m²')
const print = text('printing','印刷色・加工','印刷颜色及工艺')
const food = choice('foodContact','食品接触','食品接触',['あり','なし','要確認'])
const packing = text('packing','個装・梱包条件','包装要求')
const dims = [numeric('width','幅','宽度','mm','width'),numeric('height','高さ','高度','mm','height')]
const filmLabels = ['材料结构','膜宽','厚度','印刷节距','每卷长度','每卷重量','卷外径','纸芯内径','印刷面','收卷方向','基准面及走膜方向','封口面','包装机型号','胶带位置','胶带规格','每卷接头数','接头位置','光标规格','图纸版本','报价单位','食品用途及包装']
const filmUnits:Record<string,string> = {width:'mm',thickness:'µm',pitch:'mm',length:'m',weight:'kg',outer:'mm',core:'mm'}
export const TEMPLATE_FIELDS: Record<SpecKind, readonly SpecField[]> = {
  cup:[numeric('capacity','容量','容量','ml','volume'),numeric('rim','口径','杯口直径','mm','topDiameter'),
    numeric('base','底径','杯底直径','mm','bottomDiameter'),dims[1],numeric('thickness','紙厚','纸张厚度','mm'),{...paper,required:false},
    choice('coating','コーティング','淋膜',['片面PE','両面PE','PLA','水性','なし','その他','要確認']),
    {...text('coatingDetail','コーティングの指定','涂层要求'),when:['coating','その他']},
    text('lid','蓋の互換性・品番','杯盖适配'),print,food,packing],
  bag:[...dims,numeric('gusset','マチ','侧宽','mm','depth'),text('paper','紙種','纸质'),paper,
    text('handle','持ち手','提手'),print,numeric('load','耐荷重','承重','kg'),packing],
  box:[choice('basis','採寸の基準','尺寸基准',['内寸','外寸']),...dims,numeric('depth','奥行','深度','mm','depth'),
    text('paper','紙種','纸质'),numeric('thickness','厚み','厚度','mm'),text('seal','開閉・糊','开合及粘合'),print,food,
    choice('assembly','納品形態','交货形式',['組み立て','平納']),packing],
  film:ROLL_FIELDS.map((field,i)=>({id:field.key,label:field.label,zh:filmLabels[i],unit:filmUnits[field.key],
    type:field.kind,options:field.options,required:!['requestedUnit','splicePosition','tapeDetail'].includes(field.key)}))
    .filter(f=>f.id!=='requestedUnit'),
  custom:[],
}

export function emptySpec(template: SpecKind): PackageSpec {
  return {schema_version:1,template,fields:{},extra:[],drawing:null}
}
export function displayedFields(spec:PackageSpec) {
  return TEMPLATE_FIELDS[spec.template].filter(f=>!f.when||spec.fields[f.when[0]]===f.when[1])
}
export function filmFromInputs(spec:PackageSpec, note:string):PackageSpec {
  const fields: PackageSpec['fields']={}
  for (const f of ROLL_FIELDS) {
    if(f.key==='requestedUnit') continue
    const value=readRollField(note,f).trim()
    if (!value) continue
    if (!validRollValue(f,value)) throw new Error(f.label+'を確認してください。')
    fields[f.key]=f.kind==='decimal'||f.kind==='integer'?Number(value):value
  }
  return {...spec,template:'film',fields}
}
const unresolved=(value:unknown)=>['','要確認','未定','未確認'].includes(String(value??'').trim())
export function specIssues(spec:PackageSpec):string[] {
  const out=displayedFields(spec).filter(f=>{
    const value=spec.fields[f.id]
    if (unresolved(value)) return f.required
    if(f.type==='choice') return !f.options?.includes(String(value))
    if(f.type==='text') return typeof value!=='string'||value.length>1000
    return !Number.isFinite(Number(value)) || Number(value)>1e9 || (f.type==='integer'&&!Number.isInteger(Number(value))) || (f.id==='splice'?Number(value)<0:Number(value)<=0)
  }).map(f=>f.label)
  if (spec.drawing ? [spec.drawing.number,spec.drawing.version,spec.drawing.position].some(unresolved)
    : spec.template==='film'||spec.template==='box') out.push('図面番号・版・参照位置')
  if (spec.extra.some(row=>unresolved(row.label)||unresolved(row.value))) out.push('追加仕様の項目名・内容')
  if (spec.template==='film') {
    if(spec.fields.tape && spec.fields.tape!=='なし' && unresolved(spec.fields.tapeDetail)) out.push('テープの正式名称・基準')
    if(Number(spec.fields.splice)>0 && unresolved(spec.fields.splicePosition)) out.push('継ぎ目の位置・条件')
  }
  return out
}
export function cleanSpec(spec:PackageSpec):PackageSpec {
  const fields: PackageSpec['fields']={}
  for(const f of displayedFields(spec)) {
    const raw=String(spec.fields[f.id]??'').trim()
    if(!raw)continue
    if(f.type==='decimal'||f.type==='integer') {
      if(!/^\d+(\.\d+)?$/.test(raw)||Number(raw)>1e9||(f.id!=='splice'&&Number(raw)<=0)||(f.type==='integer'&&!Number.isSafeInteger(Number(raw)))) throw new Error(f.label+'の数値を確認してください。')
      fields[f.id]=Number(raw)
    } else {
      if(raw.length>1000|| (f.type==='choice'&&!f.options?.includes(raw))) throw new Error(f.label+'を確認してください。')
      fields[f.id]=raw
    }
  }
  const extra=spec.extra.map(e=>({label:e.label.trim(),value:e.value.trim(),unit:e.unit.trim()}))
  if(extra.some(e=>!e.label||!e.value||e.label.length>64||e.value.length>500||e.unit.length>16)||new Set(extra.map(e=>e.label)).size!==extra.length||extra.length>20) throw new Error('追加仕様は異なる項目名と内容を入力してください（20件まで）。')
  const d=spec.drawing
  const drawing=d&&(d.number.trim()||d.version.trim()||d.position.trim())?{number:d.number.trim(),version:d.version.trim(),position:d.position.trim()}:null
  if(drawing&&(!drawing.number||!drawing.version||!drawing.position||Object.values(drawing).some(x=>x.length>120||/:\/\/|[<>]/.test(x))))throw new Error('図面番号・版・参照位置を入力してください。URLは記入できません。')
  return {...spec,fields,extra,drawing}
}
export function specDetails(spec:PackageSpec|null|undefined,lang:'ja'|'zh'='ja'):string[] {
  if(!spec)return []
  if(spec.schema_version!==1||!Object.hasOwn(TEMPLATE_FIELDS,spec.template))return ['仕様の版を確認してください']
  const d=spec.drawing
  return [
    ...displayedFields(spec).flatMap(f=>{
      const value=spec.fields[f.id]
      return value===undefined||value===''?[]:[(lang==='zh'?f.zh:f.label)+'　'+value+(f.unit&&!f.label.includes('（')?f.unit:'')]
    }),
    ...spec.extra.map(e=>e.label+'　'+e.value+e.unit),
    ...(d?[(lang==='zh'?'图纸':'図面')+'　'+d.number+' / '+d.version+' / '+d.position]:[]),
  ]
}

export interface FrozenFields {
  quantity_unit?: QuantityUnit | null
  specification?: PackageSpec | null
  spec_revision?: string | null
  diagram?: { id:string;version:string;sha256:string } | null
  pending_fields?: string[]
  size_note?: string | null
  diameter_mm?: number | null
  capacity_text?: string | null
  category_note?: string | null
  material_note?: string | null
  print_note?: string | null
  accessories?: string[] | null
  accessories_note?: string | null
}
export function sharedFields(s:FrozenFields,lang:'ja'|'zh'='ja') {
  const lines=[s.diameter_mm!=null?'Ø '+s.diameter_mm+' mm':null,s.capacity_text,s.category_note,
    s.material_note,s.print_note,...(s.accessories??[]),s.accessories_note,
    s.specification?.template==='film'?freeSizeNote(s.size_note||''):s.size_note,
    ...specDetails(s.specification,lang)]
  return lines.filter((v):v is string=>!!v)
}
export function exportUnit(unit:unknown){
  const u=quantityUnit(unit)
  return u==='個'?'pcs':u==='巻'?'卷':u
}

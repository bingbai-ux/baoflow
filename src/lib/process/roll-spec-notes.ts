// Draft input helper. Existing size_note is the persisted human-readable record.
// This is not an RFQ snapshot, validated production specification or quantity conversion.
export type RollField = {
  key: string
  label: string
  kind: 'text' | 'decimal' | 'integer' | 'choice'
  options?: readonly string[]
  allowZero?: boolean
}
export const ROLL_FIELDS: readonly RollField[] = [
  { key:'layers', label:'材質構成・各層', kind:'text' },
  { key:'width', label:'原反幅（mm）', kind:'decimal' },
  { key:'thickness', label:'厚み（µm）', kind:'decimal' },
  { key:'pitch', label:'印刷ピッチ（mm）', kind:'decimal' },
  { key:'length', label:'1巻の長さ（m）', kind:'decimal', options:['500','1000','1500','2000'] },
  { key:'weight', label:'1巻の重量（kg）', kind:'decimal' },
  { key:'outer', label:'ロール外径（mm）', kind:'decimal' },
  { key:'core', label:'紙管内径（mm）', kind:'decimal', options:['76.2','152.4'] },
  { key:'side', label:'印刷面', kind:'choice', options:['外巻き','内巻き','要確認'] },
  { key:'winding', label:'巻き方向', kind:'choice', options:['時計回り（基準面を指定）','反時計回り（基準面を指定）','図面で指定','要確認'] },
  { key:'view', label:'巻き方向の基準面・送り方向・絵柄の先頭', kind:'text' },
  { key:'seal', label:'シール面・表裏', kind:'text' },
  { key:'machine', label:'包装機・機械側の仕様', kind:'text' },
  { key:'tape', label:'プライステープ等の位置', kind:'choice', options:['左（基準面を指定）','中央','右（基準面を指定）','図面で指定','なし','要確認'] },
  { key:'tapeDetail', label:'テープの正式名称・用途・位置基準', kind:'text' },
  { key:'splice', label:'継ぎ目許容数（1巻）', kind:'integer', allowZero:true },
  { key:'splicePosition', label:'継ぎ目の位置・条件', kind:'text' },
  { key:'mark', label:'アイマーク位置・色・寸法', kind:'text' },
  { key:'diagram', label:'工場図面の番号・版・確認事項', kind:'text' },
  { key:'requestedUnit', label:'希望する見積単位（未連携）', kind:'choice', options:['巻','m','kg','個','要確認'] },
  { key:'use', label:'食品用途・使用条件・梱包', kind:'text' },
]
const prefix = (field: RollField) => '【ロール仕様】' + field.label + '：'
const split = (note: string) => note.split(/\r?\n/)
const generated = (line: string) => ROLL_FIELDS.some(field => line.startsWith(prefix(field)))
export const hasRollNotes = (note: string) => split(note).some(generated)
export function readRollField(note: string, field: RollField): string {
  return split(note).find(line => line.startsWith(prefix(field)))?.slice(prefix(field).length) ?? ''
}
export function freeSizeNote(note: string): string {
  return split(note).filter(line => !generated(line)).join('\n')
}
// Some versions saved both a typed specification and its generated text.
// Suppress only a provably identical line at display time. Preserve older
// units, conflicting values and unrecognised notes for human review.
export function visibleSizeNote(note:string,fields?:Readonly<Record<string,unknown>>) {
  if(!fields)return note
  return split(note).filter(line=>{
    const field=ROLL_FIELDS.find(f=>line.startsWith(prefix(f)))
    if(!field||field.key==='requestedUnit')return true
    const value=fields[field.key]
    const raw=line.slice(prefix(field).length).trim()
    if(typeof value==='number')return !validRollValue(field,raw)||Number(raw)!==value
    return !raw||raw!==value
  }).join('\n').trim()
}
export function replaceFreeSizeNote(note: string, free: string): string {
  return [...(free ? [free] : []), ...split(note).filter(generated)].join('\n')
}
export function updateRollField(note: string, field: RollField, value: string): string {
  const rest = split(note).filter(line => !line.startsWith(prefix(field)))
  const existing = rest.join('\n')
  // Free text stays intact; only the chosen template field changes.
  return value ? [existing, prefix(field) + value.replace(/[\r\n]/g, ' ')].filter(Boolean).join('\n') : existing
}
export function validRollValue(field: RollField, value: string): boolean {
  if (!value.trim()) return true
  if (field.kind === 'choice') return !!field.options?.includes(value)
  if (field.kind === 'text') return value.length <= 1000
  const raw = value.trim()
  const number = Number(raw)
  return (field.kind === 'integer' ? /^\d+$/.test(raw) : /^\d+(?:\.\d+)?$/.test(raw))
    && Number.isFinite(number) && number <= 1e9 && (field.allowZero ? number >= 0 : number > 0)
}
export function invalidRollField(note: string): RollField | undefined {
  return ROLL_FIELDS.find(field => {
    const matches = split(note).filter(line => line.startsWith(prefix(field)))
    return matches.length > 1 || !validRollValue(field, readRollField(note, field))
  })
}

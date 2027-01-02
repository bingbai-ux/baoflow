export type DirectoryClient = {id:string;company_name:string;short_name:string|null}
export type WarehouseDirectory = {kind:'shipping'|'warehouse'|'unassigned';clients:DirectoryClient[]}
export type WarehouseOperator = {id:string;name:string|null;email:string|null}
type Decision = 'allow'|'revoke'
export type WarehouseEvent = {
  id:string;operatorId:string;clientId:string;decision:Decision|'disabled'
  through:string|null;reason:string;at:string;actor:string|null
}
export interface WarehouseRoster {
  partner:string;active:boolean;today:string
  people:WarehouseOperator[];clients:{id:string;name:string}[];latest:WarehouseEvent[]
}
export interface WarehouseChange {
  operatorId:string;clientId:string;partnerId:string
  operator:[string|null,string|null];client:string;partner:string
  previous:string|null;decision:Decision;reason:string;through:string|null;confirmed:boolean
}

export const warehouseId=(id:unknown):id is string=>
  typeof id==='string' && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(id)
const name=(s:unknown)=>s===null||typeof s==='string'
const day=(s:unknown)=>typeof s==='string'&&/^\d{4}-\d\d-\d\d$/.test(s)&&Number.isFinite(Date.parse(s))
const distinct=(rows:{id:string}[])=>new Set(rows.map(r=>r.id)).size===rows.length

// Strip any unexpected columns before passing the directory to the browser.
export function readWarehouseDirectory(value:unknown):WarehouseDirectory|null {
  const d=value as WarehouseDirectory
  if (!d||!['warehouse','shipping','unassigned'].includes(d.kind)||!Array.isArray(d.clients)||
    (d.kind!=='warehouse'&&d.clients.length)||d.clients.some(c=>!c||!warehouseId(c.id)||
      typeof c.company_name!=='string'||!name(c.short_name))||!distinct(d.clients))return null
  return {kind:d.kind,clients:d.clients.map(({id,company_name,short_name})=>({id,company_name,short_name}))}
}

export function readWarehouseRoster(raw:unknown):WarehouseRoster|null {
  const d=raw as WarehouseRoster
  if(!d||typeof d.partner!=='string'||typeof d.active!=='boolean'||!day(d.today)||
    !Array.isArray(d.people)||!Array.isArray(d.clients)||!Array.isArray(d.latest)||
    d.people.some(p=>!p||!warehouseId(p.id)||!name(p.email)||!name(p.name))||
    d.clients.some(c=>!c||!warehouseId(c.id)||typeof c.name!=='string')||
    d.latest.some(e=>!e||![e.id,e.operatorId,e.clientId].every(warehouseId)||
      !['allow','revoke','disabled'].includes(e.decision)||(e.decision==='allow'?!day(e.through):e.through!==null)||
      typeof e.reason!=='string'||!name(e.actor)||typeof e.at!=='string'||!Number.isFinite(Date.parse(e.at)))||
    !distinct(d.people)||!distinct(d.clients)||!distinct(d.latest))return null
  return d
}

export function liveWarehouseAccess(entry:WarehouseEvent|undefined,roster:WarehouseRoster) {
  return !!(entry && roster.active && entry.decision==='allow' && entry.through && entry.through>=roster.today)
}

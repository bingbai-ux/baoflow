import type {createClient} from './server'

const uuid=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
type Scope='staff'|'factory'|'client'|'logistics'

// For protected pages only. Auth.getUser in middleware verifies the active
// login first. Read the live role again within the signed-in user's database
// session to detect changes since routing. Never infer a role from the URL,
// cookies, client-supplied IDs, headers or a previous request.
export async function pageActor(db:Pick<Awaited<ReturnType<typeof createClient>>,'rpc'>,scope:Scope) {
  const {data,error}=await db.rpc('phase1_page_actor')
  if(error || !data || typeof data.id!=='string'||!uuid.test(data.id)||
    (scope==='staff'?data.role!=='admin' && data.role!=='sales':data.role!==scope)||
    !(data.label===null || (['factory','logistics'].includes(scope) && typeof data.label==='string')) ||
    !(data.factoryId===null || (scope==='factory' && typeof data.factoryId==='string' && uuid.test(data.factoryId)))){
    throw new Error('利用者と現在の担当範囲を確認できませんでした。再読み込みしてください。')
  }
  return {id:data.id as string,label:data.label as string|null,factory_id:data.factoryId as string|null}
}

import { createClient } from '@/lib/supabase/server'
import { readWarehouseDirectory } from './access'

export async function isDeliveryOnly() {
  const db=await createClient()
  const {data,error}=await db.rpc('phase1_warehouse_directory')
  const directory=readWarehouseDirectory(data)
  if(error||!directory) throw Error('物流の担当範囲を確認できませんでした')
  return directory.kind==='shipping'
}

import type { createClient } from '@/lib/supabase/server'
import { readFactoryWork } from './work'

export function factoryWork(db:Awaited<ReturnType<typeof createClient>>,ids:string[]){
  return readFactoryWork(ids,async batch=>{
    const {data,error}=await db.rpc('phase1_factory_work',{p_ids:batch})
    return error ? null : data
  })
}

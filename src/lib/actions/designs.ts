'use server'

import { requireSalesAccess } from './deal-access'
import { fileProblem, refreshFiles, storeStaffFile } from '@/lib/process/staff-file-server'
import { createClient } from '@/lib/supabase/server'
import { revalidatePath } from 'next/cache'
import { classifyFile, type FileType } from '@/lib/utils/file-classify'

const BUCKET = 'deal-images' // Cleanup of existing public records only.

export interface DesignFileRow {
  id: string
  deal_id: string
  version_number?: number
  file_url: string
  storage_path: string | null
  file_name: string | null
  file_type: string | null
  comment: string | null
  category: string | null
  created_at: string
  // Sprint 7-4-2-A (migration 027 で追加): 添付ファイルメタデータ
  file_extension: string | null
  file_size_bytes: number | null
  thumbnail_generated: boolean
  // Sprint 7-4-2-A: classifyFile() で計算したカテゴリ (DB 列ではなく派生値、一覧で使う)
  file_category: FileType
}

export async function listDesignFiles(dealId: string): Promise<DesignFileRow[]> {
  const supabase = await createClient()
  const { data, error } = await supabase
    .from('deal_design_files')
    .select(
      'id, deal_id, version_number, file_url, storage_path, file_name, file_type, comment, category, created_at, file_extension, file_size_bytes, thumbnail_generated'
    )
    .eq('deal_id', dealId)
    .order('created_at', { ascending: false })
  if(error||!Array.isArray(data))throw Error('添付一覧を取得できません。再読み込みしてください。')
  // file_category を派生フィールドとして付加
  return (data || []).map((r) => ({
    ...r,
    file_category: classifyFile(r.file_extension as string | null),
  })) as DesignFileRow[]
}

// Older gallery callers retain the same result shape and limits.
export async function uploadDesignImage(
  dealId: string,
  file: File,
  comment?: string | null,
  category?: string | null
): Promise<{ data: DesignFileRow | null; error: string | null }> {
  const supabase = await createClient()

  const error=await requireSalesAccess(supabase)
  if(error)return {data:null,error}
  if(!(file instanceof File)||!file.size||file.size>52428800)return {data:null,error:'空でない50MB以内のファイルを選択してください。'}
  try {
    const result=await storeStaffFile(dealId,file,comment,category)
    if(!result.data)return {data:null,error:result.error}
    return {data:{...result.data,file_category:classifyFile(result.data.file_extension)},error:null}
  }catch{return {data:null,error:fileProblem()}}
}

export async function deleteDesignImage(
  fileId: string, expectedVersion?: number
): Promise<{ success: boolean; error?: string }> {
  const supabase = await createClient()
  const accessError = await requireSalesAccess(supabase)
  if (accessError) return { success: false, error: accessError }

  const { data: existing } = await supabase
    .from('deal_design_files')
    .select('id, deal_id, version_number, storage_path, file_url, category')
    .eq('id', fileId)
    .single()

  if (!existing) return { success: false, error: '対象が見つかりません' }
  if (existing.file_url?.startsWith('/api/case-files/')&&['mail_in','talk_link'].includes(existing.category||''))
    return {success:false,error:'受信原本はここでは削除できません。'}

  if (existing.file_url?.startsWith('/api/case-files/')) {
    if (!expectedVersion || existing.version_number!==expectedVersion)
      return {success:false,error:'添付の版が変わっています。一覧を開き直してください。'}
    const removal=await supabase.rpc('phase1_withdraw_staff_file',{p_id:fileId,p_version:expectedVersion})
    if(removal.error||removal.data!==true)return {success:false,error:fileProblem(removal.error?.message)}
    refreshFiles(existing.deal_id)
    return {success:true}
  }
  const { error } = await supabase.from('deal_design_files').delete().eq('id', fileId).select('id').single()
  if (error) return { success: false, error: error.message }
  // Preserve the referenced blob when DB deletion fails; clean up only after success.
  const cleanup = existing.storage_path ? await supabase.storage.from(BUCKET).remove([existing.storage_path]) : { error: null }
  revalidatePath(`/deals/${existing.deal_id}`)
  revalidatePath(`/deals/${existing.deal_id}/designs`)
  return cleanup.error ? { success: false, error: '添付記録を削除しましたが、ファイルの削除に失敗しました。管理者へ確認してください' } : { success: true }
}

export async function updateDesignComment(
  fileId: string,
  comment: string
): Promise<{ success: boolean; error?: string }> {
  const supabase = await createClient()
  const accessError = await requireSalesAccess(supabase)
  if (accessError) return { success: false, error: accessError }
  const trimmed = comment.trim().slice(0, 300)

  const { data, error } = await supabase
    .from('deal_design_files')
    .update({ comment: trimmed || null })
    .eq('id', fileId)
    .select('deal_id')
    .single()

  if (error) return { success: false, error: error.message }
  if (data?.deal_id) {
    revalidatePath(`/deals/${data.deal_id}`)
    revalidatePath(`/deals/${data.deal_id}/designs`)
  }
  return { success: true }
}

export async function updateDesignCategory(
  fileId: string,
  category: string | null
): Promise<{ success: boolean; error?: string }> {
  const supabase = await createClient()
  const accessError = await requireSalesAccess(supabase)
  if (accessError) return { success: false, error: accessError }
  const { data, error } = await supabase
    .from('deal_design_files')
    .update({ category: category || null })
    .eq('id', fileId)
    .select('deal_id')
    .single()
  if (error) return { success: false, error: error.message }
  if (data?.deal_id) {
    revalidatePath(`/deals/${data.deal_id}`)
    revalidatePath(`/deals/${data.deal_id}/designs`)
  }
  return { success: true }
}

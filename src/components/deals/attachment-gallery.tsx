'use client'

// Sprint 7-4-2-B (§0.5-1): 添付ファイル Masonry 一覧。
//
// PDF サムネ生成は採用せず、アイコン + ファイル名 + 容量で代替 (1行判断):
//   pdf.js のクライアント生成は worker bundle が重く、Next.js での導入も
//   webpack 設定変更が必要。Sprint 7 のスコープ (§0.5-1) には PDF サムネを
//   "実装可否を見極めて" とあるので、軽量パスを選択。Phase 2 で必要なら
//   サーバー側 (pdf-poppler 等) で再検討。

import { useRef, useState, useSyncExternalStore, useTransition } from 'react'
import { filePreview } from '@/lib/process/file-preview'
import { uploadProcessFiles } from '@/lib/process/upload'
import { restoreStaffFile, withdrawnStaffFiles, type WithdrawnFile } from '@/lib/actions/staff-files'
import { useRouter } from 'next/navigation'
import {
  FileText,
  FileArchive,
  FileBox,
  File as FileIcon,
  Trash2,
  Upload,
} from 'lucide-react'
import {
  deleteDesignImage,
  type DesignFileRow,
} from '@/lib/actions/designs'
import { useUi } from '@/components/ui/ui-store'
import {
  classifyFile,
  formatFileSize,
  type FileType,
} from '@/lib/utils/file-classify'

interface Props {
  dealId: string
  initial: DesignFileRow[]
}

// File category → アイコンと色 (画像以外の表示で使用)
const TYPE_ICON: Record<FileType, { Icon: typeof FileIcon; bg: string; fg: string; label: string }> = {
  image: { Icon: FileIcon, bg: 'rgba(233,240,86,0.28)', fg: '#666C14', label: 'IMG' },
  pdf: { Icon: FileText, bg: '#FFD8C2', fg: '#FF5C34', label: 'PDF' },
  zip: { Icon: FileArchive, bg: '#FFD8C2', fg: '#FF5C34', label: 'ZIP' },
  design: { Icon: FileBox, bg: '#D7EFFF', fg: '#D7EFFF', label: 'DSGN' },
  document: { Icon: FileText, bg: '#D7EFFF', fg: '#D7EFFF', label: 'DOC' },
  other: { Icon: FileIcon, bg: '#FBFAF6', fg: '#84787D', label: 'FILE' },
}

// A native details section can open before its client code has loaded.
const subscribe = () => () => {}
export function AttachmentGallery({ dealId, initial }: Props) {
  const interactive = useSyncExternalStore(subscribe, () => true, () => false)
  const router = useRouter()
  const { toast } = useUi()
  const inputRef = useRef<HTMLInputElement>(null)
  const [isUploading, startUpload] = useTransition()
  const [isDeleting, startDelete] = useTransition()
  const [isDragging, setDragging] = useState(false)

  const locked=useRef(false)
  const [uploadError,setUploadError]=useState('')
  const [revision,setRevision]=useState(0)

  const handleFiles = (files: FileList | null) => {
    if(!files?.length||locked.current)return
    const selected=Array.from(files)
    locked.current=true
    setUploadError('')
    if(inputRef.current)inputRef.current.value=''
    startUpload(async()=>{
      try {
        const count=await uploadProcessFiles(dealId,null,selected)
        toast(count+'件の添付を確認して保存しました')
      }catch(e){
        setUploadError(e instanceof Error?e.message:'結果を確認できません。同じファイルで再試行してください。')
      }finally{
        locked.current=false
        router.refresh()
      }
    })
  }

  const handleDelete = (id: string, fname: string, version?:number) => {
    if (!confirm(`「${fname}」を削除しますか?`)) return
    startDelete(async () => {
      const r = await deleteDesignImage(id,version)
      if (!r.success) toast(r.error || '削除に失敗しました', 'warn')
      else {setRevision(n=>n+1);router.refresh()}
    })
  }

  const onDrop = (e: React.DragEvent) => {
    e.preventDefault()
    setDragging(false)
    handleFiles(e.dataTransfer.files)
  }

  return (
    <div className="space-y-3">
      {/* Upload dropzone */}
      <div
        onDragOver={(e) => {
          e.preventDefault()
          setDragging(true)
        }}
        onDragLeave={() => setDragging(false)}
        onDrop={onDrop}
        className={`border-2 border-dashed rounded-[12px] p-3 text-center text-[11px] transition-colors ${
          isDragging
            ? 'border-[#351E28] bg-[#FBFAF6] text-[#351E28]'
            : 'border-[#E2E1DA] text-[#84787D] hover:border-[#E2E1DA]'
        }`}
      >
        <Upload className="w-4 h-4 inline mr-1.5 align-text-bottom" />
        {interactive ? <span>ファイルをドラッグ&ドロップ、または </span> : <span role="status">添付操作を準備中… </span>}
        <button
          type="button"
          onClick={() => inputRef.current?.click()}
          disabled={!interactive || isUploading}
          className="underline text-[#351E28] disabled:opacity-50"
        >
          {isUploading ? 'アップロード中…' : '選択'}
        </button>
        <span className="block text-[9.5px] text-[#84787D] mt-0.5">
          画像 / PDF / ZIP / AI / PSD / DOC / XLSX … 全形式 OK · 上限 50 MB / 件
        </span>
        <input
          ref={inputRef}
          disabled={!interactive || isUploading}
          type="file"
          multiple
          className="hidden"
          onChange={(e) => handleFiles(e.target.files)}
        />
      </div>

      {uploadError && <p role="alert" className="text-sm text-[var(--red)]">{uploadError}</p>}
      {interactive && <RestoreAttachments key={dealId+revision} dealId={dealId} />}
      {initial.length === 0 ? (
        <p className="text-[11px] text-[#84787D] text-center py-4">添付ファイルはまだありません</p>
      ) : (
        // Masonry: CSS columns で 2 列に均等分配。画像は縦サイズが異なってもスムーズに並ぶ。
        <div className="columns-1 sm:columns-2 gap-2 [column-fill:_balance]">
          {initial.map((f) => (
            <Card
              key={f.id}
              file={f}
              onDelete={(fname) => handleDelete(f.id, fname,f.version_number)}
              isDeleting={!interactive || isDeleting}
            />
          ))}
        </div>
      )}
    </div>
  )
}

function Card({
  file,
  onDelete,
  isDeleting,
}: {
  file: DesignFileRow
  onDelete: (fname: string) => void
  isDeleting: boolean
}) {
  const cat: FileType = file.file_category || classifyFile(file.file_extension)
  const [failed,setFailed]=useState(false)
  const isImage = cat === 'image' && !failed && (!file.file_url.startsWith('/api/case-files/') ||
    /\.(png|jpe?g|gif|webp)$/i.test(file.file_name||''))
  const meta = TYPE_ICON[cat]
  const Icon = meta.Icon

  return (
    <div className="group/card relative mb-2 break-inside-avoid bg-white border border-[#E2E1DA] rounded-[12px] overflow-hidden hover:border-[#E2E1DA]">
      {isImage ? (
        <a href={file.file_url} target="_blank" rel="noreferrer" className="block" aria-label={(file.file_name||'画像')+' の原本を開く'}>
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img src={filePreview(file.file_url)} alt={file.file_name || ''} className="w-full block"
            onError={()=>setFailed(true)} loading="lazy"/>
        </a>
      ) : (
        <a
          href={file.file_url}
          target="_blank"
          rel="noreferrer"
          className="block px-3 py-3 hover:bg-[#FBFAF6] no-underline text-inherit"
        >
          <div className="flex items-center gap-2 mb-1">
            <span
              className="inline-flex items-center justify-center w-7 h-7 rounded-[8px] flex-shrink-0"
              style={{ background: meta.bg, color: meta.fg }}
            >
              <Icon className="w-3.5 h-3.5" />
            </span>
            <span
              className="text-[9px] font-display font-bold tracking-wider"
              style={{ color: meta.fg }}
            >
              {meta.label}
            </span>
            {file.file_extension && (
              <span className="text-[9px] text-[#84787D] uppercase tabular-nums">
                .{file.file_extension}
              </span>
            )}
          </div>
        </a>
      )}
      {failed && <p className="px-2 text-xs" role="status">画像を表示できません。原本を開いて確認してください。</p>}
      {/* Footer: filename + size + delete */}
      <div className="px-2.5 py-1.5 border-t border-[#EFEFEA] flex items-start gap-1.5">
        <div className="flex-1 min-w-0">
          <p className="text-[10.5px] text-[#351E28] truncate" title={file.file_name || ''}>
            {file.file_name || '(無名)'}
          </p>
          <p className="text-[9px] text-[#84787D] tabular-nums">
            {formatFileSize(file.file_size_bytes)}
          </p>
        </div>
        {file.file_url.startsWith('/api/case-files/')&&['mail_in','talk_link'].includes(file.category||'')?<span className="text-xs">受信原本</span>:<button
          type="button"
          onClick={(e) => {
            e.preventDefault()
            e.stopPropagation()
            onDelete(file.file_name || '(無名)')
          }}
          disabled={isDeleting}
          className="min-h-9 min-w-9 grid place-items-center flex-shrink-0 text-[#B03616] hover:bg-[#FFD8C2] rounded-[3px] p-0.5 disabled:opacity-30"
          aria-label={(file.file_name||'添付')+' を削除'}
          title="削除"
        >
          <Trash2 className="w-3 h-3" />
        </button>}
      </div>
    </div>
  )
}

function RestoreAttachments({dealId}:{dealId:string}){
  const router=useRouter()
  const [rows,setRows]=useState<WithdrawnFile[]|null>(null)
  const [notice,setNotice]=useState('')
  const [error,setError]=useState('')
  const [busy,setBusy]=useState(false)
  const lock=useRef(false)
  async function load(item?:WithdrawnFile){
    if(lock.current)return
    lock.current=true
    setBusy(true)
    setError('')
    setNotice('')
    try {
      if(item){
        const restored=await restoreStaffFile(dealId,item.id,item.version)
        if(restored.error){setError(restored.error);return}
        setNotice(item.name+' を元の添付先に復元しました。')
        router.refresh()
      }
      const result=await withdrawnStaffFiles(dealId)
      setRows(result.error?null:result.rows)
      if(result.error)setError(result.error)
    }catch{
      setError('結果を確認できません。一覧を読み直してください。')
    }finally{
      lock.current=false
      setBusy(false)
    }
  }
  return <details className="text-[13px] [overflow-wrap:anywhere]" onToggle={event=>{
    if(event.currentTarget.open)void load()
  }}>
    <summary className="cursor-pointer min-h-10 content-center font-medium">取り消した添付を復元</summary>
    <div aria-busy={busy} className="grid gap-2 p-2">
      {busy && <p role="status">原本と工程を確認中…</p>}
      {error && <p role="alert">{error} <button type="button" className="underline min-h-11" disabled={busy}
        onClick={()=>void load()}>一覧を読み直す</button></p>}
      {notice && <p role="status">{notice}</p>}
      {!busy && rows?.length===0 && <p>復元できる取り消し記録はありません。</p>}
      {rows?.map(item=><div key={item.id} className="flex gap-2 items-center justify-between">
        <span>{item.name}<small className="block">第{item.version}版　{new Date(item.at).toLocaleDateString('ja-JP',{timeZone:'Asia/Tokyo'})}</small></span>
        {item.editable ? <button type="button" disabled={busy||!!error} className="min-h-11 px-3 underline shrink-0"
          onClick={()=>void load(item)} aria-label={item.name+' を復元'}>復元</button>:<span className="shrink-0">工程確定済み</span>}
      </div>)}
    </div>
  </details>
}

'use client'

import { useRef, useState, useTransition } from 'react'
import { filePreview } from '@/lib/process/file-preview'
import { useRouter } from 'next/navigation'
import { Trash2, Upload, X } from 'lucide-react'
import {
  uploadDesignImage,
  deleteDesignImage,
  updateDesignComment,
  updateDesignCategory,
  type DesignFileRow,
} from '@/lib/actions/designs'
import { type FileCategory, FILE_CATEGORY_LABELS } from '@/lib/types'
import { formatDate } from '@/lib/utils/format'

interface DesignGalleryProps {
  dealId: string
  initial: DesignFileRow[]
}

const CATEGORIES: FileCategory[] = ['spec', 'quote', 'photo', 'contract', 'other']

export function DesignGallery({ dealId, initial }: DesignGalleryProps) {
  const router = useRouter()
  const inputRef = useRef<HTMLInputElement>(null)
  const [isUploading, startUpload] = useTransition()
  const [isDeleting, startDelete] = useTransition()
  const [isDragging, setDragging] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [lightboxId, setLightboxId] = useState<string | null>(null)
  const [filterCategory, setFilterCategory] = useState<string>('all')
  const [uploadCategory, setUploadCategory] = useState<FileCategory>('photo')

  const lightbox = lightboxId ? initial.find((f) => f.id === lightboxId) : null

  const filtered = filterCategory === 'all'
    ? initial
    : initial.filter((f) => (f.category || 'other') === filterCategory)

  const handleFiles = (files: FileList | null) => {
    if (!files || files.length === 0) return
    setError(null)
    startUpload(async () => {
      for (const file of Array.from(files)) {
        const result = await uploadDesignImage(dealId, file, null, uploadCategory)
        if (result.error) {
          setError(`${file.name}: ${result.error}`)
          break
        }
      }
      router.refresh()
    })
  }

  const handleDelete = (id: string) => {
    if (!confirm('この画像を削除しますか？')) return
    setError(null)
    startDelete(async () => {
      const r = await deleteDesignImage(id,initial.find(f=>f.id===id)?.version_number)
      if (!r.success) {
        setError(r.error || '削除に失敗しました')
        return
      }
      if (lightboxId === id) setLightboxId(null)
      router.refresh()
    })
  }

  return (
    <>
      {error && (
        <div className="bg-[#FFD8C2] border border-[#FF5C34] rounded-[12px] px-3 py-2 text-[12px] text-[#B03616] font-body mb-3">
          {error}
        </div>
      )}

      {/* Category filter */}
      <div className="flex flex-wrap gap-1 mb-3">
        <button
          type="button"
          onClick={() => setFilterCategory('all')}
          className={`inline-flex items-center gap-1 px-2 py-0.5 text-[10px] font-body rounded-full ${
            filterCategory === 'all'
              ? 'bg-[#351E28] text-[#C9A2B8]'
              : 'bg-white text-[#351E28] border border-[#E2E1DA]'
          }`}
        >
          すべて <span className="tabular-nums opacity-70">{initial.length}</span>
        </button>
        {CATEGORIES.map((c) => {
          const cnt = initial.filter((f) => (f.category || 'other') === c).length
          if (cnt === 0) return null
          const cfg = FILE_CATEGORY_LABELS[c]
          return (
            <button
              key={c}
              type="button"
              onClick={() => setFilterCategory(c)}
              className={`inline-flex items-center gap-1 px-2 py-0.5 text-[10px] font-body rounded-full ${
                filterCategory === c
                  ? 'bg-[#351E28] text-[#C9A2B8]'
                  : 'bg-white text-[#351E28] border border-[#E2E1DA]'
              }`}
            >
              <span className="w-1.5 h-1.5 rounded-full" style={{ backgroundColor: cfg.color }} />
              {cfg.label} <span className="tabular-nums opacity-70">{cnt}</span>
            </button>
          )
        })}
      </div>

      {/* Dropzone */}
      <div
        onDragOver={(e) => {
          e.preventDefault()
          setDragging(true)
        }}
        onDragLeave={() => setDragging(false)}
        onDrop={(e) => {
          e.preventDefault()
          setDragging(false)
          handleFiles(e.dataTransfer.files)
        }}
        className={`rounded-[16px] border-2 border-dashed p-6 text-center transition-colors ${
          isDragging ? 'border-[#351E28] bg-[#EFEFEA]' : 'border-[#E2E1DA] bg-white'
        }`}
      >
        <Upload className="w-5 h-5 mx-auto text-[#84787D]" />
        <p className="mt-2 text-[13px] font-body text-[#351E28]">
          画像をドラッグ＆ドロップ、または
          <button
            type="button"
            onClick={() => inputRef.current?.click()}
            className="ml-1 text-[#666C14] underline"
            disabled={isUploading}
          >
            ファイルを選択
          </button>
        </p>
        <p className="mt-1 text-[11px] font-body text-[#84787D]">
          JPEG / PNG / WebP / GIF · 1 ファイル最大 10MB · 複数枚対応
        </p>
        <div className="mt-2 inline-flex items-center gap-1.5">
          <span className="text-[10px] text-[#84787D]">アップロード時カテゴリ:</span>
          <select
            value={uploadCategory}
            onChange={(e) => setUploadCategory(e.target.value as FileCategory)}
            className="text-[11px] font-body bg-white border border-[#E2E1DA] rounded-[4px] px-1.5 py-0.5 focus:outline-none"
            disabled={isUploading}
          >
            {CATEGORIES.map((c) => (
              <option key={c} value={c}>{FILE_CATEGORY_LABELS[c].label}</option>
            ))}
          </select>
        </div>
        <input
          ref={inputRef}
          type="file"
          multiple
          accept="image/jpeg,image/png,image/webp,image/gif"
          onChange={(e) => handleFiles(e.target.files)}
          className="hidden"
        />
        {isUploading && (
          <p className="mt-2 text-[11px] font-body text-[#666C14]">アップロード中...</p>
        )}
      </div>

      {/* Grid */}
      {filtered.length === 0 ? (
        <p className="mt-6 text-center text-[13px] font-body text-[#84787D]">
          {filterCategory === 'all' ? 'まだ画像が登録されていません。' : 'このカテゴリの画像はまだありません。'}
        </p>
      ) : (
        <div className="mt-6 grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-4 xl:grid-cols-5 gap-3">
          {filtered.map((f) => (
            <DesignCard
              key={f.id}
              file={f}
              onView={() => setLightboxId(f.id)}
              onDelete={() => handleDelete(f.id)}
              busy={isDeleting}
            />
          ))}
        </div>
      )}

      {/* Lightbox */}
      {lightbox && (
        <Lightbox
          file={lightbox}
          onClose={() => setLightboxId(null)}
          onDelete={() => handleDelete(lightbox.id)}
          busy={isDeleting}
        />
      )}
    </>
  )
}

function DesignCard({
  file,
  onView,
  onDelete,
  busy,
}: {
  file: DesignFileRow
  onView: () => void
  onDelete: () => void
  busy: boolean
}) {
  return (
    <div className="bg-white rounded-[12px] border border-[#E2E1DA] overflow-hidden">
      <button
        type="button"
        onClick={onView}
        className="block w-full aspect-square bg-[#EFEFEA] focus:outline-none"
      >
        {/* eslint-disable-next-line @next/next/no-img-element */}
        <img
          src={filePreview(file.file_url)}
          alt={file.file_name || ''}
          className="w-full h-full object-cover"
          loading="lazy"
        />
      </button>
      <div className="p-2">
        <div className="flex items-center justify-between gap-1 mb-0.5">
          <p className="text-[11px] font-body text-[#351E28] truncate flex-1" title={file.file_name || ''}>
            {file.file_name || '(無題)'}
          </p>
          {file.category && (
            <span
              className="text-[8px] uppercase tracking-wider px-1.5 py-0.5 rounded-full bg-[#EFEFEA] border border-[#E2E1DA]"
              style={{ color: FILE_CATEGORY_LABELS[file.category as FileCategory]?.color || '#84787D' }}
            >
              {FILE_CATEGORY_LABELS[file.category as FileCategory]?.label || file.category}
            </span>
          )}
        </div>
        {file.comment && (
          <p className="text-[10px] font-body text-[#351E28] mt-0.5 line-clamp-2">{file.comment}</p>
        )}
        <div className="mt-1 flex items-center justify-between text-[10px] font-body text-[#84787D]">
          <span className="tabular-nums">{formatDate(file.created_at)}</span>
          <button
            type="button"
            onClick={onDelete}
            disabled={busy}
            className="text-[#B03616] p-1 rounded-[4px] hover:bg-[#FFD8C2] disabled:opacity-50"
            title="削除"
          >
            <Trash2 className="w-3 h-3" />
          </button>
        </div>
      </div>
    </div>
  )
}

function Lightbox({
  file,
  onClose,
  onDelete,
  busy,
}: {
  file: DesignFileRow
  onClose: () => void
  onDelete: () => void
  busy: boolean
}) {
  const [comment, setComment] = useState(file.comment || '')
  const [isSaving, startSave] = useTransition()
  const [savedNotice, setSavedNotice] = useState(false)

  const handleSaveComment = () => {
    if (comment === (file.comment || '')) return
    startSave(async () => {
      const r = await updateDesignComment(file.id, comment)
      if (r.success) {
        setSavedNotice(true)
        setTimeout(() => setSavedNotice(false), 2000)
      }
    })
  }

  return (
    <div
      role="dialog"
      aria-modal="true"
      onClick={onClose}
      className="fixed inset-0 z-50 bg-black/80 backdrop-blur-sm flex items-center justify-center p-4"
    >
      <div
        onClick={(e) => e.stopPropagation()}
        className="bg-white rounded-[16px] max-w-5xl w-full max-h-[90vh] flex flex-col overflow-hidden"
      >
        <div className="flex items-center justify-between px-4 py-2 border-b border-[#E2E1DA]">
          <p className="text-[13px] font-body text-[#351E28] truncate flex-1">
            {file.file_name || '(無題)'}
          </p>
          <button
            type="button"
            onClick={onClose}
            className="p-1.5 rounded-full hover:bg-[#EFEFEA]"
            aria-label="閉じる"
          >
            <X className="w-4 h-4 text-[#351E28]" />
          </button>
        </div>
        <div className="flex-1 overflow-auto bg-[#351E28] flex items-center justify-center min-h-0">
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img
            src={filePreview(file.file_url)}
            alt={file.file_name || ''}
            className="max-w-full max-h-[60vh] object-contain"
          />
        </div>
        <div className="p-4 border-t border-[#E2E1DA] space-y-2">
          <label className="block">
            <span className="text-[11px] font-body text-[#84787D]">メモ (300 文字まで)</span>
            <textarea
              value={comment}
              onChange={(e) => setComment(e.target.value.slice(0, 300))}
              onBlur={handleSaveComment}
              rows={2}
              className="mt-1 w-full px-3 py-2 text-[12px] font-body bg-white border border-[#E2E1DA] rounded-[12px] focus:outline-none focus:border-[#351E28] resize-y"
              placeholder="この画像に関するメモ"
            />
          </label>
          <div className="flex items-center justify-between">
            <span className="text-[11px] font-body text-[#84787D] tabular-nums">
              {comment.length} / 300
              {isSaving && ' · 保存中...'}
              {savedNotice && ' · 保存しました'}
            </span>
            <button
              type="button"
              onClick={onDelete}
              disabled={busy}
              className="text-[12px] font-body text-[#B03616] hover:underline disabled:opacity-50 inline-flex items-center gap-1"
            >
              <Trash2 className="w-3 h-3" />
              削除
            </button>
          </div>
        </div>
      </div>
    </div>
  )
}

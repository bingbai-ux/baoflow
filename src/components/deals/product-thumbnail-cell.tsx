'use client'

import { useRef, useTransition, useState } from 'react'
import { useRouter } from 'next/navigation'
import { Image as ImageIcon, Trash2 } from 'lucide-react'
import { useUi } from '@/components/ui/ui-store'
import {
  uploadProductThumbnail,
  clearProductThumbnail,
} from '@/lib/actions/product-thumbnail'

interface Props {
  productId: string
  thumbnailUrl: string | null
}

// A thumbnail is the display copy. Do not serve uploaded SVG markup from
// the same origin. Draw it in the browser's isolated image context instead.
async function thumbnailSource(file:File) {
  if(file.type!=='image/svg+xml'&&!/\.svg$/i.test(file.name))return file
  if(file.size>52428800)throw Error('size')
  const url=URL.createObjectURL(file)
  try{
    const image=new Image()
    image.src=url
    await image.decode()
    if(!image.naturalWidth||!image.naturalHeight)throw Error('size')
    const canvas=document.createElement('canvas')
    const scale=Math.min(1,1600/Math.max(image.naturalWidth,image.naturalHeight))
    canvas.width=Math.max(1,Math.round(image.naturalWidth*scale))
    canvas.height=Math.max(1,Math.round(image.naturalHeight*scale))
    const context=canvas.getContext('2d')
    if(!context)throw Error('preview')
    context.drawImage(image,0,0,canvas.width,canvas.height)
    const blob=await new Promise<Blob>((resolve,reject)=>canvas.toBlob(b=>b?resolve(b):reject(Error('preview')),'image/png'))
    return new File([blob],'thumbnail.png',{type:'image/png'})
  }finally{URL.revokeObjectURL(url)}
}

/**
 * Sprint 7-4-2-A (§0.5-1): スプレッド画像列のサムネイルセル。
 *
 * - 既存のサムネがあればそのまま表示 (32×32、クリック不要 — §0.5-1 確定事項)
 * - 空セルは薄いグレー枠 + ImageIcon プレースホルダー
 * - クリック → file picker (image/*) → upload → Toast → router.refresh()
 * - ホバー時に右上に削除ボタン (✕) を表示
 *
 * TODO (Sprint 7-5): クリック動線の改善。
 *   現状: クリック → ファイル選択。
 *   Sprint 7-5 でパネル「添付」タブを開く動線に切替えるか検討
 *   (一覧クリック = 添付タブを開く、別ボタンで再アップロード)。
 */
export function ProductThumbnailCell({ productId, thumbnailUrl }: Props) {
  const router = useRouter()
  const { toast } = useUi()
  const fileRef = useRef<HTMLInputElement>(null)
  const [pending, startTransition] = useTransition()
  const [hover, setHover] = useState(false)

  const handlePick = () => {
    if (pending) return
    fileRef.current?.click()
  }

  const handleChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0]
    e.target.value = '' // reset so the same file can be picked again later
    if (!file) return
    startTransition(async () => {
      let source:File
      try{source=await thumbnailSource(file)}
      catch{toast('画像の表示用コピーを作れません。PNGまたはJPEGを選択してください。','warn');return}
      const r = await uploadProductThumbnail(productId, source, thumbnailUrl)
      if (r.error) {
        toast(r.error, 'warn')
      } else {
        toast(source!==file?'表示用のPNGを保存しました':'商品画像を更新しました')
        router.refresh()
      }
    })
  }

  const handleClear = (e: React.MouseEvent) => {
    e.stopPropagation()
    if (pending) return
    if (!confirm('この商品の画像を表示から外しますか？')) return
    startTransition(async () => {
      const r = await clearProductThumbnail(productId,thumbnailUrl)
      if (r.success) {
        toast('画像を表示から外しました')
        router.refresh()
      } else {
        toast(r.error || '削除に失敗しました', 'warn')
      }
    })
  }

  return (
    <div
      className="relative inline-block"
      onMouseEnter={() => setHover(true)}
      onMouseLeave={() => setHover(false)}
    >
      <button
        type="button"
        onClick={handlePick}
        disabled={pending}
        className={`block w-8 h-8 rounded-[4px] overflow-hidden border ${
          thumbnailUrl ? 'border-[#E2E1DA]' : 'border-dashed border-[#E2E1DA] bg-[#FBFAF6]'
        } hover:ring-1 hover:ring-[#FF5C34] disabled:opacity-50`}
        title={thumbnailUrl ? '画像を差し替える' : '画像をアップロード'}
      >
        {thumbnailUrl ? (
          // eslint-disable-next-line @next/next/no-img-element
          <img
            src={thumbnailUrl}
            alt="商品サムネ"
            className="w-full h-full object-cover"
          />
        ) : (
          <span className="flex items-center justify-center w-full h-full text-[#AEB8A0]">
            <ImageIcon className="w-3.5 h-3.5" />
          </span>
        )}
      </button>
      {thumbnailUrl && hover && (
        <button
          type="button"
          onClick={handleClear}
          disabled={pending}
          className="absolute -top-1 -right-1 w-4 h-4 rounded-full bg-white border border-[#E2E1DA] flex items-center justify-center text-[#B03616] hover:bg-[#FFD8C2] disabled:opacity-50"
          title="画像を削除"
          aria-label="画像を削除"
        >
          <Trash2 className="w-2 h-2" />
        </button>
      )}
      <input
        ref={fileRef}
        type="file"
        accept="image/*"
        className="hidden"
        onChange={handleChange}
      />
    </div>
  )
}

'use client'

import { useState, type InputHTMLAttributes, type ReactNode } from 'react'
import type { Actor, Operation, Payload } from '@/lib/fulfillment/model'

export const field = 'min-h-11 w-full min-w-0 rounded-input border border-[#E2E1DA] bg-[#EFEFEA] px-3 text-base text-[#351E28] focus:border-[#351E28]'
export const ghost = 'inline-flex min-h-11 items-center justify-center rounded-full border border-[#E2E1DA] bg-white px-4 py-2 font-bold text-[#351E28] hover:brightness-95 disabled:opacity-50'
export const button = 'inline-flex min-h-11 items-center justify-center rounded-full bg-[#351E28] px-5 py-2 font-bold text-[#C9A2B8] hover:brightness-95 disabled:opacity-50'
export const section = 'min-w-0 space-y-3 rounded-card border border-[#E2E1DA] bg-white p-4'
export const note = 'rounded-input bg-[#D7EFFF] p-3 text-sm text-[#33566F]'
export const alert = 'rounded-input border border-[#FF5C34] bg-[#FFD8C2] p-3 text-sm text-[#B03616]'
export const row = 'grid min-w-0 gap-3 sm:grid-cols-2'
export const summary = 'flex min-h-11 cursor-pointer items-center font-bold underline underline-offset-4'
export const text = (data: FormData, name: string) => String(data.get(name) ?? '').trim()
export const stamp = (value: string) => new Date(value).toLocaleString('ja-JP', {
  timeZone: 'Asia/Tokyo', month:'numeric', day:'numeric', hour:'2-digit', minute:'2-digit', hour12:false,
})
export type Save = (op: Operation, input: Payload) => void

export function Field({ label, ...props }: InputHTMLAttributes<HTMLInputElement> & { label: string }) {
  return <label className="grid min-w-0 gap-1 text-sm font-bold">{label}
    <input className={field} required maxLength={512} {...props}/>
  </label>
}

export function Select({ name, label, children, onChange, defaultValue = '' }: {
  name: string; label: string; children: ReactNode; onChange?: (value: string) => void; defaultValue?: string
}) {
  return <label className="grid min-w-0 gap-1 text-sm font-bold">{label}
    <select name={name} className={field} required defaultValue={defaultValue} onChange={e => onChange?.(e.currentTarget.value)}>
      <option value="">選んでください</option>
      {children}
    </select>
  </label>
}

export function Assignment({ actors, prefix = '' }: { actors: Actor[]; prefix?: string }) {
  return <div className="grid min-w-0 gap-2">
    <Select name={prefix + 'actor'} label="担当者と所属先">
      {actors.map(a => <option key={a.id} value={a.id}>{a.name}</option>)}
    </Select>
    <div className={row}>
      <Field name={prefix + 'due'} label="回答期限" type="date"/>
      <Field name={prefix + 'expires'} label="閲覧・報告期限（日本時間）" type="date"/>
    </div>
  </div>
}

export function RecordForm({ children, save, op, payload, confirm, action, chinese = false }: {
  children?: ReactNode; save: Save; op: Operation; payload: (form: FormData) => Payload
  confirm: string; action: string; chinese?: boolean
}) {
  const [error, setError] = useState('')
  return <form className="grid min-w-0 gap-3" onSubmit={e => {
    e.preventDefault()
    setError('')
    try {
      const data = new FormData(e.currentTarget)
      if (!data.has('confirmed')) throw new Error('内容を確認してください。')
      save(op, { ...payload(data), confirmed: true })
    } catch (err) {
      setError(chinese ? '请检查输入内容。' : err instanceof Error ? err.message : '入力内容を確認してください。')
    }
  }}>
    {children}
    <label className="flex min-h-11 cursor-pointer items-center gap-2 text-sm">
      <input name="confirmed" type="checkbox" className="h-5 w-5 shrink-0 accent-[#351E28]" required/>{confirm}
    </label>
    {error && <p role="alert" className={alert}>{error}</p>}
    <button type="submit" className={button + ' sm:justify-self-start'}>{action}</button>
  </form>
}

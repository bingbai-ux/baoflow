'use client'

import Link from 'next/link'

export default function LeadError({ reset }: { reset: () => void }) {
  return <section role="alert" className="mx-auto my-6 max-w-xl rounded-card border border-[#FF5C34] bg-[#FFD8C2] p-6">
    <h1 className="text-lg font-bold">リードを読み込めませんでした</h1>
    <p className="my-4">保存の直後は、もう一度入力する前に、一覧と履歴で記録を確認してください。</p>
    <div className="flex flex-wrap gap-4">
      <button type="button" onClick={reset} className="work-primary">再読み込み</button>
      <Link href="/leads" prefetch={false} className="inline-flex min-h-11 items-center underline">リード一覧へ</Link>
    </div>
  </section>
}

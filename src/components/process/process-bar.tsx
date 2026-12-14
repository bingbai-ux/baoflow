import { PROCESS_STAGES, clampStage, stageLabel, type DaysLeft } from '@/lib/process/stages'

// 9工程の進み具合。過去=Cool Blue / 現在=Wasabi / 未来=Line（F&C D78）。
// 色だけに頼らず、必ず「3/9 工場見積」の語を添える。

export function ProcessDots({ stage }: { stage: number }) {
  const current = clampStage(stage)
  return (
    <span role="img" aria-label={`9工程中 ${current}番目: ${stageLabel(current)}`} className="inline-flex items-center gap-[3px] align-middle">
      {PROCESS_STAGES.map(s => (
        <span key={s.n} className={'h-[6px] w-[14px] rounded-full ' + (s.n < current ? 'bg-[#D7EFFF]' : s.n === current ? 'bg-[#E9F056]' : 'bg-[#E2E1DA]')} />
      ))}
    </span>
  )
}

export function ProcessCell({ stage }: { stage: number }) {
  const current = clampStage(stage)
  return (
    <span className="block">
      <ProcessDots stage={current} />
      <span className="block mt-1 text-[11px] text-[#351E28]"><span className="tabular-nums">{current} / 9</span> {stageLabel(current)}</span>
    </span>
  )
}

/** 一覧の1行用。バーと「2/9 商品」を横に並べる。 */
export function ProcessInline({ stage }: { stage: number }) {
  const current = clampStage(stage)
  return (
    <span className="inline-flex items-center gap-2 whitespace-nowrap" title={`${current} / 9 ${stageLabel(current)}`}>
      <span role="img" aria-label={`9工程中 ${current}番目`} className="inline-flex items-center gap-[2px]">
        {PROCESS_STAGES.map(s => <span key={s.n} className={'h-[6px] w-[7px] rounded-full ' + (s.n < current ? 'bg-[#D7EFFF]' : s.n === current ? 'bg-[#E9F056]' : 'bg-[#E2E1DA]')} />)}
      </span>
      <span className="text-[12px] text-[#351E28]"><span className="tabular-nums">{current}/9</span> {PROCESS_STAGES[current - 1].short}</span>
    </span>
  )
}

export function DaysLeftBadge({ value }: { value: DaysLeft }) {
  const cls = value.tone === 'over' ? 'bg-[#FFD8C2] text-[#B03616] border border-[#FF5C34]'
    : value.tone === 'soon' ? 'bg-[#FFD8C2] text-[#B03616]'
    : value.tone === 'ok' ? 'bg-[#D7EFFF] text-[#33566F]'
    : 'bg-[#EFEFEA] text-[#351E28] border border-[#E2E1DA]'
  return <span className={'inline-block whitespace-nowrap rounded-full px-2 py-[3px] text-[11px] font-bold tabular-nums ' + cls}>{value.text}</span>
}

export function ProcessBar({ stage, selected, onSelect }: { stage: number; selected?: number; onSelect?: (stage: number) => void }) {
  const current = clampStage(stage)
  return (
    <ol aria-label="工程の進み具合" className="work-progress">
      {PROCESS_STAGES.map(s => (
        <li key={s.n} aria-current={s.n === current ? 'step' : undefined} data-past={s.n < current}>
          <button type="button" data-stage={s.n} aria-pressed={selected === s.n} onClick={() => onSelect?.(s.n)}>
            <span>{s.n}</span> {s.short}
            <span className="sr-only">{s.n === current ? '現在の工程' : ''}{s.n === selected ? '・表示中' : ''}</span>
          </button>
        </li>
      ))}
    </ol>
  )
}

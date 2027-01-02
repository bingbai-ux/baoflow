// Next action only. This list is never an authorization for a write.
const instructions = {
  propose: ['製造日数と支払条件を提示', '提交生产周期和付款条件', true],
  bank: ['BAOに振込先の登録を依頼', '联系 BAO 登记收款账户', true],
  agree: ['BAOが条件と振込先を確認中', '等待 BAO 确认条款和收款账户', false],
  transfer: ['BAOの送金記録待ち', '等待 BAO 登记汇款', false],
  receipt: ['銀行明細を確認し着金を記録', '核对银行流水，登记实际到账', true],
  upload: ['BAOの校正データ登録待ち', '等待 BAO 上传校样', false],
  returned: ['BAOの修正版待ち', '等待 BAO 上传修订版', false],
  proof: ['最新版の校正を確認して回答', '查看最新校样并答复', true],
  client: ['顧客の校正回答待ち', '等待客户确认校样', false],
  sample: ['サンプル承認待ち', '等待样品确认', false],
  release: ['BAOの製造準備の引き継ぎ待ち', '等待 BAO 确认生产交接', false],
  start: ['実際の製造開始日を記録', '登记实际开工日期', true],
  submit: ['完工数量と写真・動画を提出', '提交完工数量、照片和视频', true],
  review: ['BAOの検品待ち', '等待 BAO 审核完工报告', false],
  revise: ['指摘箇所を修正して再提出', '按意见整改后重新提交', true],
  remaining: ['残りの累計完工資料を提出', '提交剩余产品的累计完工资料', true],
  label: ['ラベル貼付後の写真を提出', '上传贴标后的照片', true],
  allocate: ['BAOの発送手配待ち', '等待 BAO 安排发货', false],
  dispatch: ['実際の発送日と追跡番号を記録', '登记实际发货时间和运单号', true],
  hold: ['BAOの出荷条件再確認待ち', '等待 BAO 复核发货条件', false],
  tracking: ['割当済みの配送状況を確認', '已分配，查看发货进度', false],
  check: ['BAOに発注の状態を確認', '联系 BAO 核实订单状态', true],
  history: ['完了履歴', '历史订单', false],
} as const

export type FactoryStep=keyof typeof instructions
export type FactoryWork={step:FactoryStep;completion:string|null}
export function factoryTask(step:FactoryStep) {
  const [ja,zh,mine]=instructions[step]
  return {ja,zh,mine}
}

// Reject a missing/foreign/unknown result without retaining a partial list.
// Client-side scheduling, retry and per-order detail reads are unnecessary.
export async function readFactoryWork(ids:string[],fetchPage:(ids:string[])=>Promise<unknown>) {
  const work=new Map<string,FactoryWork>()
  if(new Set(ids).size!==ids.length)return null
  try {
    for(let i=0;i<ids.length;i+=100){
      const group=ids.slice(i,i+100)
      const rows=await fetchPage(group)
      if(!rows||typeof rows!=='object'||Array.isArray(rows)||Object.keys(rows).length!==group.length)return null
      for(const id of group) {
        if(!Object.hasOwn(rows,id))return null
        const value=(rows as Record<string,unknown>)[id]
        if(!value||typeof value!=='object'||!('step' in value)||!('completion' in value)||
           typeof value.step!=='string'||!Object.hasOwn(instructions,value.step)||
           !(value.completion===null||(typeof value.completion==='string'&&/^\d{4}-\d\d-\d\d$/.test(value.completion))))return null
        work.set(id,{step:value.step as FactoryStep,completion:value.completion})
      }
    }
  } catch {return null}
  return work
}

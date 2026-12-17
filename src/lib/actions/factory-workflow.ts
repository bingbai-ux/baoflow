'use server'
import {canCorrectRejectedWorkflowRequest} from './workflow-recovery'
import {createClient} from '@/lib/supabase/server'
import {revalidatePath} from 'next/cache'
import type {FactoryWorkflowContext} from '@/lib/factory-workflow/types'
export async function getFactoryWorkflow(orderId:string):Promise<FactoryWorkflowContext|null>{
 const db=await createClient(),{data,error}=await db.rpc('factory_order_context',{p_order_id:orderId});return error||!data?null:data as FactoryWorkflowContext
}
export async function factoryWorkflowCommand(requestId:string,orderId:string,operation:string,input:Record<string,unknown>){
 const db=await createClient(),{data:{user},error:authError}=await db.auth.getUser();if(authError||!user)return {error:'ログインしてください'}
 const {data,error}=await db.rpc('factory_workflow_command',{p_request_id:requestId,p_order_id:orderId,p_operation:operation,p_input:input})
 if(error||!data){
  const message=error?.message||''
  const reasons:Record<string,[string,string]>={
   'Production start precedes agreed final terms':['製造開始日が条件の合意日より前です。合意日と実際の開始日を確認してください','开工日期早于条款确认日期，请核对实际开工日期。'],
   'Start date precedes required receipt evidence':['製造開始日が着金日より前です。工場の着金記録と実際の開始日を確認してください','开工日期早于到账日期，请核对到账记录和实际开工日期。'],
   'Actual production start required':['製造開始日が未来の日付でないか、開始の確認根拠が入力されているかを確認してください','开工日期不能在未来，请填写实际日期和开工凭据说明。'],
   'Actual factory bank evidence required':['送金日から今日までの着金日、金額、明細番号と確認欄を見直してください','请核对金额、流水号和确认框。到账日期须在汇款日至今天之间。'],
   'Acknowledgment exceeds reported transfer':['着金額は、対象の送金記録の未確認分まで入力できます','到账金额须大于 0，且不能超过该笔汇款尚未确认的金额。'],
   'Transfer exceeds agreed total':['送金額は、合意総額の未記録分まで入力できます','汇款金额不能超过订单未付金额。'],
   'Explicit full/partial/postpaid terms required':['支払方法に合う前払額、残金の支払時期、製造日数を確認してください','请核对付款方式、预付金额、尾款时间和生产周期。'],
  }
  const [reason, errorZh]=message.includes('bank changed')?['登録銀行情報が変わりました。送金指示を止め、登録元と条件を再確認してください','收款信息有变动，请暂停汇款指示并联系 BAO 核实条款和账户。']
   :message.includes('upfront receipt')?['工場の前払着金確認が必要です。営業の送金記録だけでは製造を開始できません','请先核实工厂实际到账，只有 BAO 汇款记录不能登记开工。']
   :message.includes('differs from PO')?['確定額が発注書と異なります。採用見積・発注の改訂へ戻ってください','总额与订单不符，请联系 BAO 修改报价和订单。']
   :Object.hasOwn(reasons,message)?reasons[message]:['保存を確認できません。同じ内容で再試行し、条件版・銀行照合・権限を確認してください','无法确认是否已保存。请核对条款、银行信息和权限，使用相同内容重试。']
  return {canCorrect:await canCorrectRejectedWorkflowRequest('factory_workflow',requestId,orderId,error?.code),error:reason,errorZh}
 }
 revalidatePath('/factory');revalidatePath(`/factory/orders/${orderId}`);revalidatePath('/deals');return {result:data as Record<string,unknown>}
}

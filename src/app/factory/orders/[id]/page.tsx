import {FulfillmentPortal} from '@/components/fulfillment/panel'
import {ProofPanel} from '@/components/process/artwork-panel'
import {redirect} from 'next/navigation'
import {createClient} from '@/lib/supabase/server'
import {getFactoryWorkflow} from '@/lib/actions/factory-workflow'
import {FactoryWorkflowPanel} from '@/components/deals/factory-workflow-panel'
import {FactoryText, RetryFactoryRead} from '@/components/external/factory-language'
import {getFactoryQc} from '@/lib/actions/factory-qc'
import {FactoryQcPanel} from '@/components/deals/factory-qc-panel'
export default async function FactoryOrderPage({params}:{params:Promise<{id:string}>}){
 const {id}=await params,db=await createClient(),{data:{user}}=await db.auth.getUser();if(!user)redirect('/factory/login')
 const context=await getFactoryWorkflow(id)
 const qc=context?.actor_role==='factory'&&context.production?await getFactoryQc(id):null
 if (context?.actor_role !== 'factory') {
   return <p role="alert"><FactoryText
     ja="この注文を確認できません。自社に紐付いた工場アカウントでログインし、営業へお問い合わせください。"
     zh="无法查看此订单。请使用本厂账号登录，或联系 BAO。"
   /> <RetryFactoryRead/></p>
 }
 const proof=context.order.snapshot.spec_revision ? <ProofPanel orderId={id} audience="factory"/> : null
 if (!context.production) return <>{proof}<FactoryWorkflowPanel key={id} context={context}/></>
 return (
   <>
     <p className="factory-order-name">{context.order.order_no} · {context.order.snapshot.item_name || <FactoryText ja="発注商品" zh="订单商品"/>}</p>
     {qc ? <FactoryQcPanel key={id} workflow={context} qc={qc}/> :
       <p role="alert"><FactoryText
         ja="QC履歴を確認できません。条件・支払履歴は下で確認できます。"
         zh="无法读取质检记录。您仍可在下方查看条款和收付款记录。"
       /> <RetryFactoryRead/></p>}
     {context.order.snapshot.spec_revision?<FulfillmentPortal audience="factory" orderId={id}/>:null}
     {proof}
     <details id="factory-finance" className="factory-history">
       <summary><FactoryText ja="工場条件・支払・製造開始の記録" zh="订单条款、收款与开工记录"/></summary>
       <FactoryWorkflowPanel key={id} context={context}/>
     </details>
   </>
 )
}

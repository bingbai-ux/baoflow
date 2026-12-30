import {factoryWork} from '@/lib/factory-workflow/read-work'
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
 if (context?.actor_role !== 'factory') {
   return <p role="alert"><FactoryText
     ja="この注文を確認できません。自社に紐付いた工場アカウントでログインし、営業へお問い合わせください。"
     zh="无法查看此订单。请使用本厂账号登录，或联系 BAO。"
   /> <RetryFactoryRead/></p>
 }
 const typed=!!context.order.snapshot.spec_revision && context.order.status==='ordered'
 const [work,qc]=await Promise.all([typed?factoryWork(db,[id]):undefined,context.production?getFactoryQc(id):null])
 const step=work?.get(id)?.step
 if(typed&&!step)return <p role="alert"><FactoryText ja="次の対応を確認できません。再読み込みしてください。" zh="无法读取订单进度，请重新加载。"/> <RetryFactoryRead/></p>
 const readOnly=step==='history'||context.order.status!=='ordered'
 const proof=context.order.snapshot.spec_revision ? <ProofPanel orderId={id} audience="factory" readOnly={readOnly}/> : null
 const proofHistory=proof?<details className="factory-history"><summary><FactoryText ja="校正データと回答履歴" zh="校样和答复记录"/></summary>{proof}</details>:null
 const workflow=<FactoryWorkflowPanel key={id} context={context} factoryStep={step}/>
 if(readOnly)return <><p><FactoryText ja="履歴のみ表示しています" zh="仅可查看历史记录"/></p>{proofHistory}{workflow}</>
 if(!context.production)return step==='proof'?<>{proof}{workflow}</>:<>{workflow}{proofHistory}</>
 return (
   <>
     <p className="factory-order-name">{context.order.order_no} · {context.order.snapshot.item_name || <FactoryText ja="発注商品" zh="订单商品"/>}</p>
     {qc ? <FactoryQcPanel key={id} workflow={context} qc={qc} factoryStep={step}/> :
       <p role="alert"><FactoryText
         ja="QC履歴を確認できません。条件・支払履歴は下で確認できます。"
         zh="无法读取质检记录。您仍可在下方查看条款和收付款记录。"
       /> <RetryFactoryRead/></p>}
     {context.order.snapshot.spec_revision?<FulfillmentPortal audience="factory" orderId={id}/>:null}
     {proofHistory}
     <details id="factory-finance" className="factory-history">
       <summary><FactoryText ja="工場条件・支払・製造開始の記録" zh="订单条款、收款与开工记录"/></summary>
       {workflow}
     </details>
   </>
 )
}

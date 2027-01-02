import {createHash} from 'node:crypto'
import {expect,type Page} from '@playwright/test'
import type {SupabaseClient} from '@supabase/supabase-js'
import {validQcBytes,type QcContext,type QcKind} from '../src/lib/factory-workflow/qc-types'
import {factoryTask} from '../src/lib/factory-workflow/work'
import {measureTask} from './hq-five-counts'
import {limitDesk} from './hq-five-login'

const origin='http://127.0.0.1:3200'
const uuid=/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/
const sequence=['overall_photo','packing_photo','video','packing_photo'] as const

// The caller supplies the same synthetic media as the direct shipment trial.
// The fourth upload is a new packing label, outside the approved submission.
export function fiveAssets(page:Page,role:(name:string)=>Promise<void>,orderId:string,
  factory:SupabaseClient,client:SupabaseClient){
  const path='/factory/orders/'+orderId
  const desk=page.locator('.factory-order-work')
  const panel=desk.getByRole('region',{name:'製造期限・QC・出荷条件',exact:true})
  const ready=()=>expect(panel).toHaveAttribute('aria-busy','false',{timeout:20000})
  const saved=new Map<string,string>()
  let actor='',finish:()=>Promise<void>

  async function read():Promise<QcContext>{
    const {data,error}=await factory.rpc('factory_qc_context',{p_order_id:orderId})
    if(error||!data)throw Error()
    return data
  }

  async function open(step:'submit'|'label'){
    await role('factory')
    await expect(page).toHaveURL(origin+'/factory')
    const {data:{user},error}=await factory.auth.getUser()
    if(error||!user?.email?.endsWith('@example.test')||!uuid.test(user.id)||actor&&actor!==user.id)throw Error()
    actor=user.id
    finish=measureTask(page,step==='submit'?'factory-upload-qc':'factory-upload-label')
    const task=factoryTask(step)
    const link=page.getByRole('link',{name:task.zh+' →',exact:true})
    await expect(link).toHaveAttribute('href',path)
    await link.click()
    await expect(page).toHaveURL(origin+path)
    await expect(desk).toHaveAttribute('lang',/^(ja|zh-CN)$/)
    if(await desk.getAttribute('lang')==='zh-CN')await desk.getByRole('button',{name:'日本語',exact:true}).click()
    await ready()
    await expect(panel.getByText(task.ja,{exact:true})).toBeVisible()
    await expect(panel).toContainText('QC承認累計 '+(step==='submit'?0:100)+' / 発注 100個')
  }

  return async function upload(kind:QcKind,bytes:Buffer){
    const index=saved.size,label=index===3
    const movie=kind==='video',ext=movie?'mp4':'png',mimeType=movie?'video/mp4':'image/png'
    let stage='合成資料と登録順'
    try{
      await limitDesk(page.context())
      if(new URL(page.url()).origin!==origin||!uuid.test(orderId)||kind!==sequence[index]||
        ![factory,client].every(db=>(db as unknown as {supabaseUrl:string}).supabaseUrl.replace(/\/$/,'')==='http://127.0.0.1:56081')||
        !validQcBytes(bytes,mimeType)||bytes.length>52428800)throw Error()
      const digest=createHash('sha256').update(bytes).digest('hex')
      if([...saved.values()].includes(digest))throw Error()
      stage='担当工場の発注と提出版'
      if(index===0||label)await open(label?'label':'submit')
      if(page.url()!==origin+path)throw Error()
      const before=await read()
      if(before.assets.length!==index||before.assets.some(a=>saved.get(a.id)!==a.sha256||a.order_id!==orderId))throw Error()
      if(label){
        const [submission]=before.submissions,[review]=before.reviews
        if(before.approved_quantity!==100||before.submissions.length!==1||submission.version!==1||
          submission.quantity!==100||new Set(submission.asset_ids).size!==3||!submission.asset_ids.every(id=>saved.has(id))||
          before.reviews.length!==1||review.submission_id!==submission.id||review.decision!=='approved')throw Error()
      }else if(before.submissions.length||before.reviews.length||before.approved_quantity!==0)throw Error()

      const file={name:(label?'label':kind)+'.'+ext,mimeType,buffer:bytes}
      if(label){
        stage='承認後のラベル写真'
        const prompt=panel.getByRole('link',{name:'写真の提出へ →',exact:true})
        await expect(prompt).toHaveAttribute('href','#factory-label')
        await prompt.click()
        const target=desk.locator('#factory-label')
        await expect(target.locator('summary')).toHaveText('上传贴标照片（已保存 1 张包装照片）')
        await target.getByLabel(/请另拍一张贴好标签的照片/).setInputFiles(file)
        await target.getByRole('button',{name:'保存贴标照片',exact:true}).click()
        await expect(target.locator('summary')).toHaveText('上传贴标照片（已保存 2 张包装照片）',{timeout:20000})
      }else{
        stage='完工写真と動画の保存'
        const select=panel.getByRole('combobox',{name:'証跡の種類',exact:true})
        if(index>0)await select.selectOption(kind)
        await expect(select).toHaveValue(kind)
        await panel.getByLabel(/^証跡ファイル/).setInputFiles(file)
        await panel.getByRole('button',{name:'この証跡を保存する',exact:true}).click()
        await expect(panel.getByRole('article')).toHaveCount(index+1,{timeout:20000})
        await ready()
      }
      stage='工場本人・発注・原本・顧客の閲覧制限'
      const after=await read()
      const added=after.assets.filter(a=>!saved.has(a.id))
      if(after.assets.length!==index+1||added.length!==1)throw Error()
      const [row]=added,objectPath=orderId+'/'+row.id+'.'+ext
      if(!uuid.test(row.id)||!('created_by' in row)||row.created_by!==actor||row.order_id!==orderId||
        row.kind!==kind||row.object_path!==objectPath||row.sha256!==digest||row.mime!==mimeType||
        row.byte_size!==bytes.length)throw Error()
      const viewed=await page.context().request.get('/api/factory-qc-assets/'+row.id)
      if(viewed.status()!==200||!(await viewed.body()).equals(bytes))throw Error()
      const denied=await client.storage.from('factory-qc').download(objectPath)
      if(!denied.error||denied.data)throw Error()
      saved.set(row.id,digest)
      if(movie||label)await finish()
      return row.id
    }catch{throw Error('合成検品資料を確認できません。'+stage+'（'+(index+1)+'点目）')}
  }
}

import { test } from 'node:test'
import assert from 'node:assert/strict'
import type { Page } from '@playwright/test'
import { previewHtml, withPreview } from './preview'

async function image(page:Page,format:'png'|'jpeg',blank=false) {
  const mimeType='image/'+format
  const base64=await page.evaluate(({mimeType,blank})=>{
    const canvas=document.createElement('canvas')
    canvas.width=256;canvas.height=160
    const ctx=canvas.getContext('2d')!
    ctx.fillStyle='white';ctx.fillRect(0,0,256,160)
    if (!blank) {
      ctx.fillStyle='#183e30'
      ctx.fillRect(40,32,80,80)
      ctx.beginPath();ctx.arc(158,100,45,0,Math.PI*2);ctx.fill()
    }
    return canvas.toDataURL(mimeType).split(',')[1]
  },{mimeType,blank})
  return {name:'local.'+format,mimeType,buffer:Buffer.from(base64,'base64')}
}

for (const width of [320,360,1280]) test(`product ${width}px — rotating, choosing, recovery and quotation${width<600?' (stacked)':''}`,
  ()=>withPreview('product',width,async(page,snap)=>{
    const button=(name:string|RegExp)=>page.getByRole('button',{name})
    const cup=page.getByRole('slider',{name:'紙カップの3D回転'})
    const file=page.getByLabel('デザイン画像',{exact:true})
    const rights=page.getByRole('checkbox',{name:/権利/})
    const readCanvas=async()=>(await cup.evaluate(frame)).hash
    await cup.waitFor()
    await page.getByText('合成見本・製造不可').waitFor()
    const front=await readCanvas()
    assert.notEqual(front,0)
    const action=button('画像なしで見積へ')
    const css=await action.evaluate(el=>{
      const style=getComputedStyle(el)
      return {color:style.color,fill:style.backgroundColor,bottom:el.getBoundingClientRect().bottom,viewport:innerHeight}
    })
    assert.notEqual(css.fill,'rgba(0, 0, 0, 0)')
    assert.notEqual(css.color,css.fill)
    assert.ok(css.bottom<=css.viewport,'primary action must fit on entry')
    await snap('initial')
    await cup.press('ArrowRight')
    assert.equal(await cup.getAttribute('aria-valuenow'),'15')
    assert.notEqual(await readCanvas(),front)
    await cup.press('ArrowUp')
    assert.match(await cup.getAttribute('aria-valuetext')??'',/32 度/)
    await cup.press('Home')
    assert.equal(await readCanvas(),front)
    const rect=await cup.boundingBox()
    assert.ok(rect)
    const x=rect.x+rect.width/2,y=rect.y+rect.height/2
    await page.mouse.move(x,y)
    await page.mouse.down()
    await page.mouse.move(x+66,y-6,{steps:3})
    await page.mouse.up()
    assert.notEqual(await cup.getAttribute('aria-valuenow'),'0')
    await button('上から').click()
    const top=await readCanvas()
    if(width===1280) await snap('top')
    await button('底面').click()
    assert.notEqual(await readCanvas(),top)
    if(width===1280) await snap('base')
    await button('寸法').click()
    await page.getByText('55 mm',{exact:true}).waitFor()
    const edge=await page.getByText('55 mm',{exact:true}).boundingBox()
    const note=await page.locator('.cup-note').boundingBox()
    assert.ok(edge&&note&&edge.y+edge.height+2<=note.y,'寸法と回転の案内が重なっています')
    await snap('scale')
    await button('正面').click()
    assert.equal(await readCanvas(),front)

    const detail=button(/素材・梱包の詳細/)
    await detail.focus()
    await page.keyboard.press('Enter')
    const dialog=page.getByRole('dialog')
    await dialog.waitFor()
    const facts=await dialog.innerText()
    for(const value of ['100 個','230 × 230 × 330 mm','1,380 g','0.017457 m³','片面PE','0.35 mm','320 g/m²','仮寸法']) {
      assert.ok(facts.includes(value),value)
    }
    await snap('packing')
    const list=dialog.locator('summary').filter({hasText:'製造前の確認'})
    assert.match(await list.innerText(),/未確認 7 \/ 7/)
    await list.press('Enter')
    const checks=dialog.getByLabel('製造前の確認項目')
    await checks.waitFor()
    assert.deepEqual(await checks.locator('dt').allTextContents(),
      ['図面','素材','梱包','食品適合','画像の権利','顧客の校正','工場の校正'])
    assert.deepEqual(await checks.locator('dd').allTextContents(),Array(7).fill('未確認'))
    await checks.scrollIntoViewIfNeeded()
    assert.ok(await dialog.evaluate(el=>el.scrollWidth<=el.clientWidth+1))
    await snap('checks')
    await page.keyboard.press('Escape')
    await dialog.waitFor({state:'hidden'})
    assert.ok(await detail.evaluate(el=>el===document.activeElement))
    await page.getByRole('radio',{name:'藍色'}).press('ArrowRight')
    assert.ok(await page.getByRole('radio',{name:'深緑'}).isChecked())
    assert.notEqual(await readCanvas(),front)
    const png=await image(page,'png'), jpg=await image(page,'jpeg')
    const choosing=page.waitForEvent('filechooser')
    await button('画像を選ぶ').press('Enter')
    await (await choosing).setFiles(png)
    await rights.waitFor()
    await page.getByText('白は印刷しません。見積は深緑の単色です。',{exact:true}).waitFor()
    const quote=button('このデザインで見積へ')
    assert.ok(await quote.isDisabled())
    await rights.press('Space')
    assert.ok(await quote.isEnabled())
    await file.setInputFiles(png)
    await button(/第2版/).waitFor()
    assert.ok(!await rights.isChecked()&&await quote.isDisabled())
    await rights.check()
    await page.getByRole('radio',{name:'赤紫'}).click()
    await button(/第3版/).waitFor()
    await page.getByText('白は印刷しません。見積は赤紫の単色です。',{exact:true}).waitFor()
    assert.ok(!await rights.isChecked()&&await quote.isDisabled())
    await rights.check()
    await file.setInputFiles({...jpg,name:'wrong.png'})
    await page.getByRole('alert').waitFor()
    assert.ok(await button(/見積へ/).isDisabled()&&!await rights.count())
    await button('直前の画像に戻す').click()
    await button(/第4版/).waitFor()
    assert.ok(!await rights.isChecked()&&await quote.isDisabled())
    await file.setInputFiles(await image(page,'png',true))
    await page.getByText(/印刷する部分が見えません/).waitFor()
    await file.setInputFiles(jpg)
    await button(/第5版/).waitFor()
    assert.ok(!await rights.isChecked())
    await rights.check()
    await page.evaluate(()=>window.scrollTo(0,0))
    await snap('upload',true)
    await quote.press('Enter')
    await page.getByRole('heading',{name:'見積の準備ができました'}).waitFor()
    await page.getByText('赤紫・画像 第5版・権利審査前').waitFor()
    await button('デザインに戻る').click()
    assert.ok(await rights.isChecked())
    await button('選択を取り消す').click()
    // A decode which resolves after cancellation must never reinstate
    // the previous image, even when it succeeded.
    await page.evaluate(()=>{
      const decode=window.createImageBitmap.bind(window)
      window.createImageBitmap=(async(source:ImageBitmapSource)=>{
        window.createImageBitmap=decode
        const bitmap=await decode(source)
        document.body.dataset.decoded='yes'
        await new Promise<void>(resume=>window.addEventListener('finish-proof',()=>resume(),{once:true}))
        document.body.dataset.released='yes'
        return bitmap
      }) as typeof window.createImageBitmap
    })
    await file.setInputFiles(png)
    await button('読み込み中…').waitFor()
    await page.locator('body[data-decoded=yes]').waitFor()
    assert.ok(await button(/見積へ/).isDisabled())
    await button('選択を取り消す').click()
    await page.evaluate(()=>window.dispatchEvent(new Event('finish-proof')))
    await page.locator('body[data-released=yes]').waitFor()
    await button('画像なしで見積へ').press('Enter')
    await page.getByText('赤紫・画像なし・単色印刷').waitFor()
    assert.ok(!await page.getByText(/画像 第5版/).count())
  }))

for(const width of [320,1280]) test(`product ${width}px — view-only material comparison and revised placement`,
  ()=>withPreview('product',width,async(page,snap)=>{
    const finish=page.getByRole('combobox',{name:'質感の比較'})
    const canvas=page.getByRole('slider',{name:'紙カップの3D回転'})
    const colour=async()=>(await canvas.evaluate(frame)).hash
    const start=await colour()
    const studies=new Set([start])
    for(const option of ['gold','silver','gloss']) {
      await finish.selectOption(option)
      studies.add(await colour())
      await page.getByText(/は表示のみ。見積は単色/).waitFor()
      if (option==='gold') await snap('foil',true)
    }
    assert.equal(studies.size,4)
    await finish.selectOption('matte')
    assert.equal(await colour(),start)
    await canvas.press('ArrowRight')
    await finish.selectOption('gold')
    await page.getByRole('radio',{name:'深緑'}).check()
    assert.equal(await finish.inputValue(),'gold')
    assert.equal(await canvas.getAttribute('aria-valuenow'),'15')
    await page.getByRole('radio',{name:'藍色'}).check()
    const file=page.getByLabel('デザイン画像',{exact:true})
    await file.setInputFiles(await image(page,'png'))
    const rights=page.getByRole('checkbox',{name:/権利/})
    const action=page.getByRole('button',{name:'このデザインで見積へ'})
    await rights.check()
    assert.equal(await finish.inputValue(),'gold')
    assert.equal(await canvas.getAttribute('aria-valuenow'),'15')
    for(const [option,label] of [['gold','金箔'],['silver','銀箔'],['gloss','透明UV']]) {
      await finish.selectOption(option)
      assert.equal(await page.locator('.cup-note').innerText(),label+'は表示のみ。見積は単色です。')
      const hint=page.getByText('白は印刷しません。見積は藍色の単色です。',{exact:true})
      assert.ok(await hint.evaluate(e=>e.clientHeight<=2*parseFloat(getComputedStyle(e).fontSize)))
      assert.ok(await rights.isChecked()&&await action.isEnabled())
      if(option==='gold')await snap('foil-quote',true)
    }
    await finish.selectOption('matte')
    await canvas.press('Home')
    await page.locator('summary').press('Enter')
    const size=page.getByRole('slider',{name:'大きさ'}),down=page.getByRole('slider',{name:'上下'})
    const initial=await colour()
    await size.press('ArrowLeft')
    await page.getByRole('button',{name:/第2版/}).waitFor()
    assert.ok(await action.isDisabled()&&!(await rights.isChecked()))
    assert.notEqual(await colour(),initial)
    await rights.check()
    await down.press('End')
    assert.ok(await action.isDisabled()&&!(await rights.isChecked()))
    await page.getByText('下12 mm').waitFor()
    await page.getByText(/ppi/).waitFor()
    await snap('placement',true)
    await page.getByRole('button',{name:'初期位置に戻す'}).click()
    assert.equal(await colour(),initial)
    await rights.check()
    await action.click()
    await page.getByText('藍色・画像 第4版・権利審査前').waitFor()
  }))

for(const [width,failure] of [[320,'null'],[1280,'throw']] as const)
  test(`product ${width}px — 2D reference after context ${failure} keeps the same quotation`,()=>
    withPreview('product',width,async(page,snap)=>{
      const button=(name:string|RegExp)=>page.getByRole('button',{name})
      const ink=page.getByRole('radio',{name:'深緑'})
      await ink.check()
      const rights=page.getByRole('checkbox',{name:/権利/})
      if(failure==='throw'){
        await page.getByLabel('デザイン画像',{exact:true}).setInputFiles(await image(page,'png'))
        await rights.check()
      }
      await page.evaluate(mode=>{
        HTMLCanvasElement.prototype.getContext=()=>{
          if(mode==='throw')throw Error('Canvas unavailable')
          return null
        }
      },failure)
      await button('右に回す').click()
      await page.getByRole('img',{name:'紙カップの2D参考図。口径 90 mm、底径 55 mm、高さ 110 mm'}).waitFor()
      await page.getByText('3Dを表示できません。2D参考図です。').waitFor()
      await page.getByText(/画像処理を利用できません/).waitFor()
      assert.ok(await ink.isChecked())
      assert.ok(await button(/画像を選/).isDisabled())
      assert.equal(await page.getByRole('slider',{name:'紙カップの3D回転'}).count(),0)
      await snap('reference',true)
      if(failure==='throw'){
        assert.ok(await rights.isChecked())
        await rights.uncheck()
        assert.ok(await button('このデザインで見積へ').isDisabled())
        await rights.check()
      }
      await button(/見積へ/).click()
      await page.getByText(failure==='throw'?'深緑・画像 第1版・権利審査前':'深緑・画像なし・単色印刷').waitFor()
      await button('デザインに戻る').click()
      assert.ok(await ink.isChecked())
      if(failure==='throw')assert.ok(await rights.isChecked())
    }))

test('product 360px — 2D reference keeps local uploads when only the view fails and holds a failed replacement',
  ()=>withPreview('product',360,async(page,snap)=>{
    const button=(name:string|RegExp)=>page.getByRole('button',{name})
    const png=await image(page,'png')
    const input=page.getByLabel('デザイン画像',{exact:true})
    const rights=page.getByRole('checkbox',{name:/権利/})
    await page.getByRole('slider',{name:'紙カップの3D回転'}).dispatchEvent('contextlost')
    await page.getByRole('img',{name:/紙カップの2D参考図/}).waitFor()
    assert.ok(await button('画像を選ぶ').isEnabled())
    await input.setInputFiles(png)
    await rights.check()
    await page.getByText(/参考図に印刷内容は表示されません/).waitFor()
    await page.evaluate(()=>{HTMLCanvasElement.prototype.getContext=()=>null})
    await input.setInputFiles(png)
    await page.getByRole('alert').waitFor()
    assert.ok(await button(/見積へ/).isDisabled())
    assert.ok(await button('画像を選ぶ').isDisabled())
    await button('直前の画像に戻す').click()
    await button(/第2版/).waitFor()
    assert.ok(!await rights.isChecked()&&await button(/見積へ/).isDisabled())
    await rights.check()
    await snap('reference',true)
    await button('このデザインで見積へ').click()
    await page.getByText('藍色・画像 第2版・権利審査前').waitFor()
  }))

function frame(c:HTMLCanvasElement) {
  const ctx=c.getContext('2d')!
  const data=ctx.getImageData(0,0,c.width,c.height).data
  let hash=0,opaque=0
  // Reading straight RGB from a translucent floor can round 42.5 to 42
  // or 43 on different canvas backends. Compare all composited channels,
  // including alpha, exactly. Keep the original coverage sampling interval.
  for(let i=0;i<data.length;i+=4){
    const a=data[i+3]
    const r=Math.round(data[i]*a/255)
    const g=Math.round(data[i+1]*a/255)
    const b=Math.round(data[i+2]*a/255)
    const rgba=(r<<24)|(g<<16)|(b<<8)|a
    hash=(Math.imul(hash,31)+rgba)>>>0
    if(i%92===0&&a===255)opaque++
  }
  return {hash,opaque}
}

for(const width of [320,1280])test(`product ${width}px — enlarge the same wrap, pause a turn and return to the quote`,
  ()=>withPreview('product',width,async(page,snap)=>{
    const button=(name:string)=>page.getByRole('button',{name,exact:true})
    const cup=page.getByRole('slider',{name:'紙カップの3D回転'})
    const yaw=()=>cup.getAttribute('aria-valuenow')
    const pixels=()=>cup.evaluate(frame)
    await cup.waitFor()
    assert.equal(await page.locator('.cup-studio').getAttribute('data-studio'),'paper')
    const start=await pixels()
    assert.ok(start.opaque>10000)
    await button('大きく見る').click()
    const dialog=page.getByRole('dialog',{name:'立体見本'})
    await dialog.waitFor()
    const full=await pixels()
    assert.ok(full.opaque>start.opaque)
    await button('質感を見る').click()
    assert.ok((await pixels()).opaque>full.opaque*1.4)
    await snap('paper',true)
    await button('全体を見る').click()
    assert.deepEqual(await pixels(),full)
    await button('一周回す').click()
    await page.waitForFunction(()=>Number(document.querySelector('canvas')?.getAttribute('aria-valuenow'))>6)
    await button('回転を止める').click()
    const stopped=await yaw()
    assert.notEqual(stopped,'0')
    assert.notDeepEqual(await pixels(),full)
    await snap('turn',true)
    await page.keyboard.press('Escape')
    await dialog.waitFor({state:'hidden'})
    assert.equal(await yaw(),stopped)
    assert.ok(await button('大きく見る').evaluate(e=>e===document.activeElement))
    await cup.press('Home')
    assert.deepEqual(await pixels(),start)
    await button('一周回す').click()
    await button('回転を止める').waitFor()
    await button('一周回す').waitFor({timeout:15000})
    assert.equal(await yaw(),'0')
    assert.deepEqual(await pixels(),start)
    assert.equal(await button('画像なしで見積へ').isEnabled(),true)
  }))

test('product 390px — leaving the editor or hiding the tab ends a turn until explicitly restarted',
  ()=>withPreview('product',390,async(page,snap)=>{
    const button=(name:string)=>page.getByRole('button',{name,exact:true})
    const cup=page.getByRole('slider',{name:'紙カップの3D回転'})
    await page.getByLabel('デザイン画像',{exact:true}).setInputFiles(await image(page,'png'))
    const rights=page.getByRole('checkbox',{name:/権利/})
    await rights.check()
    const stillWidth=await cup.evaluate((c:HTMLCanvasElement)=>c.width)
    async function play(){
      const initial=await cup.getAttribute('aria-valuenow')
      await button('一周回す').click()
      await page.waitForFunction(start=>document.querySelector('canvas')?.getAttribute('aria-valuenow')!==start,initial)
    }
    for(const kind of ['parent','tab'] as const) {
      await play()
      const result=await cup.evaluate(async(c:HTMLCanvasElement,kind)=>{
        const ctx=c.getContext('2d')!
        const parent=document.getElementById('root')!
        const draw=ctx.drawImage,copy=ctx.putImageData
        let paints=0
        ctx.drawImage=new Proxy(draw,{apply(fn,target,args){paints++;return Reflect.apply(fn,target,args)}})
        ctx.putImageData=new Proxy(copy,{apply(fn,target,args){paints++;return Reflect.apply(fn,target,args)}})
        const start=c.getAttribute('aria-valuetext')
        if(kind==='parent')parent.hidden=true
        else {
          // Simulate the tab notification while Chrome continues to issue frames.
          Object.defineProperty(document,'hidden',{configurable:true,value:true})
          document.dispatchEvent(new Event('visibilitychange'))
        }
        for(let i=0;i<7;i++)await new Promise(requestAnimationFrame)
        const hidden=c.getAttribute('aria-valuetext'),hiddenPaints=paints
        if(kind==='parent')parent.hidden=false
        else {
          Reflect.deleteProperty(document,'hidden')
          document.dispatchEvent(new Event('visibilitychange'))
        }
        for(let i=0;i<7;i++)await new Promise(requestAnimationFrame)
        ctx.drawImage=draw
        ctx.putImageData=copy
        return {start,hidden,hiddenPaints,end:c.getAttribute('aria-valuetext'),width:c.width}
      },kind)
      assert.equal(result.hiddenPaints,0,kind)
      assert.equal(result.hidden,result.start,kind)
      assert.equal(result.end,result.start,kind)
      assert.equal(result.width,stillWidth,kind)
      assert.ok((await cup.evaluate(frame)).opaque>10000)
      await button('一周回す').waitFor()
      assert.ok(await rights.isChecked())
    }
    await play()
    await button('回転を止める').click()
    await snap('returned',true)
    await button('このデザインで見積へ').click()
    await page.getByText('藍色・画像 第1版・権利審査前').waitFor()
  }))

test('product 390px — lost WebGL 2 falls back during rotation and recovers on enlargement without revising the quote',
  ()=>withPreview('product',390,async page=>{
    const button=(name:string)=>page.getByRole('button',{name,exact:true})
    const cup=page.getByRole('slider',{name:'紙カップの3D回転'})
    const studio=page.locator('.cup-studio')
    const dialog=page.getByRole('dialog',{name:'立体見本'})
    const status=page.getByText(/簡易3Dで表示中/)
    const rights=page.getByRole('checkbox',{name:/権利/})
    const quote=button('このデザインで見積へ')
    await page.getByLabel('デザイン画像',{exact:true}).setInputFiles(await image(page,'png'))
    await rights.check()
    await cup.press('ArrowRight')
    assert.equal(await studio.getAttribute('data-studio'),'paper')
    const printed=await cup.evaluate(frame)
    assert.ok(printed.opaque>10000)

    // Lose the existing context only. Count any attempt to allocate a replacement.
    await page.evaluate(()=>{
      const gl=WebGL2RenderingContext.prototype
      const check=gl.isContextLost
      let lost:WebGL2RenderingContext|undefined
      gl.isContextLost=function(){
        lost??=this
        return this===lost||check.call(this)
      }
      const target=HTMLCanvasElement.prototype
      let attempts=0
      document.body.dataset.restarts='0'
      target.getContext=new Proxy(target.getContext,{
        apply(original,canvas,args){
          if(args[0]==='webgl2')document.body.dataset.restarts=String(++attempts)
          return Reflect.apply(original,canvas,args)
        },
      })
    })
    const attempts=()=>page.evaluate(()=>document.body.dataset.restarts)
    await cup.press('ArrowRight')
    await status.waitFor()
    assert.equal(await studio.getAttribute('data-studio'),'basic')
    assert.equal(await cup.getAttribute('aria-valuenow'),'30')
    const basic=await cup.evaluate(frame)
    assert.ok(basic.opaque>0)
    await cup.press('ArrowLeft')
    assert.notDeepEqual(await cup.evaluate(frame),basic)
    await studio.getByText('選択中の画像').waitFor()
    assert.ok(await rights.isChecked()&&await quote.isEnabled())
    assert.equal(await attempts(),'0')

    await button('大きく見る').click()
    await dialog.getByRole('button',{name:'質感を見る'}).waitFor()
    assert.equal(await studio.getAttribute('data-studio'),'paper')
    assert.equal(await status.count(),0)
    assert.equal(await cup.getAttribute('aria-valuenow'),'15')
    assert.equal(await attempts(),'1')
    await page.keyboard.press('Escape')
    await dialog.waitFor({state:'hidden'})
    assert.deepEqual(await cup.evaluate(frame),printed)
    await button('大きく見る').click()
    await dialog.waitFor()
    await page.keyboard.press('Escape')
    await dialog.waitFor({state:'hidden'})
    assert.equal(await attempts(),'1')
    assert.ok(await rights.isChecked()&&await quote.isEnabled())
    await quote.click()
    await page.getByText('藍色・画像 第1版・権利審査前').waitFor()
  }))

test('product 390px — unsupported studio announces the basic mesh and keeps local image choice',
  ()=>withPreview('product',390,async(page,snap)=>{
    await page.evaluate(()=>{
      const target=HTMLCanvasElement.prototype
      target.getContext=new Proxy(target.getContext,{
        apply(original,canvas,args){
          return args[0]==='webgl2'?null:Reflect.apply(original,canvas,args)
        },
      })
    })
    await page.setContent(await previewHtml('product'))
    await page.getByText(/簡易3Dで表示中/).waitFor()
    const view=page.getByRole('slider',{name:'紙カップの3D回転'})
    const picture=()=>view.evaluate((c:HTMLCanvasElement)=>c.toDataURL())
    const initial=await picture()
    await view.press('ArrowLeft')
    assert.notEqual(await picture(),initial)
    assert.ok(await page.getByRole('button',{name:'画像を選ぶ'}).isEnabled())
    await snap('basic',true)
    await page.getByLabel('デザイン画像',{exact:true}).setInputFiles(await image(page,'png'))
    const rights=page.getByRole('checkbox',{name:/権利/})
    await rights.check()
    const print=await picture()
    assert.notEqual(print,initial)
    await page.getByRole('button',{name:'一周回す'}).click()
    await page.waitForFunction(()=>Number(document.querySelector('canvas')?.getAttribute('aria-valuenow'))<80)
    await page.getByRole('button',{name:'回転を止める'}).click()
    assert.equal(await rights.isChecked(),true)
    assert.ok(await page.getByRole('button',{name:'このデザインで見積へ'}).isEnabled())
    await view.press('Home')
    await view.press('ArrowLeft')
    assert.equal(await picture(),print)
  }))

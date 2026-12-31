// This checks the distributed local file, not a second rendering of the source.
// No physical tolerance or colour accuracy is inferred from the sample.
import assert from 'node:assert/strict'
import {test} from 'node:test'
import {offlineReview} from './hq-offline.mjs'

const pattern=['111010','100010','110000','100011']
async function mark(page) {
  const bytes=await page.evaluate(rows=>{
    const c=document.createElement('canvas')
    c.width=360
    c.height=240
    const ctx=c.getContext('2d')
    rows.forEach((row,y)=>[...row].forEach((value,x)=>{
      if(value==='1')ctx.fillRect(60*x,60*y,60,60)
    }))
    return c.toDataURL().split(',')[1]
  },pattern)
  return {name:'alignment.png',mimeType:'image/png',buffer:Buffer.from(bytes,'base64')}
}

// Independent forward projection from 24 positions on the unrolled D1
// drawing, through the frustum and camera. Detect flipped, cropped and
// transposed masks, missing holes, or a stale sample wrap under an upload.
function positions() {
  const rise=110-1.65, top=45-2*1.65+.35, foot=27.5
  const slant=Math.hypot(rise,top-foot),slope=(top-foot)/slant
  const scale=Math.hypot(110,90)*1.025
  const cell=foot*1.7/6
  return pattern.map((row,j)=>[...row].map((_,i)=>{
    const across=(i-2.5)*cell
    const out=top/slope-slant/2-(j-1.5)*cell
    const radial=Math.hypot(across,out)*slope, yaw=Math.atan2(across,out)/slope
    const x=radial*Math.sin(yaw), y=rise*(radial-foot)/(top-foot)-55
    const depth=1-radial*Math.cos(yaw)/(scale*6.1)
    return [.5+x/scale/depth,.5+(.002-y/scale)/depth]
  }))
}
function stats(canvas) {
  const n=canvas.width,p=canvas.getContext('2d').getImageData(0,0,n,n).data
  let total=0,count=0,hash=19
  for(let y=0;y<n;y+=6)for(let x=0;x<n;x+=6){
    const i=(y*n+x)*4
    if(p[i+3]!==255)continue
    const luma=(p[i]*.21+p[i+1]*.72+p[i+2]*.07)
    total+=luma
    hash=(hash*31+p[i]+257*p[i+1])>>>0
    count++
  }
  return {count,mean:total/count,hash}
}
function readMark(canvas,points){
  const n=canvas.width,p=canvas.getContext('2d').getImageData(0,0,n,n).data
  return points.map(row=>row.map(([x,y])=>{
    const i=(Math.round(y*n)*n+Math.round(x*n))*4
    return p[i+3]===255&&p[i+2]-Math.max(p[i],p[i+1])>19?'1':'0'
  }).join(''))
}

test('original D1 mock | front, angled view, bottom, light and shade, unprinted comparison and local mark',async t=>{
  const open=await offlineReview(t)
  for(const width of [320,1280]){
    const {page,phone,url,close}=await open(width)
    try{
      await page.goto(url)
      const button=name=>page.getByRole('button',{name,exact:true})
      const click=name=>phone?button(name).tap():button(name).click()
      const field=name=>page.getByRole('combobox',{name,exact:true})
      const light=field('照明'), finish=field('質感の比較')
      const canvas=page.getByRole('slider',{name:'紙カップの3D回転'})
      const summary=()=>canvas.evaluate(stats)
      const figure=page.locator('.work-dialog .cup-studio')
      const fit=()=>figure.evaluate(el=>{
        const box=el.getBoundingClientRect()
        const header=el.querySelector('figcaption')
        const boxes=[...header.children].map(x=>x.getBoundingClientRect())
        return box.left>=0 && box.right<=innerWidth+1 && header.scrollWidth<=header.clientWidth+1 &&
          boxes.every((b,i)=>!i||boxes[i-1].right<=b.left+1)
      })
      const first=await summary()
      await click('大きく見る')
      assert.ok(await fit())
      const defaults=await summary()
      const readings=[]
      for(const material of ['matte','gold','silver','gloss']){
        await finish.selectOption(material)
        await click('正面')
        const day=await summary()
        await light.selectOption('evening')
        const night=await summary()
        assert.equal(day.count,night.count)
        assert.ok(night.mean<day.mean*.97,'lighting should affect the canvas: '+material)
        assert.notEqual(day.hash,night.hash)
        assert.ok(await fit())
        await click('右に回す')
        await click('右に回す')
        const oblique=await summary()
        assert.equal(await canvas.getAttribute('aria-valuenow'),'60')
        assert.notEqual(oblique.hash,night.hash)
        await light.selectOption('day')
        const side=await summary()
        assert.equal(await canvas.getAttribute('aria-valuenow'),'60')
        assert.equal(await finish.inputValue(),material)
        assert.equal(side.count,oblique.count)
        assert.notEqual(side.hash,oblique.hash)
        await click('底面')
        const base=await summary()
        await light.selectOption('evening')
        const darkBase=await summary()
        assert.equal(darkBase.count,base.count)
        assert.equal(await finish.inputValue(),material)
        assert.notEqual(base.hash,darkBase.hash)
        assert.ok(darkBase.mean<base.mean)
        await click('寸法')
        assert.equal(await light.isDisabled(),true)
        await page.getByText('90 mm',{exact:true}).first().waitFor()
        await click('正面')
        assert.deepEqual(await summary(),night)
        await light.selectOption('day')
        assert.deepEqual(await summary(),day)
        readings.push([material,day,night])
      }
      assert.equal(new Set(readings.map(r=>r[1].hash)).size,4)
      assert.equal(new Set(readings.map(r=>r[2].hash)).size,4)
      await finish.selectOption('matte')
      assert.deepEqual(await summary(),defaults)
      await click('立体見本を閉じる')
      assert.deepEqual(await summary(),first)
      await page.getByLabel('デザイン画像',{exact:true}).setInputFiles(await mark(page))
      const rights=page.getByRole('checkbox',{name:/権利/})
      await rights.check()
      await click('大きく見る')
      // Inspect at zero tilt, without the ruler or a dimension overlay.
      await click('寸法')
      await canvas.press('ArrowRight')
      await canvas.press('ArrowLeft')
      assert.equal(await canvas.getAttribute('aria-valuetext'),'横 0 度、傾き 0 度')
      for(const room of ['day','evening']){
        await light.selectOption(room)
        assert.deepEqual(await canvas.evaluate(readMark,positions()),pattern)
      }
      await finish.selectOption('gold')
      await click('立体見本を閉じる')
      assert.equal(await rights.isChecked(),true)
      assert.equal(await finish.inputValue(),'gold')
      const view=await canvas.elementHandle()
      assert.ok(view)
      await click('一周回す')
      await button('回転を止める').waitFor()
      await click('このデザインで見積へ')
      await page.getByText('藍色 · 画像 第1版・審査前',{exact:true}).waitFor()
      // The real quote view hides the editor without throwing away the upload.
      const frozen=await view.evaluate(async node=>{
        const pose=()=>node.getAttribute('aria-valuetext')
        const start=pose()
        for(let i=0;i<8;i++)await new Promise(requestAnimationFrame)
        return {hidden:node.isConnected&&!!node.closest('[hidden]'),start,end:pose()}
      })
      assert.ok(frozen.hidden&&frozen.start)
      assert.equal(frozen.start,frozen.end,'the hidden cup kept turning during the quote')
      const blank=page.getByRole('img',{name:'紙カップ 350mlの無地の形状見本'})
      await blank.waitFor()
      const source=await blank.getAttribute('src')
      assert.ok(source?.startsWith('data:image/png;base64,'))
      assert.equal(await blank.evaluate(async el=>{await el.decode();return el.naturalWidth}),664)
      assert.equal(await button('カートに入れる').count(),0)
      await click('デザインに戻る')
      await button('一周回す').waitFor()
      assert.equal(await canvas.getAttribute('aria-valuetext'),frozen.start)
      assert.equal(await finish.inputValue(),'gold')
      assert.equal(await rights.isChecked(),true)
      assert.equal(await page.locator('.cup-file').getByText('白は印刷しません。見積は藍色の単色です。',{exact:true}).count(),1)
      await click('別の審査済み見本で数量を選ぶ')
      await blank.waitFor()
      assert.ok((await blank.getAttribute('src'))===source)
      await field('商品・デザイン').selectOption('3')
      await page.getByRole('heading',{name:'紙カップ 240ml'}).waitFor()
      assert.equal(await blank.count(),0)
      await page.getByText(/形状イメージ.*2D/).waitFor()
      assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1),true)
      t.diagnostic(JSON.stringify({width,views:['front','60deg','bottom'],lights:['day','evening'],reading:readings.map(([name,d,n])=>[name,Math.round(d.mean),Math.round(n.mean)]),mark:'24/24 per light'}))
    }finally{await close()}
  }
})

test('constrained Chrome CPU and lost drawing surface | keep the labelled dimensions and a quote only',async t=>{
  const open=await offlineReview(t)
  const {page,phone,url,close}=await open(390)
  try{
    const cdp=await page.context().newCDPSession(page)
    await cdp.send('Emulation.setCPUThrottlingRate',{rate:4})
    await page.addInitScript(()=>{
      const proto=HTMLCanvasElement.prototype
      proto.getContext=new Proxy(proto.getContext,{
        apply(fn,canvas,args){return args[0]==='webgl2'?null:Reflect.apply(fn,canvas,args)},
      })
    })
    await page.goto(url)
    assert.equal(phone,true)
    const click=name=>page.getByRole('button',{name,exact:typeof name==='string'}).tap()
    const canvas=page.getByRole('slider',{name:'紙カップの3D回転'})
    await page.getByText(/簡易3Dで表示中/).waitFor()
    await click('右に回す')
    assert.equal(await canvas.getAttribute('aria-valuenow'),'30')
    await page.getByRole('radio',{name:'深緑'}).check()
    await canvas.dispatchEvent('contextlost')
    await page.getByText('3Dを表示できません。2D参考図です。',{exact:true}).waitFor()
    const drawing=page.getByRole('img',{name:'紙カップの2D参考図。口径 90 mm、底径 55 mm、高さ 110 mm'})
    await drawing.waitFor()
    for(const mm of ['90 mm','55 mm','110 mm'])assert.ok((await drawing.textContent()).includes(mm))
    assert.equal(await canvas.count(),0)
    assert.equal(await page.getByRole('radio',{name:'深緑'}).isChecked(),true)
    await click('画像なしで見積へ')
    await page.getByText('深緑 · 画像なし',{exact:true}).waitFor()
    await page.getByText(/形状イメージ.*2D/).waitFor()
    await click(/^100個/)
    await click('見積条件を確認')
    await page.getByRole('heading',{name:'見積依頼の下書き'}).waitFor()
    assert.equal(await page.getByRole('button',{name:'確認を完了'}).count(),0)
    assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1),true)
  }finally{await close()}
})

test('one pair | move both films together, isolate light from colour and preserve the cup',async t=>{
  const open=await offlineReview(t)
  for(const width of [320,390,1280]){
    const {page,phone,url,close}=await open(width)
    try{
      await page.emulateMedia({reducedMotion:'reduce'})
      await page.goto(url)
      const button=name=>page.getByRole('button',{name,exact:true})
      const click=name=>phone?button(name).tap():button(name).click()
      const cup=page.getByRole('slider',{name:'紙カップの3D回転'})
      const green=page.getByRole('radio',{name:'深緑'})
      await green.check()
      const saved=await cup.evaluate(stats)
      await click('画面一覧')
      await click('素材比較')
      const film=kind=>page.getByRole('slider',{name:kind+'のパウチを回す'})
      const a=film('アルミ蒸着'),b=film('マットフィルム')
      const light=page.getByRole('slider',{name:'光の向き'})
      const neutral=page.getByRole('checkbox',{name:'同系色で比較'})
      const samples=async()=>[await a.evaluate(stats),await b.evaluate(stats)]
      const angle=async()=>{
        const yaw=await a.getAttribute('aria-valuenow')
        assert.equal(await b.getAttribute('aria-valuenow'),yaw)
        assert.equal(await a.getAttribute('aria-valuetext'),await b.getAttribute('aria-valuetext'))
        return Number(yaw)
      }
      assert.equal(await angle(),341)
      const original=await samples()
      assert.ok(original[0].count>6000)
      assert.equal(original[0].count,original[1].count)
      assert.notEqual(original[0].hash,original[1].hash)
      assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1),true)
      await b.press('ArrowLeft')
      assert.equal(await angle(),326)
      const moved=await samples()
      for(const i of [0,1])assert.notEqual(moved[i].hash,original[i].hash)
      await light.press('Home')
      assert.equal(await light.inputValue(),'-80')
      assert.equal(await angle(),326)
      const left=await samples()
      for(const i of [0,1]){
        assert.equal(left[i].count,moved[i].count)
        assert.notEqual(left[i].hash,moved[i].hash)
      }
      await neutral.check()
      const same=await samples()
      assert.deepEqual(same[0],left[0])
      assert.notEqual(same[1].hash,left[1].hash)
      assert.notEqual(same[1].hash,same[0].hash)
      const box=await a.boundingBox()
      const x=box.x+box.width*.3,y=box.y+box.height*.43
      if(phone){
        const cdp=await page.context().newCDPSession(page)
        const finger=(type,xx)=>cdp.send('Input.dispatchTouchEvent',{
          type,touchPoints:xx?[{x:xx,y}]:[]})
        await finger('touchStart',x)
        await finger('touchMove',x+box.width*.3)
        await finger('touchEnd')
      }else{
        await page.mouse.move(x,y)
        await page.mouse.down()
        await page.mouse.move(x+box.width*.3,y)
        await page.mouse.up()
      }
      await page.waitForFunction(()=>document.querySelector('.material-pair canvas')?.width===1120)
      assert.ok(Math.abs(await angle()-65)<=2)
      await click('質感を拡大')
      assert.equal(await b.getAttribute('width'),'1376')
      assert.ok((await samples())[0].count>same[0].count)
      await click('全体を見る')
      await click('2つを一周回す')
      await page.waitForFunction(()=>Number(document.querySelector('.material-pair canvas')?.getAttribute('aria-valuenow'))>72)
      await click('回転を止める')
      await button('2つを一周回す').waitFor()
      await click('最初の状態に戻す')
      assert.equal(await angle(),341)
      assert.equal(await light.inputValue(),'0')
      assert.equal(await neutral.isChecked(),false)
      assert.deepEqual(await samples(),original)
      await click('紙カップに戻る')
      assert.equal(await green.isChecked(),true)
      assert.deepEqual(await cup.evaluate(stats),saved)
      assert.equal(await page.locator('.material-pair canvas').count(),0)
    }finally{await close()}
  }
})

test('idle 3D surface lost | report immediately, allow a fresh visit and keep quote settings',async t=>{
  const open=await offlineReview(t)
  const {page,url,close}=await open(390)
  try{
    await page.addInitScript(()=>{
      const p=HTMLCanvasElement.prototype
      const contexts=[]
      p.getContext=new Proxy(p.getContext,{apply(fn,canvas,args){
        const gl=Reflect.apply(fn,canvas,args)
        if(args[0]==='webgl2'&&gl&&!contexts.includes(gl))contexts.push(gl)
        return gl
      }})
      window.interruptDrawing=()=>{
        const gl=contexts.findLast(ctx=>!ctx.isContextLost())
        if(!gl)throw Error('No active drawing surface')
        gl.getExtension('WEBGL_lose_context').loseContext()
      }
    })
    await page.goto(url)
    const click=name=>page.getByRole('button',{name,exact:true}).tap()
    const green=page.getByRole('radio',{name:'深緑'})
    await green.check()
    for(const signal of ['webgl','canvas']){
      await click('画面一覧')
      await click('素材比較')
      const a=page.getByRole('slider',{name:'アルミ蒸着のパウチを回す'})
      await a.waitFor()
      if(signal==='webgl')await page.evaluate(()=>window.interruptDrawing())
      else await a.dispatchEvent('contextlost')
      await page.getByText(/この環境では2つの素材を立体表示できません/).waitFor()
      assert.equal(await a.count(),0)
      await click('紙カップに戻る')
      assert.equal(await green.isChecked(),true)
    }
    await page.evaluate(()=>window.interruptDrawing())
    await page.getByText(/簡易3Dで表示中/).waitFor()
    await click('画像なしで見積へ')
    await page.getByText('深緑 · 画像なし',{exact:true}).waitFor()
  }finally{await close()}
})

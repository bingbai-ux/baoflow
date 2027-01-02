import { defineConfig } from '@playwright/test'
import { resolve } from 'node:path'
import processScreens from '../playwright.process.config'
import ordinary from '../playwright.config'
import preparation from '../playwright.preparation.config'
import auth from '../playwright.auth.config'
import journey from '../playwright.journey.config'

const root=resolve(__dirname,'..')
const plans={process:processScreens,ordinary,preparation,auth,journey}
const plan=process.env.BAO_HQ_PLAN
if(process.cwd()!==root||process.env.BAO_TEST_STACK!=='isolated'||!plan||!Object.hasOwn(plans,plan)||
   !['--built','--dev'].includes(process.env.BAO_HQ_SERVER||''))throw Error('Use scripts/hq-process.mjs in a temporary review')
const base=plans[plan as keyof typeof plans]
if(!Array.isArray(base.webServer)||base.webServer.length!==2)throw Error('Expected one fixture and one local app')
const [mock,app]=base.webServer
const start=process.env.BAO_HQ_SERVER==='--built'?app.command.replace(/^npm run dev /,'npm run start '):app.command
const matches=process.env.BAO_HQ_INTAKE==='1'?/\/hq-intake\.spec\.ts$/:plan==='process'?
  [/\/e2e\/process-(?:stage\d+|workspace|guidance)\.spec\.ts$/,/\/hq-issuer\.spec\.ts$/]:
  plan==='ordinary'?
    /\/(?:case-workspace|client-finance-shell|pricing-revision|quote-comparison|reload-recovery|representative-journey|rfq-create|role-access|sample-shell|ui-clarity|wizard|workflow)\.spec\.ts$/:
    base.testMatch
if(!matches)throw Error('Expected an explicit list of isolated tests')
export default defineConfig({...base,testDir:plan==='process'?__dirname:resolve(__dirname,'e2e'),testMatch:matches,
  webServer:[{...mock,cwd:root},{...app,cwd:root,command:start}],
})

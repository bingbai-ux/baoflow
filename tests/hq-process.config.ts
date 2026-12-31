import { defineConfig } from '@playwright/test'
import { resolve } from 'node:path'
import base from '../playwright.process.config'

const root=resolve(__dirname,'..')
if(process.cwd()!==root||process.env.BAO_TEST_STACK!=='isolated'||!Array.isArray(base.webServer)||
   !['--built','--dev'].includes(process.env.BAO_HQ_SERVER||''))throw Error('Use scripts/hq-process.mjs in a temporary review')
const [mock,app]=base.webServer
const start=process.env.BAO_HQ_SERVER==='--built'?'npm run start -- --hostname 127.0.0.1 --port 3100':app.command
export default defineConfig({...base,testDir:__dirname,
  testMatch:[/\/e2e\/process-(?:stage\d+|workspace|guidance)\.spec\.ts$/,/\/hq-issuer\.spec\.ts$/],
  webServer:[{...mock,cwd:root},{...app,cwd:root,command:start}],
})

import {expect,type APIResponse} from '@playwright/test'
import {spawnSync} from 'node:child_process'
import {createHash} from 'node:crypto'
import {readFileSync,realpathSync} from 'node:fs'
import {join,basename} from 'node:path'
import {checkedTarget,testEngine} from '../../scripts/local-supabase-target.cjs'

// Mail and staff attachments pin both the bytes and the exact object generation.
// Re-uploading even the right bytes creates a different generation. Exercise
// physical restoration only in the generated single-use local Storage volume.
const flipFixture = String.raw`
const fs=require('node:fs'), assert=require('node:assert/strict'), crypto=require('node:crypto')
const [bucket,path,version,expected]=process.argv.slice(1)
const root='/mnt/stub'
assert.equal(fs.realpathSync(root),root)
const names=fs.readdirSync(root,{recursive:true}).filter(s=>('/'+s).includes('/'+bucket+'/'+path)&&s.includes(version))
const candidates=names.map(s=>root+'/'+s).filter(s=>fs.lstatSync(s).isFile())
assert.equal(candidates.length,1,'Unknown local storage layout')
const file=candidates[0]
assert.equal(fs.realpathSync(file),file)
const fd=fs.openSync(file,fs.constants.O_RDWR|fs.constants.O_NOFOLLOW)
try {
  const stat=fs.fstatSync(fd)
  assert.equal(stat.nlink,1)
  const data=fs.readFileSync(0)
  assert.ok(data.length>0&&data.length<=1024&&data.length===stat.size,'Unexpected fixture size')
  assert.equal(crypto.createHash('sha256').update(fs.readFileSync(fd)).digest('hex'),expected)
  assert.equal(fs.writeSync(fd,data,0,data.length,0),data.length)
  fs.fsyncSync(fd)
} finally { fs.closeSync(fd) }
`
export async function recoverFixture(bucket:'bao-work-files'|'bao-case-files',path:string,
  expected:Buffer,read:()=>Promise<APIResponse>,foreignDenied:()=>Promise<boolean>){
  const project=process.env.BAO_TEST_PROJECT!
  expect(checkedTarget(process.env).url).toBe('http://127.0.0.1:56081')
  expect(project).toMatch(/^bao-check-[a-f0-9]{12}$/)
  const marker=bucket==='bao-work-files'?'work':'mail'
  expect(path).toMatch(new RegExp('^[0-9a-f-]{36}/'+marker+'/[0-9a-f-]{36}$'))
  const start=await read()
  expect(start.status()).toBe(200)
  const original=await start.body()
  expect(original).toEqual(expected)
  expect(await foreignDenied()).toBe(true)
  const {context,socket}=testEngine(process.env)
  expect(process.env.DOCKER_CONTEXT).toBe(context)
  const docker=(args:string[],input?:Buffer)=>{
    const r=spawnSync('docker',['--context',context,...args],{
      input,encoding:'utf8',timeout:10000,
      env:{NODE_ENV:'test',PATH:process.env.PATH,HOME:process.env.HOME,DOCKER_CONTEXT:context},
    })
    if(r.status!==0){
      // Never include arbitrary subprocess messages or paths in diagnostics.
      const reason=r.stderr?.match(/Unknown local storage layout|Unexpected fixture size|ENOENT|ENOTDIR|EBADF|EACCES|EPIPE|EAGAIN|ERR_ASSERTION|EISDIR|EPERM|EIO|EROFS|ENOSYS|MODULE_NOT_FOUND|SyntaxError|TypeError|RangeError/g)
      const line=r.stderr?.match(/\[eval\]:(\d+):/)?.[1]
      throw Error('Isolated attachment drill failed at '+args[0]+' '+(line||'-')+' '+(reason?.join(',')||r.status))
    }
    return r.stdout.trim()
  }
  expect(docker(['context','inspect',context,'--format','{{.Endpoints.docker.Host}}'])).toBe(socket)
  const locked=(service:string)=>{
    const name='supabase_'+service+'_'+project
    const info=(field:string)=>docker(['inspect','--format',field,name])
    expect(info('{{index .Config.Labels "com.supabase.cli.project"}}')).toBe(project)
    const workdir=realpathSync(info('{{index .Config.Labels "com.supabase.cli.workdir"}}'))
    expect(basename(workdir)).toMatch(/^bao-sandbox-[a-zA-Z0-9]+$/)
    expect(readFileSync(join(workdir,'supabase/config.toml'),'utf8').match(/^project_id = "([^"]+)"/m)?.[1]).toBe(project)
    if(service==='storage'){
      expect(info('{{range .Mounts}}{{if eq .Destination "/mnt"}}{{.Type}} {{.Name}}{{end}}{{end}}')).toBe('volume '+name)
    }
    const id=info('{{.Id}}')
    expect(id).toMatch(/^[a-f0-9]{64}$/)
    return id
  }
  const db=locked('db'),storage=locked('storage')
  const identity=()=>docker(['exec',db,'psql','-X','-U','postgres','-d','postgres','-At','-c',
    "select id,version from storage.objects where bucket_id='"+bucket+"' and name='"+path+"'"])
  const before=identity()
  expect(before).toMatch(/^[0-9a-f-]{36}\|[0-9a-f-]{36}$/)
  const swap=(from:Buffer,to:Buffer)=>docker(['exec','-i',storage,'node','-e',flipFixture,bucket,path,before.split('|')[1],
    createHash('sha256').update(from).digest('hex')],to)
  const damaged=Buffer.from(original)
  damaged[0]^=1
  swap(original,damaged)
  try {
    expect((await read()).status()).toBe(409)
    expect(await foreignDenied()).toBe(true)
  } finally {swap(damaged,original)}
  expect(identity()).toBe(before)
  const restored=await read()
  expect(restored.status()).toBe(200)
  expect(await restored.body()).toEqual(original)
  expect(await foreignDenied()).toBe(true)
  console.log('PASS '+bucket+' identical generation, rejected corrupt content, restored bytes, foreign access denied')
}

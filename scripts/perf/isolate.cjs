// Only for a disposable local Next server with synthetic credentials.
const original = global.fetch
global.fetch = (input,...args) => {
  const url = new URL(input.url ?? input)
  if(url.hostname==='open.er-api.com') return Promise.resolve(Response.json({result:'error'}))
  if(url.hostname!=='127.0.0.1') throw Error('External traffic disabled')
  return original(input,...args)
}

export function filePreview(url:string){
  return /^\/api\/case-files\/[a-f0-9-]{36}$/.test(url) ? url+'?preview=1' : url
}

// Only passive raster data may be rendered inline. Filenames and client
// Content-Type headers are untrusted. Keep HTML and SVG as downloads.
export function imageFormat(b:Uint8Array) {
  if(b.length<12)return null
  const word=(start:number,length:number)=>String.fromCharCode(...b.slice(start,start+length))
  if(b.length>=24&&[137,80,78,71,13,10,26,10].every((n,i)=>b[i]===n)&&word(12,4)==='IHDR')return 'image/png'
  if(b[0]===255&&b[1]===216&&b[2]===255&&b.at(-2)===255&&b.at(-1)===217)return 'image/jpeg'
  if(word(0,4)==='RIFF'&&word(8,4)==='WEBP')return 'image/webp'
  if(['GIF87a','GIF89a'].includes(word(0,6)))return 'image/gif'
  return null
}

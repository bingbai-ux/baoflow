// Only the local test bundle imports this existing mark. No request to a
// running site, duplicated artwork file or customer upload is involved.
import png from '../../public/bao-logo.png' with {type:'bytes'}

async function openSample(){
  try{
    const img=new Image()
    img.src='data:image/png;base64,'+btoa(String.fromCharCode(...png))
    await img.decode()
    if(img.naturalWidth===768&&img.naturalHeight===264)return img
  }catch{/* The editor will show its labelled 2D dimensions. */}
  return null
}
export const sampleLogo=openSample()

import {isDeepStrictEqual as same} from 'node:util'
import type {SupabaseClient} from '@supabase/supabase-js'
import {artworkId} from '../process/artwork'
import {bindFilmCatalog,type FilmCatalogStore} from './catalog-adoption'
import {readOrderedFilm,type FilmSelection} from './film-selection'
export {selectedFilmLine,type FilmOrderSource,type FilmLineKey,type FilmSelection} from './film-selection'

const held=Object.freeze({state:'held',manufacture:false,purchase:false} as const)
const id=(x:unknown):x is string=>typeof x==='string' && artworkId.test(x)

// Derive the variant and quote from the selected PO, never from browser data.
// Bound both reads of the supporting records by the PO and sales assignment.
export async function readFilmOrderCheck(db:SupabaseClient,selection:FilmSelection,
  catalog?:Pick<FilmCatalogStore,'read'|'forQuote'|'comparison'>|null){
  if(typeof window!=='undefined'||!id(selection?.id))return held
  // Only an existing PO can use the legacy technical check. A quote or a
  // configured catalog also requires registration, adoption and a current
  // internal comparison grant for the exact drawing and sales assignment.
  if(catalog!==undefined||'quote' in selection){
    if(!catalog)return held
    const selected={...selection}
    try{
      const result=await bindFilmCatalog(db,catalog).read(selected,'registered')
      if(result.state!=='adopted'||!same(selection,selected))return held
      // Return the same questions to staff. Neither owner IDs, the approval
      // nor the private delivery terms are part of this projection.
      return {...result.questions,catalog:'adopted',publish:false,drawingVerified:false,
        physicalVerified:false,rightsVerified:false} as const
    }catch{return held}
  }
  return readOrderedFilm(db,selection)
}

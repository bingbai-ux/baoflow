'use client'

import {useRef,useState} from 'react'
import {reviewDocument} from '@/lib/actions/document-review'
import type {DocumentDraft,ReviewResult} from '@/lib/process/document-review'

/** Bind a reply to the document that was open at the time of the click.
 * A late preview must not enable a second or reopened dialog. */
export function useDocumentDialog<T extends string>(dealId:string,activeId:string|undefined){
  const sequence=useRef(0)
  const [dialog,setDialog]=useState<{
    action:T;dealId:string;documentId:string;issuing:boolean;review?:ReviewResult
  }|null>(null)

  const setAsk=(action:T|null,draft?:DocumentDraft)=>{
    const request=++sequence.current
    if(!action){setDialog(null);return}
    const current={action,dealId,documentId:activeId||'',issuing:!!draft}
    setDialog(current)
    if(!draft)return
    void reviewDocument(dealId,draft)
      .catch(()=>({error:'発行内容を確認できません。いったん閉じて、もう一度確認してください。'}))
      .then(review=>{
        if(sequence.current===request)setDialog({...current,review})
      })
  }
  const changed=!!dialog&&(dialog.dealId!==dealId||dialog.documentId!==(activeId||''))
  const reviewError=changed?'書類が更新されました。閉じて現在の履歴を確認してください。':dialog?.review?.error
  return {
    ask:dialog?.action||null,setAsk,documentId:changed?'':dialog?.documentId||'',
    reviewKey:changed?'':dialog?.review?.key||'',linkOnly:!!dialog?.review?.linkOnly,reviewError,
    reviewNote:dialog?.issuing&&!reviewError?(dialog.review?.note||'宛先と発行内容を確認中…'):null,
  }
}

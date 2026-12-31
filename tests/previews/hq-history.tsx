import type {ComponentType} from 'react'

// The combined preview passes the actual Commerce screen with its offline
// sample. No example permissions, fixture or price selector enter the portal.
export default function Preview<T extends object>({HistoryReview,...props}:T & {
  HistoryReview:ComponentType<Omit<T,'HistoryReview'>>
}){
  return <HistoryReview {...props}/>
}

import type { Lead } from './growth-priority'

// GROWTH-003: one synthetic Jan 4 intake. The generating rule was committed
// in f41fea22d0e9f88826ce0590796ec1ae680c261d. No selectors or observations here.
const intake:Lead[]=[]
for(let i=1;i<=14;i++){
  const clientId=i===13?2:i===14?3:i
  const base:Lead={clientId,ownerId:i,dealId:i===14?903:900+i,
    intakeOn:'2027-01-04',allowed:i===11?'unknown':'yes',
    validThrough:i===11?null:i===12?'2027-01-30':'2027-01-31',
    intake:[800+i,(37*i+11)%101,(71*i+19)%101,(23*i+47)%101,(59*i+31)%101,i===10?null:(43*i+7)%101]}
  intake.push(base)
  if(i===1||i===4)intake.push({...base,ownerId:100+i})
}

export const janIntake:readonly Lead[]=intake

// Browser-safe examples shared by the read-only preview and the warehouse tests.
import { buyer, carton, exerciseNow, order100, paperCup } from './standard-cup'
import type { Stock, Reservation } from '../../src/lib/contracts/operations'
import type { Arrival, Balance, Forecast, WarehouseMonth } from '../../src/lib/finance/warehouse'
import { storageInvoiceAmounts, type StorageInvoiceInput } from '../../src/lib/utils/storage-invoice'

const {clientId}=buyer,{dealId}=order100,{sku,specRevision,unit}=paperCup,{packingRevision}=carton
const itemId='case-item-A',locationId='store-A',holding={clientId,itemId,locationId,sku,specRevision,packingRevision,unit}
const stock:Stock={id:itemId,deal_id:dealId,client_id:clientId,quantity_on_hand:100,reserved_quantity:20,
  updated_at:exerciseNow,unit,cartons_on_hand:1,cartons_verified:true}
const hold:Reservation={clientId,itemId,unit,state:'held',requestId:'packing',quantity:20}
const master=structuredClone({product:paperCup,packing:carton})
const balance:Balance={master,holding,stock,reservations:[hold],counted:100,dispatches:[]}
const use:Forecast['history'][number]={...holding,consentId:'customer-consent',source:'pos',evidenceId:'usage-week',
  quantity:70,from:'2026-12-29',through:'2027-01-04'}
const arrival:Arrival={...holding,orderId:'incoming',quantity:100,eta:'2027-01-10',confidence:'confirmed'}
const plan:Forecast={...holding,asOf:'2027-01-05',revision:1,consentId:use.consentId,consentActive:true,
  history:[use],arrivals:[],leadDays:{approval:1,artwork:0,production:2,inspection:0,freight:1,customs:1,local:1,buffer:1},
  safetyUnits:10,coverDays:10,warningDays:1,minimumUnits:50,multiple:25}

const month='2025-12'
const terms={clientId,month,method:'end_of_month' as const,revision:'storage-v3',taxRate:10,
  monthly_rate:125,in_rate:50,out_rate:35,holding,master:structuredClone(master)}
const movement={item_id:itemId,quantity_unit:unit}
const statement:WarehouseMonth={...holding,month,verified:true,contractRevision:terms.revision,
  evidenceId:'warehouse-ledger-12',openingUnits:0,closingUnits:90,countedCartons:2,
  movements:[
    {...movement,id:'arrival',tx_type:'inbound',quantity_delta:200,occurred_on:'2025-12-03',created_at:'2025-12-03T09:00:00Z'},
    {...movement,id:'shipment-1',tx_type:'outbound',quantity_delta:-80,occurred_on:'2025-12-05',created_at:'2025-12-05T09:00:00Z'},
    {...movement,id:'shipment-2',tx_type:'outbound',quantity_delta:-30,occurred_on:'2025-12-19',created_at:'2025-12-19T09:00:00Z'},
  ]}
// Two open cartons verified by the warehouse, even though ceil(90/100) is one.
const input:StorageInvoiceInput={month,method:terms.method,issue_date:'2026-01-05',due_date:'2026-01-31',
  cartons:2,in_count:1,out_count:2,monthly_rate:125,in_rate:50,out_rate:35,tax_rate:10,confirmed:true,
  recipient:'storage@example.invalid',payment_details:'DEMO',basis:statement.evidenceId}
const bill={version:1,input,client:{id:clientId,name:'demo'},issuer:{name:'BAO demo'},
  currency:'JPY',created_at:'2026-01-05T00:00:00Z',...storageInvoiceAmounts(input)}

export {balance,plan,arrival,terms,statement,bill}

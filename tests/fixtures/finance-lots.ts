import type { LotSource } from '../../src/lib/finance/lots'
import { buyer } from './standard-cup'
import { balance, statement } from './finance-warehouse'

export const lotA={...balance.holding,lotId:'lot-A'}
export const lotB={...balance.holding,lotId:'lot-B'}
const {clientId,itemId,unit}=balance.holding
const request={clientId,itemId,unit}
const checkedAt='2025-12-31T22:00:00Z'

// Fixed synthetic decisions. They never accept a warehouse report as input.
export function confirmedLots(scenario:'one'|'two'|'move'|'both'|'full'):NonNullable<LotSource['confirmed']>{
  const split=scenario!=='one',corrected=scenario!=='one' && scenario!=='two'
  const moved=scenario==='move',both=scenario==='both',held=scenario==='full'?30:20
  return {
    source:'synthetic-decision',status:'approved',stockUpdatedAt:checkedAt,
    approvalId:'lots-'+scenario,revision:corrected?2:1,
    replaces:corrected?{approvalId:'lots-two',revision:1}:null,
    counts:[
      {...lotA,evidenceId:'count-A',counted:split?30:90,reserved:moved?0:held},
      ...(split?[{...lotB,evidenceId:'count-B',counted:70,reserved:moved || both?20:0}]:[]),
    ],
    reservations:[
      {...(moved?lotB:lotA),evidenceId:'hold',requestId:'next',state:'held',quantity:held},
      {...lotA,evidenceId:'release',requestId:'cancel',state:'released',quantity:80},
      {...lotA,evidenceId:'first-ship',requestId:'first',state:'shipped',quantity:80},
      {...lotA,evidenceId:'second-ship',requestId:'second',state:'shipped',quantity:30},
      ...(both?[{...lotB,evidenceId:'hold-3',requestId:'third',state:'held' as const,quantity:20}]:[]),
    ],
    movements:[
      {...lotA,evidenceId:'in',transactionId:'arrival',kind:'receipt',quantity:split?130:200},
      ...(split?[{...lotB,evidenceId:'in-B',transactionId:'arrival-B',kind:'receipt' as const,quantity:70}]:[]),
      {...lotA,evidenceId:'out-1',transactionId:'shipment-1',kind:'dispatch',requestId:'first',quantity:80},
      {...lotA,evidenceId:'out-2',transactionId:'shipment-2',kind:'dispatch',requestId:'second',quantity:30},
      ...(split?[{...lotA,evidenceId:'back',transactionId:'restocked',kind:'return' as const,quantity:10,
        dispatchId:'shipment-2',restocked:true}]:[]),
    ],
  }
}

// Separate synthetic reads. No lot ID is fabricated on the #9 transactions.
export function lotExample(mode:'one'|'two'='two'){
  const split=mode==='two'
  const [receipt,first,second]=statement.movements
  const movements=split ? [
    {...receipt,id:'restocked',quantity_delta:10,occurred_on:'2025-12-20',created_at:'2025-12-20T08:00:00Z'},
    second,first,
    {...receipt,id:'arrival-B',quantity_delta:70,created_at:'2025-12-03T10:00:00Z'},
    {...receipt,quantity_delta:130},
  ] : [receipt,first,second]
  const counted=split?100:90
  return {
    scope:buyer,movements,confirmed:confirmedLots(mode),
    balance:{...balance,counted,stock:{...balance.stock,updated_at:checkedAt,quantity_on_hand:counted,
      cartons_on_hand:split?null:2,cartons_verified:!split},
      reservations:[
        {...request,requestId:'next',state:'held',quantity:20},
        {...request,requestId:'cancel',state:'released',quantity:80},
        {...request,requestId:'first',state:'shipped',quantity:80},
        {...request,requestId:'second',state:'shipped',quantity:30},
      ],
      dispatches:[{...first,clientId,requestId:'first'},{...second,clientId,requestId:'second'}]},
    report:{
      source:'synthetic',verified:true,fromFirstReceipt:true,stockUpdatedAt:checkedAt,
      approvalId:'lots-'+mode,revision:1,replaces:null,
      counts:[{...lotA,evidenceId:'count-A',counted:split?30:90,reserved:20},
        ...(split?[{...lotB,evidenceId:'count-B',counted:70,reserved:0}]:[])],
      reservations:[
        {...lotA,evidenceId:'hold',requestId:'next',state:'held',quantity:20},
        {...lotA,evidenceId:'release',requestId:'cancel',state:'released',quantity:80},
        {...lotA,evidenceId:'first-ship',requestId:'first',state:'shipped',quantity:80},
        {...lotA,evidenceId:'second-ship',requestId:'second',state:'shipped',quantity:30},
      ],
      movements:[
        {...lotA,evidenceId:'in',transactionId:'arrival',kind:'receipt',quantity:split?130:200},
        {...lotA,evidenceId:'out-1',transactionId:'shipment-1',kind:'dispatch',quantity:80,requestId:'first'},
        {...lotA,evidenceId:'out-2',transactionId:'shipment-2',kind:'dispatch',quantity:30,requestId:'second'},
        ...(split?[
          {...lotB,evidenceId:'in-B',transactionId:'arrival-B',kind:'receipt' as const,quantity:70},
          {...lotA,evidenceId:'back',transactionId:'restocked',kind:'return' as const,quantity:10,
            dispatchId:'shipment-2',restocked:true},
        ]:[]),
      ],
    },
  } satisfies LotSource
}

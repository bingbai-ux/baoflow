'use server'

import { createClient } from '@/lib/supabase/server'
import { requireSalesAccess } from './deal-access'
import { revalidatePath } from 'next/cache'
import type { SystemSettings } from '@/lib/types'
import { getExchangeRate, type ExchangeRateResult } from '@/lib/utils/exchange-rate'

export async function getSettings(): Promise<SystemSettings | null> {
  const supabase = await createClient()

  const { data } = await supabase
    .from('system_settings')
    .select('*')
    .limit(1)
    .single()

  return data
}

export async function updateSettings(
  input: Partial<SystemSettings>
): Promise<{ data: SystemSettings | null; error: string | null }> {
  const supabase = await createClient()

  const denied = await requireSalesAccess(supabase)
  if (denied) return {data:null,error:denied}
  const amounts = [
    input.default_exchange_rate, input.default_yuan_to_usd_rate, input.default_cost_ratio,
    input.default_tax_rate, input.default_china_freight_rate_yuan_per_kg, input.default_pantone_color_fee_yuan,
  ]
  if (amounts.some((n,i) => n !== undefined && (typeof n !== 'number' || !Number.isFinite(n) ||
    (i < 3 ? n <= 0 : n < 0))) || (input.default_cost_ratio != null && input.default_cost_ratio > 1)) {
    return {data:null,error:'為替レート・掛け率・税率・費用の入力を確認してください。'}
  }
  // Get existing settings
  const { data: existing } = await supabase
    .from('system_settings')
    .select('id')
    .limit(1)
    .single()

  if (!existing) {
    return { data: null, error: '既存の設定を確認できませんでした。再読込してください。' }
  }

  const { data, error } = await supabase
    .from('system_settings')
    .update(input)
    .eq('id', existing.id)
    .select()
    .single()

  if (error) {
    return { data: null, error: error.message }
  }

  revalidatePath('/settings')
  revalidatePath('/deals')
  revalidatePath('/')
  return { data, error: null }
}

export async function updateExchangeRate(
  rate: number
): Promise<{ data: SystemSettings | null; error: string | null }> {
  return updateSettings({ default_exchange_rate: rate })
}

/**
 * Fetch latest exchange rate from API and update system_settings
 * @returns Exchange rate result with update status
 */
export async function fetchAndUpdateExchangeRate(): Promise<{
  result: ExchangeRateResult
  updated: boolean
  error: string | null
}> {
  const result = await getExchangeRate('USD', 'JPY')

  if (!result.success || result.rate <= 0) {
    return {
      result,
      updated: false,
      error: result.error || 'Failed to fetch exchange rate',
    }
  }

  const updateResult = await updateSettings({
    default_exchange_rate: result.rate,
  })

  if (updateResult.error) {
    return {
      result,
      updated: false,
      error: updateResult.error,
    }
  }

  return {
    result,
    updated: true,
    error: null,
  }
}

export async function updateWiseFeeConfig(
  config: { conversion_fee_rate: number; swift_fee_usd: number }
): Promise<{ data: SystemSettings | null; error: string | null }> {
  return updateSettings({ wise_fee_config: config })
}

export async function updateCompanyInfo(
  info: Record<string, unknown>
): Promise<{ data: SystemSettings | null; error: string | null }> {
  return updateSettings({ company_info: info })
}

export async function updateBankAccounts(
  accounts: Record<string, unknown>[]
): Promise<{ data: SystemSettings | null; error: string | null }> {
  return updateSettings({ bank_accounts: accounts })
}

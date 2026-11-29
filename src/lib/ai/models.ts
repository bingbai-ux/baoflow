// 選べるAIの一覧（画面とサーバーの両方で使う）。OpenAI の API の種類。
export const AI_MODEL_CHOICES = [
  { id: 'gpt-6.2-astra', label: '最上位（正確さ優先・遅め・高め）' },
  { id: 'gpt-6.2-sol', label: '標準（速さと正確さの中間）' },
  { id: 'gpt-6-luna', label: '軽量（最も速い・安い）' },
] as const
export interface AiModels { draft: string; catalog: string }

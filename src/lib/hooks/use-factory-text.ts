'use client'

import { createContext, useContext, useState } from 'react'

export type FactoryLanguage = 'ja' | 'zh-CN'
export const FactoryLanguageContext = createContext<FactoryLanguage>('ja')
type FactoryTextPair = (ja: string, zh: string) => string
const japanese: FactoryTextPair = ja => ja
const chinese: FactoryTextPair = (...pair) => pair[1]

export function factoryText(language: FactoryLanguage) {
  return language === 'zh-CN' ? chinese : japanese
}

// 工場に表示する操作説明だけを切り替える。注文の原文、証跡、入力内容は変更しない。
export function useFactoryText() {
  return factoryText(useContext(FactoryLanguageContext))
}

// 切り替え前の表示文を固定しない。入力欄やエラーの状態も切り替え時に維持する。
export function useFactoryMessage() {
  const t = useFactoryText()
  const [pair, setPair] = useState<[string, string]>(['', ''])
  return [t(...pair), (ja: string, zh = ja) => setPair([ja, zh])] as const
}

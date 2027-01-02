// 同じ並び順（末尾は一意のID）で、取得上限より古い未処理の記録も読む。
type Page<Row> = { data: Row[] | null; count: number | null; error: { message:string } | null }
export async function readPages<Row extends { id: string }>(
  load: (from: number, to: number) => PromiseLike<Page<Row>>,
  pageSize: 200 | 500 = 200
) {
  const rows: Row[] = []
  const ids = new Set<string>()
  let expected: number | null = null
  for (;;) {
    const { data, count, error } = await load(rows.length, rows.length + pageSize - 1)
    if (error || !data || count == null) {
      return { rows:[], error:error?.message || '一覧の件数を確認できません。再読込してください。' }
    }
    expected ??= count
    for (const row of data) ids.add(row.id)
    rows.push(...data)
    if (count !== expected || ids.size !== rows.length || rows.length > count || (!data.length && rows.length < count)) {
      return { rows:[], error:'一覧の読み込み中にデータが変わりました。再読込してください。' }
    }
    if (rows.length === count) return { rows, error:null }
  }
}

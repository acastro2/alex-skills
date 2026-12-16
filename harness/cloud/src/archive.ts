export interface ArchiveRow {
  machine_id: string
  stream_id: string
  local_seq: number
  session_id: string | null
  turn: number | null
  time: number
  event: string
  rule_id: string | null
  outcome: string | null
  reason: string | null
  prompt_text: string | null
  args_hash: string | null
  output_hash: string | null
  data_json: string | null
  prev_hash: string
  row_hash: string
  received_at: number
}

export interface ArchiveGroup {
  stream_id: string
  first_seq: number
  last_seq: number
  rows: ArchiveRow[]
  key: string
  jsonl: string
}

export function archiveGroups(rows: ArchiveRow[]): ArchiveGroup[] {
  const byStream = new Map<string, ArchiveRow[]>()
  for (const row of rows) {
    const list = byStream.get(row.stream_id)
    if (list) list.push(row)
    else byStream.set(row.stream_id, [row])
  }
  const groups: ArchiveGroup[] = []
  for (const [streamId, list] of byStream) {
    list.sort((a, b) => a.local_seq - b.local_seq)
    const first = list[0]!.local_seq
    const last = list[list.length - 1]!.local_seq
    groups.push({
      stream_id: streamId,
      first_seq: first,
      last_seq: last,
      rows: list,
      key: `journal/${streamId}/${first}-${last}.jsonl`,
      jsonl: list.map((r) => JSON.stringify(r)).join("\n") + "\n",
    })
  }
  return groups
}

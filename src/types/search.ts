export type EmbeddingRequestType = { storageDirectory: string } & (
  | { kind: "prepare" }
  | { kind: "query" | "passage"; text: string }
)

export type EmbeddingReplyType = { vector: Float32Array } | { ready: true } | { tooLong: true } | { error: string }

export type SearchMatchType = { notePath: string; score: number; passage?: string }

export type IndexedPassageType = {
  notePath: string
  noteHash: string
  contentHash: string
  start: number
  end: number
  vector: Float32Array
}

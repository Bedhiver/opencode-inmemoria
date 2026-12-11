import type { ModelRef, SessionInfo } from "@opencode/client"

export type ProjectHomeType = {
  checkout: string
  projectKey: string
  displayName: string
  storageDirectory: string
  notesDirectory: string
  commandStateDirectory: string
}

export type MemoryOptionsType = {
  projectKey?: unknown
  displayName?: unknown
  memoryDirectory?: unknown
  markdownHome?: unknown
}

export type CommandGrantType = {
  commandId: string
  session: SessionInfo
  project: ProjectHomeType
  cutoff: number
}

export type NoteHeaderType = {
  type: string
  title: string
  summary: string
  question?: string
  aliases?: string[]
  session?: string
  date?: string
  lastMessageId?: string
}

export type NoteChangeType = [notePath: string, markdown: string | null]

export type SubjectDraftType = Pick<NoteHeaderType, "type" | "title" | "summary" | "aliases" | "question"> & {
  notePath: string
  body: string
}

export type TranscriptEntryType = { messageId: string; role: string; text: string }
export type ChildReportRequestType = { action: "bind"; lotId: string; childSessionId: string }
export type WorkRequestType =
  | ChildReportRequestType
  | ({ action: "draft" } & SubjectDraftType)
  | { action: "save"; title: string; summary: string; body: string }
  | { action: "reports" | "paths" | "transcript"; offset: number }
  | { action: "commits"; offset: number }
  | { action: "changes"; commit: string; offset: number }
  | { action: "diff"; commit: string; sourcePath: string; offset: number }
  | { action: "source"; sourcePath: string; offset: number }
  | { action: "report"; lotId: string }
  | { action: "finish"; questions?: string[] }
  | { action: "archive"; notePath: string }
  | { action: "remove"; notePath: string; evidence: string }
  | { action: "next" }

export type ExplorerAccessType = { checkout: string; directory: string; paths: Set<string>; lotId: string; marker: string; instructions: string }
export type ExplorerSubmissionType = { child: SessionInfo; model: ModelRef; messageId: string; report: unknown }
export type ExplorerCoverageType = { path: string; status: "examined" | "partial" | "unread"; detail: string }
export type ExplorerFindingType = { subject: string; claim: string; paths: string[] }

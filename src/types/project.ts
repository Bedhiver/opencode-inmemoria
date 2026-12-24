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
export type PublicationType = { changes: NoteChangeType[]; checkpointName: string; checkpoint: object; markdownHome?: string }

export type SubjectDraftType = Pick<NoteHeaderType, "type" | "title" | "summary" | "aliases" | "question"> & {
  notePath: string
  body: string
}

export type TranscriptEntryType = { messageId: string; role: string; text: string }
export type ChildReportRequestType = { action: "bind"; lotId: string; childSessionId: string }
export type FindingQuestionType = { findingNumber: number; question: string }
export type BusinessAnswerType = { findingIds: string[] } & ({ notePath: string; passage: string; replacementSource?: string } | { uncertainty: string })
export type BusinessQuestionProgressType = {
  questionsByLegacyLot: Record<string, FindingQuestionType[]>
  answersByFinding: Record<string, { notePath: string; passage: string } | { uncertainty: string }>
}
export type FindingReportType = { findings: ExplorerFindingType[]; identifiesBusinessQuestions?: boolean }
export type QuestionReviewRequestType =
  | { action: "pending"; offset: number }
  | { action: "classify"; lotId: string; findingQuestions: FindingQuestionType[] }
  | { action: "answers"; answers: BusinessAnswerType[] }
  | { action: "finish"; questions?: string[] }
export type WorkRequestType =
  | ChildReportRequestType
  | QuestionReviewRequestType
  | ({ action: "draft" } & SubjectDraftType)
  | { action: "save"; title: string; summary: string; body: string }
  | { action: "reports" | "paths"; offset: number }
  | { action: "transcript"; offset: number; query?: string }
  | { action: "commits"; offset: number }
  | { action: "changes"; commit: string; offset: number }
  | { action: "diff"; commit: string; sourcePath: string; offset: number }
  | { action: "source"; sourcePath: string; offset: number }
  | { action: "report"; lotId: string }
  | { action: "drafted"; notePath: string; offset: number }
  | { action: "archive"; notePath: string }
  | { action: "remove"; notePath: string; evidence: string }
  | { action: "next" }

export type ExplorerAccessType = { checkout: string; directory: string; paths: Set<string>; lotId: string; marker: string; instructions: string }
export type ExplorerSubmissionType = { child: SessionInfo; model: ModelRef; messageId: string; report: unknown }
export type ExplorerCoverageType = { path: string; status: "examined" | "partial" | "unread"; detail: string }
export type ExplorerFindingType = { subject: string; claim: string; paths: string[]; businessQuestion?: string }

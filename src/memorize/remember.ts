import { projectNotes } from "../memory/notes.ts"
import { projectStorage } from "../memory/storage.ts"
import { memoryPublication } from "../memory/publication.ts"
import { referenceDrafts } from "../memory/drafts.ts"
import type { SessionHistory } from "../opencode/sessions.ts"
import type { CommandGrantType, NoteChangeType, TranscriptEntryType, WorkRequestType } from "../types/project.ts"
import path from "node:path/posix"

type SavedSessionBoundaryType = {
  lastMessageId: string | null
  compactionCount?: number | null
}

type PendingSessionRevisionType = SavedSessionBoundaryType & {
  pending: true
  drafts: Record<string, string | null>
  archives: string[]
  baseline: Record<string, string>
}

type SessionRevisionType =
  | (SavedSessionBoundaryType & { pending: false })
  | PendingSessionRevisionType

export class RememberedSession {
  private readonly checkpointName: string
  private readonly memoryPath: string
  private readonly sessionDate: string
  private entries: TranscriptEntryType[] = []
  private compactionCount: number | null = null
  private nextRequiredOffset: number | null = null
  private baseline: Record<string, string> = {}

  constructor(
    private readonly grant: CommandGrantType,
    private readonly history: SessionHistory
  ) {
    const session = grant.session

    if (!/^ses_[\w-]+$/.test(session.id)) throw new Error("Unsupported session identifier.")

    this.sessionDate = new Date(session.time.created).toISOString().slice(0, 10)
    this.checkpointName = `remember-${session.id}`
    this.memoryPath = `memories/${this.sessionDate}-${session.id}.md`
  }

  async begin() {
    this.entries = await this.history.readSessionTranscript(this.grant.session.id, this.grant.cutoff)
    this.baseline = await referenceDrafts.readNoteFingerprints(this.grant.project)
    const revision = await this.readRevision()

    if (revision.pending) {
      // Restage against current subjects after interruption or another writer.
      await projectStorage.saveState(this.grant.project, this.checkpointName, { ...revision, drafts: {}, archives: [], baseline: this.baseline })
      return { memory: this.memoryPath, pending: true, instruction: "Read the saved memory and reconcile its pending revision against current notes before summarizing later material." }
    }

    return this.describeRemainingWork(revision)
  }

  async advance(request: WorkRequestType) {
    const revision = await this.readRevision()

    if (request.action === "transcript") return this.readTranscriptAndTrackReview(revision, request)

    if (request.action === "save") return this.saveSessionRevision(revision, request)

    if (!revision.pending) throw new Error("Save the session revision before reconciling subjects.")

    switch (request.action) {
      case "draft":
        revision.drafts[request.notePath] = referenceDrafts.renderSubjectDraft(request, "remember")
        break
      case "remove":
        await this.requireRemovalEvidence(request, revision.baseline)
        revision.drafts[request.notePath] = null
        break
      case "archive":

        if (!projectNotes.isActiveInitiativePath(request.notePath)) throw new Error("Expected an active initiative path.")

        if (!revision.archives.includes(request.notePath)) revision.archives.push(request.notePath)

        break
      case "finish": return this.publishReconciledNotes(revision)
      default: throw new Error("Unknown remember action.")
    }

    await projectStorage.saveState(this.grant.project, this.checkpointName, revision)
    return `Staged ${request.notePath}.`
  }

  private async readRevision(): Promise<SessionRevisionType> {
    return await projectStorage.readState<SessionRevisionType>(this.grant.project, this.checkpointName) ?? { lastMessageId: null, pending: false }
  }

  private async requireRemovalEvidence(request: Extract<WorkRequestType, { action: "remove" }>, baseline: Record<string, string>) {
    projectNotes.requireRemovableCorePath(request.notePath)

    if (!baseline[request.notePath]) throw new Error("Only an existing core subject can be removed.")

    const memory = await projectStorage.readNote(this.grant.project, this.memoryPath)

    if (!request.evidence.trim() || !memory?.includes(request.evidence)) throw new Error("Quote the saved memory's evidence that the entire subject is obsolete.")

  }

  private entriesSinceLastRevision(revision: SessionRevisionType) {

    if (!revision.lastMessageId) return this.entries

    const boundary = this.entries.findIndex(entry => entry.messageId === revision.lastMessageId)

    if (boundary < 0) throw new Error("Previous saved boundary is absent from persisted history; the existing memory was preserved.")

    return this.entries.slice(boundary + 1)
  }

  private async describeRemainingWork(revision: SessionRevisionType) {
    const entries = this.entriesSinceLastRevision(revision)

    if (entries.length) {
      this.compactionCount = await this.history.readCompactionCount(this.grant.session.id)

      if (!this.canUseCurrentContext(revision)) return this.requireTranscriptReview(entries.length)

      const newUserTurns = entries.filter(entry => entry.role === "user").length
      return {
        memory: this.memoryPath, newMessages: entries.length, newUserTurns,
        mode: "direct", isFirstRevision: !revision.lastMessageId,
        instruction: "Save from the current conversation. Only consult the transcript to verify missing information."
      }
    }

    if (revision.lastMessageId) {
      return { done: true, memory: this.memoryPath, message: "No new substantive messages." }
    }

    return { done: true, memory: null, message: "No substantive session messages to remember." }
  }

  private canUseCurrentContext(revision: SessionRevisionType) {
    const previousCount = revision.lastMessageId ? revision.compactionCount : 0
    return this.compactionCount !== null && this.compactionCount === previousCount
  }

  private requireTranscriptReview(newMessages: number) {
    this.nextRequiredOffset = 0
    return {
      memory: this.memoryPath, newMessages, mode: "transcript",
      instruction: "Read all new transcript pages from offset 0 through the end before saving."
    }
  }

  private readTranscriptAndTrackReview(revision: SessionRevisionType, request: Extract<WorkRequestType, { action: "transcript" }>) {

    if (revision.pending) return { memory: this.memoryPath, pending: true, instruction: "Reconcile the saved revision." }

    const entries = this.entriesSinceLastRevision(revision)
    const transcriptText = entries.map(entry => `[${entry.messageId}] ${entry.role}\n${entry.text}`).join("\n\n")
    const { offset, query } = request

    if (query) {
      const match = transcriptText.indexOf(query, offset)

      if (match < 0) return { text: "", next: null }

      const nextMatch = transcriptText.indexOf(query, match + query.length)
      return { text: transcriptText.slice(Math.max(0, match - 1000), match + 1000), next: nextMatch < 0 ? null : nextMatch }
    }

    const transcriptPageLength = 16000
    const pageEnd = offset + transcriptPageLength
    const next = pageEnd < transcriptText.length ? pageEnd : null

    if (offset === this.nextRequiredOffset) this.nextRequiredOffset = next

    return { text: transcriptText.slice(offset, pageEnd), next }
  }

  private async saveSessionRevision(revision: SessionRevisionType, request: Extract<WorkRequestType, { action: "save" }>) {

    if (revision.pending) return { memory: this.memoryPath, pending: true }

    const entries = this.entriesSinceLastRevision(revision)

    const lastMessageId = entries.at(-1)?.messageId

    if (!lastMessageId) return this.describeRemainingWork(revision)

    if (this.nextRequiredOffset !== null) throw new Error(`Continue reading the transcript without a query at offset ${this.nextRequiredOffset} before saving.`)

    // OpenCode can compact the conversation between command entry and the first save.
    if (this.canUseCurrentContext(revision)) {
      this.compactionCount = await this.history.readCompactionCount(this.grant.session.id)

      if (!this.canUseCurrentContext(revision)) return this.requireTranscriptReview(entries.length)

    }

    const project = this.grant.project
    const savedMemory = await projectStorage.readNote(project, this.memoryPath)
    const hasSavedMemory = Boolean(savedMemory)
    const hasSavedMessageBoundary = Boolean(revision.lastMessageId)

    if (hasSavedMemory !== hasSavedMessageBoundary) throw new Error("The existing memory and revision checkpoint disagree.")

    const revisionTimestamp = new Date(this.grant.cutoff).toISOString()
    const header = savedMemory ? projectNotes.header(savedMemory) : { type: "memory", title: request.title, summary: request.summary, session: this.grant.session.id, date: this.sessionDate }
    const previousBody = savedMemory ? projectNotes.bodyWithoutHeader(savedMemory).trim() : ""

    if (!request.body?.trim()) throw new Error("Expected a substantive session account.")

    const markdown = projectNotes.render({ ...header, lastMessageId }, `${previousBody}\n\n## Revision ${revisionTimestamp}\n\n${request.body}`)
    const changes = await projectNotes.prepareNoteChanges(project, [[this.memoryPath, markdown]])
    const checkpoint = { lastMessageId, compactionCount: this.compactionCount, pending: true, drafts: {}, archives: [], baseline: this.baseline }
    await memoryPublication.publish(project, { changes, checkpointName: this.checkpointName, checkpoint })
    return { memory: this.memoryPath, lastMessageId, pending: true, instruction: "Reconcile the saved revision, then finish." }
  }

  private async publishReconciledNotes(revision: PendingSessionRevisionType) {
    const project = this.grant.project
    const paths = [...Object.keys(revision.drafts), ...revision.archives]
    await referenceDrafts.requireUnchanged(project, revision.baseline, paths)
    const edits = new Map(Object.entries(revision.drafts))
    const relatedNoteEntries = []
    const removedCorePaths = []

    for (const subjectPath of new Set(paths)) {
      const savedSubject = await projectStorage.readNote(project, subjectPath)
      const subjectDraft = edits.get(subjectPath)

      if (subjectDraft === null) {
        removedCorePaths.push(subjectPath)
        relatedNoteEntries.push(`- Removed obsolete core note: \`${subjectPath}\`.`)
        continue
      }

      const subjectMarkdown = subjectDraft ?? savedSubject

      if (!subjectMarkdown) continue

      const isUnchangedAndNotArchived = savedSubject === subjectMarkdown && !revision.archives.includes(subjectPath)

      if (isUnchangedAndNotArchived) continue

      const subjectPathFromMemory = path.relative(path.dirname(this.memoryPath), subjectPath)
      relatedNoteEntries.push(`- [${projectNotes.header(subjectMarkdown).title}](${subjectPathFromMemory})`)
      const memoryPathFromSubject = path.relative(path.dirname(subjectPath), this.memoryPath)

      if (!subjectMarkdown.includes(`](${memoryPathFromSubject})`)) {
        edits.set(subjectPath, `${subjectMarkdown.trimEnd()}\n\nSource: [Remembered session](${memoryPathFromSubject}).\n`)
      }
    }

    if (relatedNoteEntries.length) {
      const memory = await projectStorage.readNote(project, this.memoryPath)

      if (!memory) throw new Error("The saved session memory is missing; cannot reconcile.")

      edits.set(this.memoryPath, `${memory.trimEnd()}\n\n### Related notes\n\n${relatedNoteEntries.join("\n")}\n`)
    }

    const changes = await projectNotes.prepareNoteChanges(project, edits, revision.archives)
    const checkpoint: SessionRevisionType = { lastMessageId: revision.lastMessageId, compactionCount: revision.compactionCount, pending: false }
    await memoryPublication.publish(project, { changes, checkpointName: this.checkpointName, checkpoint })
    this.baseline = await referenceDrafts.readNoteFingerprints(project)
    const remainingWork = await this.describeRemainingWork(checkpoint)
    return { ...remainingWork, changed: this.listWrittenNotePaths(changes), removed: removedCorePaths, memory: this.memoryPath }
  }

  private listWrittenNotePaths(changes: NoteChangeType[]) {
    const writtenNotePaths: string[] = []

    for (const [notePath, markdown] of changes) {

      if (markdown !== null) writtenNotePaths.push(notePath)

    }

    return writtenNotePaths
  }
}

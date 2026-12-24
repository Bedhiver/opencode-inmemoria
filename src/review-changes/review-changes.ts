import { referenceDrafts } from "../memory/drafts.ts"
import { projectNotes } from "../memory/notes.ts"
import { memoryPublication } from "../memory/publication.ts"
import { ReviewRevisions } from "./review-revisions.ts"
import type { CommandGrantType, WorkRequestType } from "../types/project.ts"

export class ChangeReview {
  private readonly revisions: ReviewRevisions
  private comparison?: Awaited<ReturnType<ReviewRevisions["resolveComparison"]>>
  private baseline: Record<string, string> = {}
  private readonly drafts = new Map<string, string>()

  constructor(private readonly grant: CommandGrantType, private readonly argumentsText: string, private readonly requireSourceRead: (absolutePath: string) => Promise<void>) {
    this.revisions = new ReviewRevisions(grant.project, grant.session.location.directory)
  }

  async begin() {
    this.comparison = await this.revisions.resolveComparison(this.argumentsText)

    this.baseline = await referenceDrafts.readNoteFingerprints(this.grant.project)
    return { comparison: this.comparison }
  }

  async advance(request: WorkRequestType) {

    switch (request.action) {
      case "commits": return this.revisions.listCommits(request.offset)
      case "changes": return this.revisions.listChanges(request.commit, request.offset)
      case "diff":
      case "source": return this.revisions.readEvidence(request, this.requireSourceRead)
      case "draft":
        this.drafts.set(request.notePath, referenceDrafts.renderSubjectDraft(request, "review-changes"))
        return `Staged ${request.notePath}.`
      case "finish": return this.publishChangedSubjects()
      default: throw new Error("Unsupported change review action.")
    }

  }

  private async publishChangedSubjects() {
    const project = this.grant.project
    await referenceDrafts.requireUnchanged(project, this.baseline, [...this.drafts.keys()])
    const changes = this.drafts.size ? await projectNotes.prepareNoteChanges(project, this.drafts) : []
    const changedNotes = changes.map(([notePath]) => notePath).filter(notePath => this.drafts.has(notePath))
    const receipt = { done: true, comparison: this.comparison, changedNotes }

    if (changedNotes.length) await memoryPublication.publish(project, { changes, checkpointName: "last-change-review", checkpoint: receipt })

    return receipt
  }
}

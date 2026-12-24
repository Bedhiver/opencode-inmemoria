import path from "node:path"
import { CryptoHasher } from "bun"
import { referenceDrafts } from "../memory/drafts.ts"
import { projectNotes } from "../memory/notes.ts"
import { projectStorage } from "../memory/storage.ts"
import { memoryPublication } from "../memory/publication.ts"
import { projectCheckout } from "../project/checkout.ts"
import type { BusinessQuestionProgressType, CommandGrantType, FindingReportType, QuestionReviewRequestType, WorkRequestType } from "../types/project.ts"
import { BusinessQuestions } from "./business-questions.ts"

type RetainedBuildType = {
  checkout: string
  buildId: string
  completed?: boolean
  businessQuestionsReviewed?: boolean
  inventory: { byteBudget: number; lots: { lotId: string }[] }
  reports: Record<string, FindingReportType>
}

type UpdateCheckpointType = {
  commandId?: string
  buildId?: string
  reviewedBuildId?: string
  checkout?: string
  baselineDigest?: string
  questionProgress?: BusinessQuestionProgressType
  drafts?: Record<string, string>
  unresolved?: string[]
}

export class PublishedReferenceUpdate {
  private readonly currentPaths = new Set<string>()
  private readonly currentLots = new Set<string>()
  private readonly examinedSources = new Set<string>()
  private reports: RetainedBuildType["reports"] = {}
  private baseline: Record<string, string> = {}
  private reviewQuestions = false
  private limitation?: string

  constructor(private readonly grant: CommandGrantType, private readonly requireSourceRead: (absolutePath: string) => Promise<void>) {}

  async begin() {
    const project = this.grant.project
    const saved = await projectStorage.readState<UpdateCheckpointType>(project, "reference-update")
    const mapPath = projectNotes.findProjectMapPath(await projectStorage.listNotes(project, "core"))

    if (mapPath) {
      const indexChange = await projectNotes.prepareProjectMapIndexChange(project, mapPath)

      if (indexChange) {
        await memoryPublication.publish(project, { changes: [indexChange], checkpointName: "reference-update", checkpoint: saved ?? {} })
        return { done: true, mapPath, changed: ["index.md"], message: "Added the Project map shortcut to the main index." }
      }

    }

    const previous = await projectStorage.readState<RetainedBuildType>(project, "build")
    const matchingBuild = this.hasCompleteReports(previous) ? previous : null
    const alreadyReviewed = matchingBuild?.businessQuestionsReviewed || (matchingBuild && saved?.reviewedBuildId === matchingBuild.buildId)
    this.reviewQuestions = Boolean(matchingBuild && !alreadyReviewed)
    this.limitation = matchingBuild ? undefined : "No complete matching local build reports. Business coverage could not be repaired from history."

    if (mapPath && !this.reviewQuestions) return { done: true, mapPath, limitation: this.limitation, message: "No reference update needed.", unresolved: saved?.unresolved }

    this.reports = matchingBuild?.reports ?? {}
    const folders = await this.indexCurrentSources(matchingBuild?.inventory.byteBudget ?? 96000)
    this.baseline = await referenceDrafts.readNoteFingerprints(project)
    const drafts = await this.resumeUpdate(saved, matchingBuild?.buildId)
    return {
      publishedReference: true, mapPath, reviewQuestions: this.reviewQuestions, existingDrafts: Object.keys(drafts),
      folders, files: this.currentPaths.size, retainedReports: Object.keys(this.reports).length, limitation: this.limitation
    }
  }

  async advance(request: WorkRequestType) {
    const activeUpdate = await projectStorage.readState<UpdateCheckpointType>(this.grant.project, "reference-update")

    if (activeUpdate?.commandId !== this.grant.commandId) throw new Error("This reference update is no longer active.")

    const drafts = activeUpdate.drafts ??= {}

    switch (request.action) {
      case "paths": {
        const paths = [...this.currentPaths].slice(request.offset, request.offset + 100)
        return { paths, next: request.offset + paths.length < this.currentPaths.size ? request.offset + paths.length : null }
      }
      case "reports":
        return Object.entries(this.reports).slice(request.offset, request.offset + 25).map(([lotId, report]) => ({
          lotId, current: this.currentLots.has(lotId), subjects: [...new Set(report.findings.map(finding => finding.subject))]
        }))
      case "report":
        return { findings: this.reports[request.lotId]?.findings ?? [], current: this.currentLots.has(request.lotId) }
      case "drafted":
        return drafts[request.notePath]?.slice(request.offset, request.offset + 16000) ?? "No staged draft."
      case "source": {

        if (!this.currentPaths.has(request.sourcePath)) throw new Error("Source is outside the current eligible inventory.")

        await this.requireSourceRead(path.join(this.grant.project.checkout, request.sourcePath))
        const page = await projectCheckout.readInventorySource(this.grant.project, request.sourcePath, request.offset)

        if (page.text.trim()) this.examinedSources.add(request.sourcePath)

        return page
      }
      case "draft": {
        const markdown = referenceDrafts.renderSubjectDraft(request, "build-memory")

        if (!this.reviewQuestions && !projectNotes.hasProjectMap(markdown)) throw new Error("Include the annotated ASCII tree in the Project map section.")

        drafts[request.notePath] = markdown
        await projectStorage.saveState(this.grant.project, "reference-update", activeUpdate)
        return `Drafted ${request.notePath}.`
      }
      case "pending":
      case "answers":
      case "classify":
      case "finish": return this.reconcileQuestions(request, activeUpdate)
      default: throw new Error("Unsupported published reference update action.")
    }

  }

  private hasCompleteReports(previous: RetainedBuildType | null): previous is RetainedBuildType {
    return Boolean(previous?.completed && previous.checkout === this.grant.project.checkout && previous.inventory.lots.length
      && previous.inventory.lots.every(lot => previous.reports[lot.lotId]))
  }

  private async indexCurrentSources(byteBudget: number) {
    const inventory = await projectCheckout.inventory(this.grant.project, byteBudget)

    for (const lot of inventory.lots) {
      this.currentLots.add(lot.lotId)

      for (const sourcePath of lot.paths) {
        this.currentPaths.add(sourcePath)
      }

    }

    return inventory.map
  }

  private async resumeUpdate(saved: UpdateCheckpointType | null, buildId: string | undefined) {
    const project = this.grant.project
    const baselineDigest = CryptoHasher.hash("sha256", JSON.stringify([[...this.currentLots], Object.entries(this.baseline).sort()]), "hex")
    const sameReports = saved?.checkout === project.checkout && saved.buildId === buildId
    const canResumeDrafts = sameReports && saved.baselineDigest === baselineDigest
    const questionProgress = {
      questionsByLegacyLot: sameReports ? saved.questionProgress?.questionsByLegacyLot ?? {} : {},
      answersByFinding: canResumeDrafts ? saved.questionProgress?.answersByFinding ?? {} : {}
    }
    const drafts = canResumeDrafts ? saved.drafts ?? {} : {}
    await projectStorage.saveState(project, "reference-update", {
      commandId: this.grant.commandId, buildId, reviewedBuildId: saved?.reviewedBuildId, checkout: project.checkout,
      baselineDigest, drafts, questionProgress, unresolved: saved?.unresolved
    })
    return drafts
  }

  private async reconcileQuestions(
    request: QuestionReviewRequestType,
    updateTarget: UpdateCheckpointType
  ) {
    const progress = updateTarget.questionProgress ??= { questionsByLegacyLot: {}, answersByFinding: {} }
    const questions = new BusinessQuestions(this.reviewQuestions ? this.reports : {}, progress)
    const drafts = new Map(Object.entries(updateTarget.drafts ?? {}))

    if (request.action === "answers") this.requireCurrentEvidence(request)

    const remaining = await questions.reconcile(request, this.grant.project, drafts)

    if (!remaining) {
      await projectStorage.saveState(this.grant.project, "reference-update", updateTarget)
      return "Question coverage saved."
    }

    if (request.action !== "finish" || remaining.remainingLegacyLots || remaining.remainingQuestions) return remaining

    const unresolved = this.reviewQuestions ? remaining.unresolved : updateTarget.unresolved
    return this.publishUpdate(drafts, { checkout: this.grant.project.checkout, buildId: updateTarget.buildId, reviewedBuildId: updateTarget.buildId, questionProgress: progress, unresolved })
  }

  private requireCurrentEvidence(request: Extract<WorkRequestType, { action: "answers" }>) {

    for (const answer of request.answers) {

      if ("uncertainty" in answer) continue

      for (const findingId of answer.findingIds) {
        const [lotId, findingNumber] = findingId.split(":")

        if (!lotId || this.currentLots.has(lotId)) continue

        const finding = this.reports[lotId]?.findings[Number(findingNumber) - 1]
        const examinedOriginal = finding?.paths.some(sourcePath => this.examinedSources.has(sourcePath))
        const examinedReplacement = answer.replacementSource && this.examinedSources.has(answer.replacementSource)

        if (!examinedOriginal && !examinedReplacement) throw new Error(`Read the current evidence for ${findingId}, identify a verified replacementSource if it moved, or explain the uncertainty.`)

      }

    }

  }

  private async publishUpdate(drafts: Map<string, string>, checkpoint: UpdateCheckpointType) {
    const project = this.grant.project
    const revised = await projectStorage.listNotes(project, "core")

    for (const [notePath, markdown] of drafts) {
      revised.set(notePath, markdown)
    }

    const mapPath = projectNotes.findProjectMapPath(revised)

    if (!mapPath) throw new Error("Draft the missing project map before publishing.")

    await referenceDrafts.requireUnchanged(project, this.baseline, [...drafts.keys()])
    const changes = drafts.size ? await projectNotes.prepareNoteChanges(project, drafts) : []
    await memoryPublication.publish(project, { changes, checkpointName: "reference-update", checkpoint })
    return { done: true, mapPath, changed: changes.map(([notePath]) => notePath), unresolved: checkpoint.unresolved, limitation: this.limitation }
  }
}

import type { Plugin } from "@opencode/plugin"
import type { ModelRef, SessionInfo, SessionMessageUser } from "@opencode/client"
import path from "node:path"
import { realpath } from "node:fs/promises"
import { projectCheckout } from "../project/checkout.ts"
import { explorerBrief } from "../briefs.ts"
import { referenceDrafts } from "../memory/drafts.ts"
import { projectNotes } from "../memory/notes.ts"
import { projectStorage } from "../memory/storage.ts"
import { memoryPublication } from "../memory/publication.ts"
import { explorerReportReader } from "./explorer-report.ts"
import { PublishedReferenceUpdate } from "./published-reference.ts"
import { BusinessQuestions } from "./business-questions.ts"
import type { BusinessQuestionProgressType, ChildReportRequestType, CommandGrantType, ExplorerAccessType, ExplorerCoverageType, FindingReportType, ExplorerSubmissionType, QuestionReviewRequestType, WorkRequestType } from "../types/project.ts"

type InventoryType = Awaited<ReturnType<typeof projectCheckout.inventory>>
type AcceptedReportType = FindingReportType & {
  coverage: ExplorerCoverageType[]
  buildId: string
  parentSessionId: string
  childSessionId: string
  messageId: string
  model: ModelRef
}
type BuildCheckpointType = {
  commandId: string
  buildId: string
  parentSessionId: string
  checkout: string
  parentModel?: ModelRef | null
  workerModel?: ModelRef | null
  inventory: InventoryType
  reports: Record<string, AcceptedReportType>
  assigned: Record<string, { marker: string; childSessionId?: string; rejectionReason?: string }>
  rejectedAttempts: Record<string, { childSessionId: string; reason: string }[]>
  drafts: Record<string, string>
  baseline: Record<string, string>
  completed?: boolean
  questionProgress?: BusinessQuestionProgressType
  businessQuestionsReviewed?: boolean
}

export class InitialReference {
  private readonly maximumAttemptsPerLot = 3
  private readonly maximumConcurrentExplorers = 10
  private publishedUpdate?: PublishedReferenceUpdate

  constructor(
    private readonly context: Plugin.Context,
    private readonly grant: CommandGrantType
  ) {}

  async begin() {
    const { project, session, commandId } = this.grant

    if (await this.hasPublishedCoverage()) {
      this.publishedUpdate = new PublishedReferenceUpdate(this.grant, async absolutePath => {
        await this.context.permission.assert({ sessionID: session.id, agent: session.agent, action: "read", resources: [absolutePath], save: [absolutePath] })
      })
      return this.publishedUpdate.begin()
    }

    const previous = await projectStorage.readState<BuildCheckpointType>(project, "build")

    if (previous?.completed) throw new Error("The build completed but its published reference is missing. Restore the matching notes.")

    const location = session.location
    const { data: explorer } = await this.context.agent.get({ agentID: "explore", location })

    if (!["subagent", "all"].includes(explorer.mode)) throw new Error("The explore worker is not available in subagent mode.")

    const parentModel = session.model ?? await this.readParentModelFromAgentOrDefault(session)
    const workerModel = explorer.model ?? parentModel
    const { data: models } = await this.context.model.list({ location })
    const workerLimits = models.find(model => model.providerID === workerModel?.providerID && model.id === workerModel?.id)?.limit
    const inputCapacity = workerLimits?.input || workerLimits?.context || 32000
    const halfCapacity = Math.floor(inputCapacity / 2)
    const byteBudget = Math.min(96000, Math.max(1024, halfCapacity))
    const inventory = await projectCheckout.inventory(project, byteBudget)
    const reports: Record<string, AcceptedReportType> = {}
    const hasSameCheckout = previous?.checkout === project.checkout

    if (previous && hasSameCheckout) {

      for (const lot of inventory.lots) {
        const acceptedReport = previous.reports[lot.lotId]

        if (!acceptedReport || this.packagesLeftUnread(acceptedReport.coverage).length > 0) continue

        reports[lot.lotId] = acceptedReport
      }

    }

    const baseline = await referenceDrafts.readNoteFingerprints(project)
    const acceptedCount = Object.keys(reports).length
    let drafts: Record<string, string> = {}
    let questionProgress: BusinessQuestionProgressType = { questionsByLegacyLot: {}, answersByFinding: {} }

    if (previous && hasSameCheckout) {
      const hasSameInventory = JSON.stringify(previous.inventory) === JSON.stringify(inventory)
      const hasAllReports = acceptedCount === inventory.lots.length

      if (hasSameInventory && hasAllReports && JSON.stringify(previous.baseline) === JSON.stringify(baseline)) {
        drafts = previous.drafts
        questionProgress = previous.questionProgress ?? questionProgress
      }

    }

    const build: BuildCheckpointType = {
      commandId,
      buildId: previous?.buildId ?? crypto.randomUUID(),
      parentSessionId: session.id,
      checkout: project.checkout,
      parentModel,
      workerModel,
      inventory,
      reports,
      assigned: {},
      rejectedAttempts: {},
      drafts,
      questionProgress,
      baseline
    }

    await projectStorage.saveState(project, "build", build)
    return { lots: inventory.lots.length, accepted: acceptedCount, existingDrafts: Object.keys(drafts) }
  }

  async advance(request: WorkRequestType, parentModel?: ModelRef) {

    if (this.publishedUpdate) return this.publishedUpdate.advance(request)

    const project = this.grant.project
    const build = await projectStorage.readState<BuildCheckpointType>(project, "build")

    if (build?.commandId !== this.grant.commandId || build.completed) throw new Error("This build command is no longer active.")

    if (parentModel) build.parentModel = parentModel

    switch (request.action) {
      case "next": return this.issueReadingAssignments(build)
      case "bind": return this.bindExplorerToLot(build, request)
    }

    if (!build.inventory.lots.length || build.inventory.lots.some(lot => !build.reports[lot.lotId])) throw new Error("Incomplete build: empty inventory or outstanding reports. Checkpoint retained.")

    switch (request.action) {
      case "reports": return this.listReportSubjects(build, request.offset)
      case "report": return build.reports[request.lotId]?.findings ?? "No accepted report."
      case "drafted": return build.drafts[request.notePath]?.slice(request.offset, request.offset + 16000) ?? "No staged draft."
      case "draft":
        build.drafts[request.notePath] = referenceDrafts.renderSubjectDraft(request, "build-memory")
        await projectStorage.saveState(project, "build", build)
        return `Drafted ${request.notePath}.`
      case "answers":
      case "classify":
      case "pending":
      case "finish": return this.reconcileBusinessQuestions(request, build)
      default: throw new Error("Unknown build action.")
    }

  }

  async findExplorerAccess(child: SessionInfo, message?: SessionMessageUser) {
    const build = await projectStorage.readState<BuildCheckpointType>(this.grant.project, "build")

    if (build?.commandId !== this.grant.commandId || build.completed) return

    if (!this.isExplorerForBuild(child, build, this.grant.session.location.directory)) return

    for (const lot of build.inventory.lots) {
      const assignment = build.assigned[lot.lotId]

      if (!assignment) continue

      if (assignment.childSessionId && assignment.childSessionId !== child.id) continue

      if (!message?.text.includes(assignment.marker)) continue

      const files = lot.paths.map((sourcePath, index) => ({ fileNumber: index + 1, absolutePath: path.join(build.checkout, sourcePath) }))
      const previousRejection = build.rejectedAttempts[lot.lotId]?.at(-1)?.reason
      const instructions = `${explorerBrief}\n${JSON.stringify({ lotId: lot.lotId, map: build.inventory.map, byteBudget: build.inventory.byteBudget, files, previousRejection })}`
      return { checkout: build.checkout, directory: child.location.directory, paths: new Set(lot.paths), lotId: lot.lotId, marker: assignment.marker, instructions }
    }

    return undefined
  }

  async submitExplorerReport(access: ExplorerAccessType, submission: ExplorerSubmissionType) {
    const project = this.grant.project
    const build = await projectStorage.readState<BuildCheckpointType>(project, "build")
    const { child, model, messageId, report } = submission

    if (build?.commandId !== this.grant.commandId || build.completed || !this.isExplorerForBuild(child, build, access.directory)) throw new Error("No active build for this explorer.")

    const assignment = build.assigned[access.lotId]

    if (assignment?.marker !== access.marker || (assignment.childSessionId && assignment.childSessionId !== child.id)) throw new Error("This explorer does not own the current assignment.")

    const receipt = `Lot ${access.lotId} accepted.`

    if (build.reports[access.lotId]?.childSessionId === child.id) return receipt

    assignment.childSessionId = child.id
    const lot = { lotId: access.lotId, paths: [...access.paths] }

    try {
      const evidence = explorerReportReader.readEvidence(report, lot)
      const unreadPackages = this.packagesLeftUnread(evidence.coverage)

      if (unreadPackages.length) throw new Error(`No reading reported for ${unreadPackages.join(", ")}.`)

      build.reports[lot.lotId] = { buildId: build.buildId, parentSessionId: build.parentSessionId, childSessionId: child.id, model, messageId, ...evidence }
    } catch (error) {
      assignment.rejectionReason = error instanceof Error ? error.message : "Invalid report."
      await projectStorage.saveState(project, "build", build)
      return `Lot ${lot.lotId} not accepted: ${assignment.rejectionReason}`
    }

    await projectStorage.saveState(project, "build", build)
    return receipt
  }

  async requireOwnedRead(assignment: ExplorerAccessType, requestedPath: string) {
    const absolutePath = path.resolve(assignment.directory, requestedPath)
    const sourcePath = path.relative(assignment.checkout, absolutePath)

    if (!assignment.paths.has(sourcePath) || await realpath(absolutePath) !== absolutePath) throw new Error("This explorer can read only the regular files assigned to its lot.")

  }

  private async hasPublishedCoverage() {
    const project = this.grant.project
    const coverage = await projectStorage.readNote(project, "core/exploration-coverage.md")
    const coreIndex = await projectStorage.readNote(project, "core/index.md")

    if (coverage === null) {

      if (coreIndex?.includes("](exploration-coverage.md)")) throw new Error("The core index links to missing exploration coverage. Restore the complete Markdown directory before building.")

      return false
    }

    if (projectNotes.header(coverage).type !== "coverage" || !coreIndex || projectNotes.header(coreIndex).type !== "index") {
      throw new Error("Exploration coverage is present without a valid published core. Restore the complete Markdown directory before building.")
    }

    return true
  }

  private async reconcileBusinessQuestions(request: QuestionReviewRequestType, buildTarget: BuildCheckpointType) {
    const progress = buildTarget.questionProgress ??= { questionsByLegacyLot: {}, answersByFinding: {} }
    const questions = new BusinessQuestions(buildTarget.reports, progress)
    const remaining = await questions.reconcile(request, this.grant.project, new Map(Object.entries(buildTarget.drafts)))

    if (!remaining) {
      await projectStorage.saveState(this.grant.project, "build", buildTarget)
      return "Question coverage saved."
    }

    if (request.action !== "finish" || remaining.remainingLegacyLots || remaining.remainingQuestions) return remaining

    return this.publishReference(buildTarget, [...new Set([...(request.questions ?? []), ...remaining.unresolved])])
  }

  private async readParentModelFromAgentOrDefault(session: SessionInfo) {
    const location = session.location
    const { data: parentAgent } = await this.context.agent.get({ agentID: session.agent ?? "build", location })

    if (parentAgent.model) return parentAgent.model

    const { data: defaultModel } = await this.context.model.default({ location })

    if (!defaultModel) return null

    return { providerID: defaultModel.providerID, id: defaultModel.id }
  }

  private async issueReadingAssignments(buildTarget: BuildCheckpointType) {
    await this.releaseFinishedExplorersIn(buildTarget)
    const availableSlots = this.maximumConcurrentExplorers - Object.keys(buildTarget.assigned).length
    const eligibleLots = []

    for (const lot of buildTarget.inventory.lots) {

      if (buildTarget.reports[lot.lotId] || buildTarget.assigned[lot.lotId]) continue

      const rejectedCount = buildTarget.rejectedAttempts[lot.lotId]?.length ?? 0

      if (rejectedCount < this.maximumAttemptsPerLot) eligibleLots.push({ lot, rejectedCount })

    }

    const assignments = []

    for (const { lot, rejectedCount } of eligibleLots.slice(0, Math.max(0, availableSlots))) {
      const marker = `InMemoria assignment ${buildTarget.commandId}/${lot.lotId}/${rejectedCount + 1}.`
      buildTarget.assigned[lot.lotId] = { marker }
      assignments.push({ lotId: lot.lotId, prompt: `${marker} Follow your private assignment instructions. Return only a short status.` })
    }

    await projectStorage.saveState(this.grant.project, "build", buildTarget)
    const inFlight = Object.keys(buildTarget.assigned)

    if (inFlight.length) return { assignments, inFlight, ready: false }

    const blockedLots = []

    for (const [lotId, rejectedAttempts] of Object.entries(buildTarget.rejectedAttempts)) {

      if (rejectedAttempts.length < this.maximumAttemptsPerLot) continue

      blockedLots.push({ lotId, reason: rejectedAttempts.at(-1)?.reason })
    }

    if (blockedLots.length) return { assignments, inFlight, ready: false, blockedLots }

    return { assignments, inFlight, ready: true }
  }

  private async findAssignedExplorer(build: BuildCheckpointType, request: ChildReportRequestType) {
    const assignment = build.assigned[request.lotId]

    if (!assignment || !/^ses_[\w-]+$/.test(request.childSessionId)) throw new Error("Expected an issued lot and a child session ID.")

    const child = await this.context.session.get({ sessionID: request.childSessionId })

    if (!this.isExplorerForBuild(child, build, this.grant.session.location.directory)) throw new Error("Explorer session does not belong to this assignment's parent and checkout.")

    return { assignment, child }
  }

  private async bindExplorerToLot(buildTarget: BuildCheckpointType, request: ChildReportRequestType) {

    if (buildTarget.reports[request.lotId]?.childSessionId === request.childSessionId) return "Report already accepted."

    const { assignment, child } = await this.findAssignedExplorer(buildTarget, request)

    if (assignment.childSessionId && assignment.childSessionId !== child.id) throw new Error("Lot already bound to another child.")

    assignment.childSessionId = child.id
    await projectStorage.saveState(this.grant.project, "build", buildTarget)
    return `Bound ${request.lotId}.`
  }

  private async releaseFinishedExplorersIn(buildTarget: BuildCheckpointType) {

    for (const [lotId, assignment] of Object.entries(buildTarget.assigned)) {

      if (!assignment.childSessionId) continue

      const child = await this.context.session.get({ sessionID: assignment.childSessionId })

      if (!child.outcome) continue

      if (!buildTarget.reports[lotId]) {
        const attempts = buildTarget.rejectedAttempts[lotId] ?? []
        const reason = assignment.rejectionReason ?? `Explorer ${child.outcome} without a saved report.`
        attempts.push({ childSessionId: child.id, reason })
        buildTarget.rejectedAttempts[lotId] = attempts
      }

      delete buildTarget.assigned[lotId]
    }

  }

  private packagesLeftUnread(coverage: ExplorerCoverageType[]) {
    const representedPackages = new Set<string>()
    const packagesWithReading = new Set<string>()

    for (const entry of coverage) {
      const packageName = this.packageForSource(entry.path)
      representedPackages.add(packageName)

      if (entry.status !== "unread") packagesWithReading.add(packageName)

    }

    const unreadPackages = []

    for (const packageName of representedPackages) {

      if (!packagesWithReading.has(packageName)) unreadPackages.push(packageName)

    }

    return unreadPackages
  }

  private packageForSource(sourcePath: string) {
    const [topLevelFolder, secondSegment, thirdSegment] = sourcePath.split("/")

    if (!topLevelFolder || !secondSegment) return "(root)"

    if (thirdSegment && ["packages", "apps", "services"].includes(topLevelFolder)) return `${topLevelFolder}/${secondSegment}`

    return topLevelFolder
  }

  private async publishReference(build: BuildCheckpointType, questions: string[]) {
    const project = this.grant.project
    const edits = new Map(Object.entries(build.drafts))
    const draftTypes = new Set<string>()

    for (const markdown of edits.values()) {
      draftTypes.add(projectNotes.header(markdown).type)
    }

    const hasBusinessReference = draftTypes.has("business") || draftTypes.has("overview")
    const hasTechnicalReference = draftTypes.has("feature") || draftTypes.has("architecture") || draftTypes.has("technical")

    if (!hasBusinessReference || !hasTechnicalReference) throw new Error("Draft both business and technical reference notes before publishing.")

    if (!projectNotes.findProjectMapPath(edits)) throw new Error("Draft a source-backed Project map before publishing.")

    await referenceDrafts.requireUnchanged(project, build.baseline, [...edits.keys(), "core/exploration-coverage.md"])
    const coverageByStatus: Record<ExplorerCoverageType["status"], ExplorerCoverageType[]> = {
      examined: [], partial: [], unread: []
    }

    for (const acceptedReport of Object.values(build.reports)) {
      this.collectCoverageByStatusInto(acceptedReport.coverage, coverageByStatus)
    }

    const counts: Record<string, number> = { retained: build.inventory.retained, excluded: build.inventory.exclusions.length }
    const sections = [`Retained: ${counts.retained}. Excluded: ${counts.excluded}.`, "## Exclusions"]

    for (const exclusion of build.inventory.exclusions) {
      sections.push(`- \`${exclusion.path}\`: ${exclusion.reason}`)
    }

    const publicationOrder: ExplorerCoverageType["status"][] = ["examined", "partial", "unread"]

    for (const status of publicationOrder) {
      const entries = coverageByStatus[status]
      counts[status] = entries.length
      sections.push(`## ${status} (${entries.length})`)

      for (const entry of entries) {
        sections.push(`- \`${entry.path}\` ${entry.detail}`)
      }

    }

    sections.push("## Unresolved business questions")

    for (const question of questions) {
      sections.push(question)
    }
    edits.set("core/exploration-coverage.md", projectNotes.render({ type: "coverage", title: "Initial exploration coverage", summary: "See which working-copy sources support this reference and which questions remain open." }, sections.join("\n\n")))
    const changes = await projectNotes.prepareNoteChanges(project, edits)
    await memoryPublication.publish(project, { changes, checkpointName: "build", checkpoint: { ...build, drafts: {}, completed: true, businessQuestionsReviewed: true } })
    return { done: true, counts, root: "core/index.md", coverage: "core/exploration-coverage.md", changed: changes.map(([notePath]) => notePath) }
  }

  private isExplorerForBuild(child: SessionInfo, build: BuildCheckpointType, expectedDirectory: string) {
    return child.parentID === build.parentSessionId
      && child.agent === "explore"
      && child.projectID === this.grant.session.projectID
      && child.location.directory === expectedDirectory
  }

  private listReportSubjects(build: BuildCheckpointType, pageOffset: number) {
    const reportPage = Object.entries(build.reports).slice(pageOffset, pageOffset + 25)
    const lotSummaries = []

    for (const [lotId, acceptedReport] of reportPage) {
      const subjects = new Set<string>()
      const businessQuestions = []

      for (const [index, finding] of acceptedReport.findings.entries()) {
        subjects.add(finding.subject)

        if (finding.businessQuestion) businessQuestions.push({ findingId: `${lotId}:${index + 1}`, question: finding.businessQuestion })

      }

      lotSummaries.push({ lotId, subjects: [...subjects], businessQuestions })
    }

    return lotSummaries
  }

  private collectCoverageByStatusInto(
    coverage: ExplorerCoverageType[],
    coverageByStatusAccumulator: Record<ExplorerCoverageType["status"], ExplorerCoverageType[]>
  ) {

    for (const entry of coverage) {

      if (entry.status === "examined" || entry.status === "partial" || entry.status === "unread") {
        coverageByStatusAccumulator[entry.status].push(entry)
      }

    }

  }
}

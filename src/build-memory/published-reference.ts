import path from "node:path"
import { referenceDrafts } from "../memory/drafts.ts"
import { projectNotes } from "../memory/notes.ts"
import { projectStorage } from "../memory/storage.ts"
import { projectCheckout } from "../project/checkout.ts"
import type { CommandGrantType, ExplorerFindingType, WorkRequestType } from "../types/project.ts"
import { projectMap } from "./project-map.ts"

type RetainedBuildType = {
  checkout: string
  inventory: { byteBudget: number }
  reports: Record<string, { findings: ExplorerFindingType[] }>
}

export class PublishedReferenceUpdate {
  private readonly currentPaths = new Set<string>()
  private readonly currentLots = new Set<string>()
  private reports: RetainedBuildType["reports"] = {}
  private baseline: Record<string, string> = {}
  private readonly drafts = new Map<string, string>()

  constructor(private readonly grant: CommandGrantType, private readonly requireSourceRead: (absolutePath: string) => Promise<void>) {}

  async begin(previous: RetainedBuildType | null) {
    const project = this.grant.project
    const mapPath = projectMap.findNotePath(await projectStorage.listNotes(project, "core"))

    if (mapPath) return { done: true, mapPath, message: "The published reference already has a project map." }

    const matchingBuild = previous?.checkout === project.checkout ? previous : null
    this.reports = matchingBuild?.reports ?? {}
    const inventory = await projectCheckout.inventory(project, matchingBuild?.inventory.byteBudget ?? 96000)

    for (const lot of inventory.lots) {
      this.currentLots.add(lot.lotId)

      for (const sourcePath of lot.paths) {
        this.currentPaths.add(sourcePath)
      }

    }

    this.baseline = await referenceDrafts.readNoteFingerprints(project)
    await projectStorage.saveState(project, "reference-update", { commandId: this.grant.commandId })
    return { publishedReference: true, folders: inventory.map, files: this.currentPaths.size, retainedReports: Object.keys(this.reports).length }
  }

  async advance(request: WorkRequestType) {
    const activeUpdate = await projectStorage.readState<{ commandId: string }>(this.grant.project, "reference-update")

    if (activeUpdate?.commandId !== this.grant.commandId) throw new Error("This reference update is no longer active.")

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
      case "source":

        if (!this.currentPaths.has(request.sourcePath)) throw new Error("Source is outside the current eligible inventory.")

        await this.requireSourceRead(path.join(this.grant.project.checkout, request.sourcePath))
        return projectCheckout.readInventorySource(this.grant.project, request.sourcePath, request.offset)
      case "draft": {
        const markdown = referenceDrafts.renderSubjectDraft(request, "build-memory")

        if (!projectMap.hasAnnotatedTree(markdown)) throw new Error("Include the annotated ASCII tree in the Project map section.")

        this.drafts.clear()
        this.drafts.set(request.notePath, markdown)
        return `Drafted ${request.notePath}.`
      }
      case "finish": return this.publishMap()
      default: throw new Error("Unsupported published reference update action.")
    }

  }

  private async publishMap() {
    const project = this.grant.project
    const mapPath = projectMap.findNotePath(this.drafts)

    if (!mapPath) throw new Error("Draft the missing project map before publishing.")

    await referenceDrafts.requireUnchanged(project, this.baseline, [mapPath])
    const changes = await projectNotes.prepareNoteChanges(project, this.drafts)
    await projectStorage.publish(project, { changes, checkpointName: "reference-update", checkpoint: { mapPath } })
    return { done: true, mapPath, changed: changes.map(([notePath]) => notePath) }
  }
}

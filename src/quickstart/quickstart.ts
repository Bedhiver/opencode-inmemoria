import path from "node:path"
import { projectNotes } from "../memory/notes.ts"
import { projectStorage } from "../memory/storage.ts"
import { memoryPublication } from "../memory/publication.ts"
import { projectCheckout } from "../project/checkout.ts"
import type { ProjectHomeType, WorkRequestType } from "../types/project.ts"

type SourceExcerptType = { sourcePath: string; text: string; partial: boolean }

export class Quickstart {
  private readonly overviewPath = "core/overview.md"
  private readonly sourceByteBudget = 10000
  private readonly maximumExcerptBytes = 2000
  private readonly maximumSources = 6
  private readonly maximumStarterFileBytes = 1024 * 1024
  private excerpts: SourceExcerptType[] = []

  constructor(private readonly project: ProjectHomeType, private readonly requireSourceRead: (absolutePath: string) => Promise<void>) {}

  async begin() {
    const existingNote = await this.findExistingOrientationPath()

    if (existingNote) return { done: true, notePath: existingNote, message: "Project orientation already exists." }

    return { notePath: this.overviewPath }
  }

  async advance(request: WorkRequestType) {

    switch (request.action) {
      case "next": return this.readStarterSources()
      case "draft": return this.publishOverview(request)
      default: throw new Error("Quickstart accepts only next and draft.")
    }

  }

  private async findExistingOrientationPath() {

    for (const notePath of [this.overviewPath, "core/exploration-coverage.md"]) {

      if (await projectStorage.readNote(this.project, notePath) !== null) return notePath

    }

    const coreNotes = await projectStorage.listNotes(this.project, "core")

    for (const [notePath, markdown] of coreNotes) {

      if (projectNotes.isCoreSubjectPath(notePath) && projectNotes.header(markdown).type === "overview") return notePath

    }

    return projectNotes.findProjectMapPath(coreNotes)
  }

  private async readStarterSources() {

    if (this.excerpts.length) return "The selected excerpts were already supplied. Draft the overview from those excerpts."

    const paths = await projectCheckout.listCandidatePaths(this.project)
    const candidates = this.selectStarterPaths(paths)
    const excerpts: SourceExcerptType[] = []
    let remainingBytes = this.sourceByteBudget

    for (const sourcePath of candidates) {

      if (remainingBytes <= 0 || excerpts.length === this.maximumSources) break

      const excerpt = await this.readStarterExcerpt(sourcePath, Math.min(remainingBytes, this.maximumExcerptBytes))

      if (!excerpt) continue

      excerpts.push(excerpt)
      remainingBytes -= Buffer.byteLength(excerpt.text)
    }

    if (!excerpts.length) return { done: true, message: "No readable starter sources in the selection. No note was created." }

    this.excerpts = excerpts
    return { excerpts }
  }

  private async readStarterExcerpt(sourcePath: string, byteLimit: number) {
    await this.requireSourceRead(path.join(this.project.checkout, sourcePath))
    const page = await projectCheckout.readCandidateSource(this.project, sourcePath, { offset: 0, maximumFileBytes: this.maximumStarterFileBytes })

    if ("reason" in page) return

    const bytes = Buffer.from(page.text)
    const partial = bytes.length > byteLimit || page.next !== null
    const text = bytes.length > byteLimit ? new TextDecoder().decode(bytes.subarray(0, byteLimit), { stream: true }) : page.text

    if (!text.trim()) return

    return { sourcePath, text, partial }
  }

  private selectStarterPaths(paths: string[]) {
    const ranked = paths.map(sourcePath => ({
      sourcePath, priority: this.orientationPriority(sourcePath), depth: sourcePath.split("/").length
    }))
    ranked.sort((first, second) => first.priority - second.priority || first.depth - second.depth || first.sourcePath.localeCompare(second.sourcePath))
    // Leave room to skip empty, binary or unavailable candidates without scanning file contents across the project.
    return ranked.slice(0, this.maximumSources * 3).map(candidate => candidate.sourcePath)
  }

  private orientationPriority(sourcePath: string) {
    const name = path.basename(sourcePath)
    const isRootFile = name === sourcePath
    const isReadme = /^readme(?:\.(?:md|rst|txt|adoc))?$/i.test(name)
    const isManifest = /^(?:package\.json|pyproject\.toml|cargo\.toml|go\.mod|pom\.xml|composer\.json|mix\.exs|build\.gradle(?:\.kts)?|[^/]+\.csproj)$/i.test(name)

    if (isRootFile && isReadme) return 0

    if (isRootFile && isManifest) return 1

    if (/(?:^|\/)(?:tests?|__tests__|fixtures|examples|vendor)\//i.test(sourcePath)) return 8

    if (/^(?:main|index|app|application|server|program|__main__|lib)\.(?:[cm]?[jt]sx?|py|go|rs|java|kt|cs|rb|php|swift|ex|c|cpp|html|vue)$/i.test(name)) return 2

    if (isReadme || isManifest) return 3

    if (/\.(?:[cm]?[jt]sx?|py|go|rs|java|kt|cs|rb|php|swift|ex|c|cpp|scala|sql|vue|sh)$/i.test(name)) return 4

    if (/\.(?:md|rst|adoc|txt)$/i.test(name)) return 5

    return 9
  }

  private async publishOverview(request: Extract<WorkRequestType, { action: "draft" }>) {

    if (request.notePath !== this.overviewPath || request.type !== "overview" || !this.excerpts.length) throw new Error("Read the starter sources, then draft core/overview.md with type overview.")

    if (!projectNotes.hasProjectMap(request.body)) throw new Error("Include a short annotated ASCII tree under ## Project map.")

    const existingNote = await this.findExistingOrientationPath()

    if (existingNote) return { done: true, notePath: existingNote, message: "An orientation note was published meanwhile. No note was replaced." }

    const sourceList = this.excerpts.map(excerpt => `- \`${excerpt.sourcePath}\`${excerpt.partial ? " (excerpt)" : ""}`)
    const scope = "Quickstart used only the sources below. Other files and workflows were not examined."
    const markdown = projectNotes.render({ type: "overview", title: request.title, summary: request.summary, question: request.question },
      `${request.body}\n\n## Sources examined by quickstart\n\n${scope}\n\n${sourceList.join("\n")}`)
    const changes = await projectNotes.prepareNoteChanges(this.project, [[this.overviewPath, markdown]])
    await memoryPublication.publish(this.project, { changes, checkpointName: "quickstart", checkpoint: { notePath: this.overviewPath } })
    return { done: true, notePath: this.overviewPath }
  }
}

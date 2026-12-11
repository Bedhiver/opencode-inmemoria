import path from "node:path/posix"
import { YAML } from "bun"
import { omitCredentials } from "../privacy.ts"
import { projectStorage } from "./storage.ts"
import type { NoteChangeType, NoteHeaderType, ProjectHomeType } from "../types/project.ts"

type SearchRequestType = { query: string; history?: boolean; offset: number }

const scopes: Record<string, [string, string]> = {
  ".": ["Project memory", "Start with current project knowledge, then follow a change or its source session."],
  core: ["Current project reference", "Find the project's business rules, vocabulary and implementation evidence."],
  initiatives: ["Initiatives", "Follow the scope, decisions and progress of changes discussed across sessions."],
  "initiatives/archives": ["Archived initiatives", "Read the history of changes that are no longer being pursued."],
  memories: ["Remembered sessions", "Find dated accounts of discussions, corrections and completed work."]
}

class ProjectNotes {
  private readonly markdownNoteLinkDestination = /\]\(([^()\s#]+\.md)(#[^()\s]*)?\)/g

  render(header: NoteHeaderType, body: string) {

    for (const requiredText of [header.type, header.title, header.summary, body]) {

      if (typeof requiredText !== "string" || requiredText.trim().length === 0) {
        throw new Error("Each note needs a type, title, summary and body.")
      }

    }

    const safeHeader = JSON.parse(JSON.stringify(header, (_key, value) => typeof value === "string" ? omitCredentials(value) : value))
    return `---\n${YAML.stringify(safeHeader, null, 2).trimEnd()}\n---\n\n${omitCredentials(body.trim())}\n`
  }

  header(markdown: string): NoteHeaderType {
    const frontMatter = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(markdown)

    if (!frontMatter?.[1]) throw new Error("Existing note lacks the required Markdown header.")

    const header = YAML.parse(frontMatter[1])

    if (!header || typeof header !== "object" || !("title" in header) || typeof header.title !== "string" || !("type" in header) || typeof header.type !== "string" || !("summary" in header) || typeof header.summary !== "string") throw new Error("Invalid memory note header.")

    return header as NoteHeaderType
  }

  isActiveInitiativePath(notePath: string) {

    if (notePath === "initiatives/index.md") return false

    return /^initiatives\/[\w-]+\.md$/.test(notePath)
  }

  isCoreSubjectPath(notePath: string) {

    if (notePath.endsWith("/index.md") || notePath === "core/exploration-coverage.md") return false

    return /^core\/(?:[\w-]+\/)*[\w-]+\.md$/.test(notePath)
  }

  hasProjectMap(markdown: string) {
    const tree = /^## Project map\r?\n\s*```(?:text|plaintext)?\r?\n([\s\S]*?)^```\s*$/m.exec(markdown)?.[1]
    return Boolean(tree && /^[ |]*(?:\|-- |`-- )\S/m.test(tree))
  }

  findProjectMapPath(notes: Map<string, string>) {

    for (const notePath of [...notes.keys()].sort()) {

      if (this.isCoreSubjectPath(notePath) && this.hasProjectMap(notes.get(notePath) ?? "")) return notePath

    }

    return undefined
  }

  async prepareProjectMapIndexChange(project: ProjectHomeType, mapPath: string): Promise<NoteChangeType | undefined> {
    const rootIndex = await projectStorage.readNote(project, "index.md")
    const firstEntry = rootIndex?.match(/^## Where to look\r?\n\s*(.+)$/m)?.[1]?.trimEnd()

    if (firstEntry === this.projectMapEntry(mapPath)) return

    const notes = await projectStorage.listNotes(project)
    const scope = this.describeFolderScope(".", new Map())
    const markdown = this.renderFolderIndex(".", notes, { ...scope, title: `${project.displayName}: ${scope.title}` })
    return ["index.md", markdown]
  }

  bodyWithoutHeader(markdown: string) {
    return markdown.replace(/^---\r?\n.*?\r?\n---\r?\n/s, "")
  }

  requireRemovableCorePath(notePath: string) {

    if (!this.isCoreSubjectPath(notePath)) throw new Error("Only core subject notes can be removed.")

  }

  async prepareNoteChanges(project: ProjectHomeType, edits: Iterable<NoteChangeType>, archives: string[] = []) {
    const original = await projectStorage.listNotes(project)
    const revised = new Map(original)
    const removedSubjects = new Set<string>()

    for (const [notePath, markdown] of edits) {

      if (markdown !== null) {
        revised.set(notePath, this.preserveNavigationQuestion(original.get(notePath), markdown))
        continue
      }

      this.requireRemovableCorePath(notePath)

      if (!revised.delete(notePath)) throw new Error(`No core note to remove at ${notePath}.`)

      removedSubjects.add(notePath)
    }

    if (removedSubjects.size) this.unlinkRemovedSubjectsIn(removedSubjects, revised)

    for (const initiativePath of archives) this.archiveInitiativeIn(initiativePath, revised)

    this.indexFoldersIn(revised, project.displayName)
    this.requireExistingNoteLinks(revised)
    const changed: NoteChangeType[] = []

    for (const [notePath, markdown] of revised) {

      if (original.get(notePath) !== markdown) changed.push([notePath, markdown])

    }

    for (const notePath of original.keys()) {

      if (!revised.has(notePath)) changed.push([notePath, null])

    }

    return changed
  }

  async search(project: ProjectHomeType, request: SearchRequestType) {
    const categories = request.history ? ["memories"] : ["core", "initiatives"]
    const terms = request.query.toLowerCase().match(/\S+/g) ?? []
    const matches = []

    for (const category of categories) {
      const notes = await projectStorage.listNotes(project, category)

      for (const [notePath, markdown] of notes) {
        const score = this.countMatchingTerms(markdown.toLowerCase(), terms)

        if (score === 0) continue

        const header = this.header(markdown)
        const passage = this.findFirstMatchingPassage(markdown, terms)
        matches.push({ notePath, title: header.title, summary: header.summary, passage, score })
      }

    }

    matches.sort((firstMatch, secondMatch) => {

      if (firstMatch.score !== secondMatch.score) return secondMatch.score - firstMatch.score

      return firstMatch.notePath.localeCompare(secondMatch.notePath)
    })

    return matches.slice(request.offset, request.offset + 20)
  }

  private unlinkRemovedSubjectsIn(removedSubjects: Set<string>, notesTarget: Map<string, string>) {

    for (const [notePath, markdown] of notesTarget) {
      const revisedMarkdown = markdown.replace(/\[((?:\\.|[^[\]\\\n])*)\]\(([^()\s#]+\.md)(?:#[^()\s]*)?\)/g, (link, label, reference) => {
        const targetPath = path.join(path.dirname(notePath), reference)
        return removedSubjects.has(targetPath) ? label : link
      })
      notesTarget.set(notePath, revisedMarkdown)
    }

  }

  private archiveInitiativeIn(initiativePath: string, notesTarget: Map<string, string>) {

    if (!this.isActiveInitiativePath(initiativePath) || !notesTarget.has(initiativePath)) throw new Error("Expected an existing active initiative.")

    const archivedPath = `initiatives/archives/${path.basename(initiativePath)}`

    if (notesTarget.has(archivedPath)) throw new Error("Archive destination already exists.")

    const entries = [...notesTarget]
    notesTarget.delete(initiativePath)

    for (const [sourcePath, markdown] of entries) {
      const destination = sourcePath === initiativePath ? archivedPath : sourcePath
      const repaired = markdown.replace(this.markdownNoteLinkDestination, (link, reference, anchor) => {
        const previousTargetPath = path.join(path.dirname(sourcePath), reference)

        if (destination === sourcePath && previousTargetPath !== initiativePath) return link

        const newTargetPath = previousTargetPath === initiativePath ? archivedPath : previousTargetPath
        const newReference = path.relative(path.dirname(destination), newTargetPath)
        return `](${newReference}${anchor ?? ""})`
      })
      notesTarget.set(destination, repaired)
    }

  }

  private indexFoldersIn(notesTarget: Map<string, string>, displayName: string) {
    const folders = new Set(Object.keys(scopes))
    const coreAreaExamples = this.buildExampleSummariesByCoreArea(notesTarget)

    for (const notePath of notesTarget.keys()) {
      let folder = path.dirname(notePath)

      while (!folders.has(folder)) {
        folders.add(folder)
        folder = path.dirname(folder)
      }

    }

    const foldersWithChildrenFirst = [...folders].sort((firstFolder, secondFolder) => secondFolder.length - firstFolder.length)

    for (const folder of foldersWithChildrenFirst) {
      const scope = this.describeFolderScope(folder, coreAreaExamples)
      const title = folder === "." ? `${displayName}: ${scope.title}` : scope.title
      const indexMarkdown = this.renderFolderIndex(folder, notesTarget, { title, summary: scope.summary })
      notesTarget.set(path.join(folder, "index.md"), indexMarkdown)
    }

  }

  private renderFolderIndex(folder: string, notes: Map<string, string>, scope: { title: string; summary: string }) {
    const entries = this.buildNavigationEntries(folder, notes)
    const navigation = entries.length ? entries.join("\n") : "No notes yet."
    const body = `# ${scope.title}\n\n## Scope\n\n${scope.summary}\n\n## Where to look\n\n${navigation}`
    return this.render({ type: "index", ...scope }, body)
  }

  private projectMapEntry(mapPath: string) {
    return `- [Project map](${mapPath}#project-map)`
  }

  private buildExampleSummariesByCoreArea(notes: Map<string, string>) {
    const examples = new Map<string, string>()

    for (const [notePath, markdown] of [...notes].sort(([first], [second]) => first.localeCompare(second))) {
      const [rootFolder, area, subject] = notePath.split("/")

      if (rootFolder !== "core" || !subject || notePath.endsWith("/index.md")) continue

      const folder = `core/${area}`

      if (examples.has(folder)) continue

      const question = this.header(markdown).question

      if (question) examples.set(folder, `For example: ${question}`)

    }

    return examples
  }

  private buildNavigationEntries(folder: string, notes: Map<string, string>) {
    const entries = []

    if (folder === ".") {
      const mapPath = this.findProjectMapPath(notes)

      if (mapPath) entries.push(this.projectMapEntry(mapPath))

    }

    for (const [notePath, markdown] of [...notes].sort(([first], [second]) => first.localeCompare(second))) {
      const reference = path.relative(folder, notePath)

      if (reference === "index.md" || !/^(?:[\w-]+\.md|[\w-]+\/index\.md)$/.test(reference)) continue

      const { title, summary, question } = this.header(markdown)
      const linkLabel = question ?? title
      const escapedLabel = linkLabel.replaceAll("[", "\\[").replaceAll("]", "\\]")
      entries.push(`- [${escapedLabel}](${reference}): ${summary}`)
    }

    return entries
  }

  private requireExistingNoteLinks(notes: Map<string, string>) {

    for (const [sourcePath, markdown] of notes) {

      for (const match of markdown.matchAll(this.markdownNoteLinkDestination)) {
        const reference = match[1]

        if (!reference) continue

        const target = path.join(path.dirname(sourcePath), reference)

        if (!notes.has(target)) throw new Error(`Missing note link from ${sourcePath} to ${target}. Cite repository sources in backticks.`)

      }

    }

  }

  private countMatchingTerms(searchableText: string, terms: string[]) {
    let matchingTermCount = 0

    for (const term of terms) {

      if (searchableText.includes(term)) matchingTermCount++

    }

    return matchingTermCount
  }

  private findFirstMatchingPassage(markdown: string, terms: string[]) {

    for (const line of markdown.split("\n")) {

      if (line.startsWith("summary:")) continue

      const searchableLine = line.toLowerCase()

      for (const term of terms) {

        if (searchableLine.includes(term)) return line.slice(0, 400)

      }

    }

    return undefined
  }

  private preserveNavigationQuestion(previous: string | undefined, markdown: string) {

    if (!previous) return markdown

    const previousQuestion = this.header(previous).question

    if (!previousQuestion) return markdown

    const header = this.header(markdown)

    if (header.question) return markdown

    const body = this.bodyWithoutHeader(markdown)
    return this.render({ ...header, question: previousQuestion }, body)
  }

  private describeFolderScope(folder: string, exampleSummariesByFolder: Map<string, string>) {
    const configuredScope = scopes[folder]

    if (configuredScope) {
      const [title, summary] = configuredScope
      return { title, summary }
    }

    const title = path.basename(folder)
    const summary = exampleSummariesByFolder.get(folder) ?? `Find reference notes about ${title.replaceAll("-", " ")}.`
    return { title, summary }
  }
}

export const projectNotes = new ProjectNotes()

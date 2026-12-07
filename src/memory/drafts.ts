import { CryptoHasher } from "bun"
import { projectStorage } from "./storage.ts"
import { projectNotes } from "./notes.ts"
import type { ProjectHomeType, SubjectDraftType } from "../types/project.ts"

class ReferenceDrafts {
  async readNoteFingerprints(project: ProjectHomeType) {
    const notes = await projectStorage.listNotes(project)
    const fingerprintsByPath: Record<string, string> = {}

    for (const [notePath, markdown] of notes) {
      fingerprintsByPath[notePath] = this.fingerprintNote(markdown)
    }

    return fingerprintsByPath
  }

  renderSubjectDraft(request: SubjectDraftType, command: "remember" | "build-memory" | "review-changes") {
    const isCorePath = projectNotes.isCoreSubjectPath(request.notePath)
    const canDraftInitiative = command !== "build-memory" && projectNotes.isActiveInitiativePath(request.notePath)

    if (!isCorePath && !canDraftInitiative) throw new Error("Invalid subject path for this command.")

    if (isCorePath && !["business", "feature", "technical", "architecture", "convention", "legacy", "glossary", "overview", "coverage", "decision", "operation"].includes(request.type)) throw new Error("Expected a core note type.")

    if (canDraftInitiative && request.type !== "initiative") throw new Error("Expected an initiative note.")

    return projectNotes.render({ type: request.type, title: request.title, summary: request.summary, question: request.question, aliases: request.aliases }, request.body)
  }

  async requireUnchanged(project: ProjectHomeType, baseline: Record<string, string>, paths: string[]) {

    for (const notePath of paths) {
      const markdown = await projectStorage.readNote(project, notePath)

      const originalFingerprint = baseline[notePath] ?? null
      let currentFingerprint = markdown

      if (markdown !== null && markdown !== "") {
        currentFingerprint = this.fingerprintNote(markdown)
      }

      if (currentFingerprint !== originalFingerprint) throw new Error(`Concurrent change to ${notePath}. Restart the explicit command and merge the current note.`)

    }

  }

  private fingerprintNote(markdown: string) {
    return CryptoHasher.hash("sha256", markdown, "hex")
  }
}

export const referenceDrafts = new ReferenceDrafts()

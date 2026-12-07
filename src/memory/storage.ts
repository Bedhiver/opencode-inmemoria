import { file } from "bun"
import { lstat, mkdir, readdir } from "node:fs/promises"
import path from "node:path"
import lockfile from "proper-lockfile"
import writeAtomic from "write-file-atomic"
import { markdownHomes } from "./markdown-homes.ts"
import type { NoteChangeType, ProjectHomeType } from "../types/project.ts"

type PublicationType = { changes: NoteChangeType[]; checkpointName: string; checkpoint: object; markdownHome?: string }

class ProjectStorage {
  async resumePublicationAndApplyCommandChange<T>(project: ProjectHomeType, requireCurrentCommand: () => Promise<void>, applyCommandChange: () => Promise<T>) {
    await mkdir(project.commandStateDirectory, { recursive: true, mode: 0o700 })
    const release = await lockfile.lock(project.commandStateDirectory, { retries: { retries: 15, minTimeout: 40, maxTimeout: 500 } })

    try {
      await requireCurrentCommand()
      await markdownHomes.register(project)
      const journal = await this.readState<PublicationType>(project, "publication")

      if (journal) await this.publishJournaledChanges(project, journal)

      return await applyCommandChange()
    } finally {
      await release()
    }
  }

  async readState<T>(project: ProjectHomeType, name: string): Promise<T | null> {
    const text = await this.readOptionalText(path.join(project.commandStateDirectory, `${name}.json`))
    return text === null ? null : JSON.parse(text)
  }

  async saveState(project: ProjectHomeType, name: string, checkpoint: object) {
    await writeAtomic(path.join(project.commandStateDirectory, `${name}.json`), JSON.stringify(checkpoint), { mode: 0o600 })
  }

  async publish(project: ProjectHomeType, publication: PublicationType) {
    const journal = { ...publication, markdownHome: path.relative(project.storageDirectory, project.notesDirectory).split(path.sep).join("/") }
    await this.saveState(project, "publication", journal)
    await this.publishJournaledChanges(project, journal)
  }

  async requirePublished(project: ProjectHomeType) {
    const unfinished = await lstat(path.join(project.commandStateDirectory, "publication.json")).catch(error => {

      if (error.code === "ENOENT") return null

      throw error
    })

    if (unfinished) throw new Error("Publication is unfinished. Resume the explicit command before reading the updated notes.")

  }

  async readNote(project: ProjectHomeType, notePath: string) {
    this.requireNotePath(notePath)
    await this.requireSafePath(project.notesDirectory, notePath)
    return this.readOptionalText(path.join(project.notesDirectory, notePath))
  }

  async listNotes(project: ProjectHomeType, category = "") {
    const notes = new Map<string, string>()
    const folders = [category]

    while (folders.length) {
      const folder = folders.pop() ?? ""
      await this.requireSafePath(project.notesDirectory, folder)
      const entries = await readdir(path.join(project.notesDirectory, folder), { withFileTypes: true }).catch(error => {

        if (error.code === "ENOENT") return []

        throw error
      })

      for (const entry of entries) {
        const notePath = path.posix.join(folder, entry.name)

        if (entry.isSymbolicLink()) throw new Error("Linked memory paths are not supported.")

        if (entry.isDirectory()) folders.push(notePath)

        if (entry.isFile() && entry.name.endsWith(".md")) {
          await this.collectExistingNoteInto(project, notePath, notes)
        }

      }

    }

    return notes
  }

  private async publishJournaledChanges(project: ProjectHomeType, publication: PublicationType) {
    const originalHome = path.resolve(project.storageDirectory, publication.markdownHome ?? path.join("projects", project.projectKey))

    if (originalHome !== project.notesDirectory) throw new Error(`Resume the pending publication at its original Markdown home: ${originalHome}.`)

    for (const [notePath, markdown] of publication.changes) {
      this.requireNotePath(notePath)
      await this.requireSafePath(project.notesDirectory, notePath)
      const destination = path.join(project.notesDirectory, notePath)

      if (markdown === null) {
        await file(destination).delete().catch(error => {

          if (error.code !== "ENOENT") throw error

        })
        continue
      }

      await mkdir(path.dirname(destination), { recursive: true, mode: 0o700 })
      await writeAtomic(destination, markdown, { mode: 0o600 })
    }

    await this.saveState(project, publication.checkpointName, publication.checkpoint)
    await file(path.join(project.commandStateDirectory, "publication.json")).delete()
  }

  private requireNotePath(notePath: string) {

    if (!/^(?:index\.md|(?:core|initiatives|memories)\/(?:[a-zA-Z0-9_-]+\/)*[a-zA-Z0-9_-]+\.md)$/.test(notePath)) {
      throw new Error("Expected a project-relative Markdown note path.")
    }

  }

  private async requireSafePath(directory: string, relativePath: string) {
    let current = directory

    for (const segment of ["", ...relativePath.split("/")]) {
      current = path.join(current, segment)
      const status = await lstat(current).catch(error => {

        if (error.code === "ENOENT") return null

        throw error
      })

      if (!status) return

      if (status.isSymbolicLink()) throw new Error("Linked memory paths are not supported.")

    }

  }

  private async readOptionalText(filePath: string) {
    try {
      return await file(filePath).text()
    } catch (error) {

      if (error instanceof Error && "code" in error && error.code === "ENOENT") return null

      throw error
    }
  }

  private async collectExistingNoteInto(project: ProjectHomeType, notePath: string, notesAccumulator: Map<string, string>) {
    const markdown = await this.readNote(project, notePath)

    if (markdown !== null) notesAccumulator.set(notePath, markdown)

  }
}

export const projectStorage = new ProjectStorage()

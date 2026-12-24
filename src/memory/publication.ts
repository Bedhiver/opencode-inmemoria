import { mkdir } from "node:fs/promises"
import path from "node:path"
import lockfile from "proper-lockfile"
import { embeddings } from "../search/embeddings.ts"
import { passageIndex } from "../search/passage-index.ts"
import type { ProjectHomeType, PublicationType } from "../types/project.ts"
import { markdownHomes } from "./markdown-homes.ts"
import { projectStorage } from "./storage.ts"

class MemoryPublication {
  async resumePublicationAndApplyCommandChange<T>(project: ProjectHomeType, requireCurrentCommand: () => Promise<void>, applyCommandChange: () => Promise<T>) {
    const release = await this.lockProject(project)

    try {
      await requireCurrentCommand()
      await markdownHomes.register(project)
      const journal = await projectStorage.readState<PublicationType>(project, "publication")

      if (journal) {
        await this.publishAndIndex(project, journal)
        await requireCurrentCommand()
      }

      return await applyCommandChange()
    } finally {
      await release()
    }
  }

  async publish(project: ProjectHomeType, publication: PublicationType) {
    const journal = { ...publication, markdownHome: path.relative(project.storageDirectory, project.notesDirectory).split(path.sep).join("/") }
    await projectStorage.saveState(project, "publication", journal)
    await this.publishAndIndex(project, journal)
  }

  async reindex(project: ProjectHomeType, requireCurrentProject: () => Promise<void>) {
    const release = await this.lockProject(project)

    try {
      await requireCurrentProject()
      await projectStorage.requirePublished(project)
      const notes = await projectStorage.listNotes(project)

      if (notes.size) await embeddings.prepareModel(project.storageDirectory)

      return await passageIndex.refresh(project, notes)
    } finally {
      await release()
    }
  }

  private async lockProject(project: ProjectHomeType) {
    await mkdir(project.commandStateDirectory, { recursive: true, mode: 0o700 })
    return lockfile.lock(project.commandStateDirectory, { retries: { retries: 15, minTimeout: 40, maxTimeout: 500 } })
  }

  private async publishAndIndex(project: ProjectHomeType, journal: PublicationType) {
    await projectStorage.publishJournaledChanges(project, journal)

    if (!journal.changes.length) return

    try {
      await passageIndex.refresh(project, await projectStorage.listNotes(project))
    } catch (error) {
      console.warn("InMemoria published the notes. Run /inmemoria:reindex to retry semantic indexing.", error)
    }
  }
}

export const memoryPublication = new MemoryPublication()

import { env, file } from "bun"
import { lstat, readdir, realpath } from "node:fs/promises"
import { homedir } from "node:os"
import path from "node:path"
import lockfile from "proper-lockfile"
import writeAtomic from "write-file-atomic"
import type { MemoryOptionsType, ProjectHomeType } from "../types/project.ts"

class MarkdownHomes {
  async preferences(options: MemoryOptionsType) {
    const { displayName, memoryDirectory } = options

    if (options.markdownHome !== undefined) throw new Error("markdownHome selected a single project's notes. Use memoryDirectory for the vault containing both projects/ and runs/. See the README migration instructions.")

    if (displayName !== undefined && (typeof displayName !== "string" || !displayName.trim() || /\p{Cc}/u.test(displayName))) throw new Error("Expected a nonempty project displayName.")

    const storageDirectory = await this.resolveStorageDirectory(memoryDirectory)
    const defaultDirectory = memoryDirectory === undefined ? storageDirectory : await this.resolveStorageDirectory(undefined)

    if (await this.hasMemoryIndex(storageDirectory)) throw new Error("memoryDirectory points to one project's notes. Select the common vault root and move the notes and runs as described in the README.")

    await this.requireDirectoryPath(path.join(storageDirectory, "runs"))
    await this.requireDirectoryPath(path.join(storageDirectory, "projects"))
    return { displayName: displayName?.trim(), storageDirectory, defaultDirectory }
  }

  async readRegisteredHomes(storageDirectory: string): Promise<Map<string, string>> {
    const registryPath = path.join(storageDirectory, "runs", "markdown-homes.json")
    const status = await this.optionalStatus(registryPath)

    if (!status) return new Map()

    if (!status.isFile()) throw new Error(`Expected a regular memory registry at ${registryPath}.`)

    const storedHomes = await file(registryPath).json() as Record<string, unknown>
    const entries = Object.entries(storedHomes)
    const registeredHomes = new Map<string, string>()

    for (const [projectKey, storedHome] of entries) {

      if (typeof storedHome !== "string" || (!path.isAbsolute(storedHome) && !this.isProjectPath(storedHome))) throw new Error(`Invalid project directory in ${registryPath} for ${projectKey}.`)

      registeredHomes.set(projectKey, storedHome)
    }

    return registeredHomes
  }

  async select(project: ProjectHomeType, registeredHomes: Map<string, string>) {
    await this.requireDirectoryPath(project.commandStateDirectory)
    const previousHome = registeredHomes.get(project.projectKey)
    const destination = previousHome
      ? this.resolveRegisteredHome(project.storageDirectory, previousHome)
      : await this.findUnregisteredHome(project)
    this.requireSeparateHomes(project, destination, registeredHomes)
    await this.requireDirectoryPath(destination)

    if (project.checkout === destination || project.checkout.startsWith(destination + path.sep)) throw new Error("The Markdown directory cannot contain the source project.")

    const selectedProject = { ...project, notesDirectory: destination }
    const isRegisteredOrKeyBasedHome = Boolean(previousHome) || destination === project.notesDirectory
    await this.requireExpectedNotes(selectedProject, isRegisteredOrKeyBasedHome)
    return selectedProject
  }

  // Serialize claims by different project keys before either publishes its notes.
  async register(project: ProjectHomeType) {
    const relativeHome = path.relative(project.storageDirectory, project.notesDirectory).split(path.sep).join("/")
    const registeredHomes = await this.readRegisteredHomes(project.storageDirectory)

    if (registeredHomes.get(project.projectKey) === relativeHome) return

    const runsDirectory = path.dirname(project.commandStateDirectory)
    const registryPath = path.join(runsDirectory, "markdown-homes.json")
    const release = await lockfile.lock(runsDirectory, { lockfilePath: `${registryPath}.lock`, retries: { retries: 15, minTimeout: 40, maxTimeout: 500 } })

    try {
      const currentHomes = await this.readRegisteredHomes(project.storageDirectory)
      this.requireSeparateHomes(project, project.notesDirectory, currentHomes)
      const currentHome = currentHomes.get(project.projectKey)

      if (currentHome && this.resolveRegisteredHome(project.storageDirectory, currentHome) !== project.notesDirectory) throw new Error("The project's registered directory changed. Start the command again.")

      currentHomes.set(project.projectKey, relativeHome)
      await writeAtomic(registryPath, JSON.stringify(Object.fromEntries(currentHomes)), { mode: 0o600 })
    } finally {
      await release()
    }
  }

  private async resolveStorageDirectory(configuredDirectory: unknown) {
    let storageDirectory = path.resolve(env.XDG_DATA_HOME || path.join(homedir(), ".local/share"), "inmemoria")

    if (configuredDirectory !== undefined) {

      if (typeof configuredDirectory !== "string" || /\p{Cc}/u.test(configuredDirectory) || !(path.isAbsolute(configuredDirectory) || configuredDirectory.startsWith("~/"))) {
        throw new Error("memoryDirectory must be an absolute vault path or start with ~/; relative paths are not project destinations anymore.")
      }

      storageDirectory = configuredDirectory.startsWith("~/") ? path.join(homedir(), configuredDirectory.slice(2)) : path.resolve(configuredDirectory)
    }

    const ancestor = await this.findNearestExistingPath(storageDirectory)
    const canonicalDirectory = path.join(await realpath(ancestor), path.relative(ancestor, storageDirectory))

    if (canonicalDirectory.split(path.sep).includes(".git")) throw new Error("Choose a memoryDirectory outside Git metadata.")

    await this.requireDirectoryPath(canonicalDirectory)
    return canonicalDirectory
  }

  private async findUnregisteredHome(project: ProjectHomeType) {
    const folderName = project.displayName.replace(/[^\p{L}\p{N} _-]+/gu, "-").slice(0, 80).trim() || "Project"
    const readableHome = path.join(project.storageDirectory, "projects", folderName)
    const intermediateHome = path.join(project.storageDirectory, "markdown", folderName)
    // An existing key-based directory belongs to this identity, even when
    // another project happens to use the same display name.
    if (await this.optionalStatus(project.notesDirectory)) return project.notesDirectory

    if (await this.optionalStatus(path.join(project.commandStateDirectory, "publication.json"))) return project.notesDirectory

    if (await this.hasMemoryIndex(intermediateHome)) {

      if (await this.optionalStatus(readableHome)) throw new Error(`Both ${intermediateHome} and ${readableHome} exist. Restore the correct registry entry; no directories were merged.`)

      return intermediateHome
    }

    if (folderName !== project.projectKey && await this.optionalStatus(readableHome) && await this.optionalStatus(path.join(project.storageDirectory, "runs", folderName))) {
      throw new Error(`A legacy project key already uses ${readableHome}. Choose a different displayName.`)
    }

    return readableHome
  }

  private async requireExpectedNotes(project: ProjectHomeType, isRegisteredOrKeyBasedHome: boolean) {

    if (await this.optionalStatus(path.join(project.commandStateDirectory, "publication.json"))) return

    if (isRegisteredOrKeyBasedHome && (await this.optionalStatus(path.join(project.notesDirectory, "index.md")))?.isFile()) return

    if (await this.hasMemoryIndex(project.notesDirectory)) return

    if ((await this.directoryEntries(project.notesDirectory)).length) throw new Error(`The project directory is occupied: ${project.notesDirectory}. Choose a different displayName; no notes were merged.`)

    const checkpoints = await this.directoryEntries(project.commandStateDirectory)
    let hasCompletedBuild = false

    if (checkpoints.includes("build.json")) {
      const buildCheckpoint = await file(path.join(project.commandStateDirectory, "build.json")).json()
      hasCompletedBuild = buildCheckpoint.completed === true
    }

    if (hasCompletedBuild || checkpoints.some(name => name.startsWith("remember-"))) throw new Error(`Project notes are missing at ${project.notesDirectory}. Restore the matching notes directory alongside runs/.`)

  }

  private requireSeparateHomes(project: ProjectHomeType, destination: string, registeredHomes: Map<string, string>) {
    const requestedHome = destination.normalize().toLowerCase()

    for (const [ownerKey, storedHome] of registeredHomes) {
      const ownedDirectory = path.resolve(project.storageDirectory, storedHome)

      if (ownerKey !== project.projectKey && ownedDirectory.normalize().toLowerCase() === requestedHome) throw new Error(`Another project owns ${ownedDirectory}. Choose a different displayName.`)

    }

  }

  private resolveRegisteredHome(storageDirectory: string, storedHome: string) {
    const directory = path.resolve(storageDirectory, storedHome)

    if (!this.isProjectPath(path.relative(storageDirectory, directory).split(path.sep).join("/"))) throw new Error(`The legacy registry points to ${storedHome} outside this vault's project folders. Follow the README to move the notes and update that registry entry.`)

    return directory
  }

  private isProjectPath(relativeHome: string) {
    const segments = relativeHome.split("/")
    const [vaultFolder, projectFolder] = segments

    if (segments.length !== 2 || !vaultFolder || !projectFolder) return false

    if (!/^(projects|markdown)$/iu.test(vaultFolder)) return false

    if (projectFolder === "." || projectFolder === ".." || /^\.git$/iu.test(projectFolder)) return false

    return !/[\\\p{Cc}]/u.test(projectFolder)
  }

  private async hasMemoryIndex(directory: string) {
    const indexPath = path.join(directory, "index.md")

    if (!(await this.optionalStatus(indexPath))?.isFile()) return false

    const markdown = await file(indexPath).text()
    const header = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(markdown)?.[1] ?? ""
    return /^type: index\r?$/m.test(header) && markdown.includes("](core/index.md)")
  }

  private async requireDirectoryPath(directory: string) {
    const ancestor = await this.findNearestExistingPath(directory)

    if (!(await lstat(ancestor)).isDirectory() || await realpath(ancestor) !== ancestor) throw new Error(`Expected a real directory without linked storage paths: ${directory}.`)

  }

  private async directoryEntries(directory: string) {

    if (!await this.optionalStatus(directory)) return []

    return readdir(directory)
  }

  private optionalStatus(filePath: string) {
    return lstat(filePath).catch(error => {

      if (error.code === "ENOENT" || error.code === "ENOTDIR") return undefined

      throw error
    })
  }

  private async findNearestExistingPath(requestedPath: string) {
    let candidatePath = requestedPath

    while (!await this.optionalStatus(candidatePath)) {
      candidatePath = path.dirname(candidatePath)
    }

    return candidatePath
  }
}

export const markdownHomes = new MarkdownHomes()

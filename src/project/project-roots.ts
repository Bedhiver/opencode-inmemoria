import { $, CryptoHasher } from "bun"
import { lstat, realpath } from "node:fs/promises"
import path from "node:path"
import { markdownHomes } from "../memory/markdown-homes.ts"
import type { MemoryOptionsType, ProjectHomeType } from "../types/project.ts"

type DefaultVaultType = { directory: string; homes: Map<string, string> }

class ProjectRoots {
  readonly rootMarkerFileName = ".inmemoria-root"

  async locate(sessionDirectory: string, options: MemoryOptionsType = {}): Promise<ProjectHomeType> {
    const invokingDirectory = await realpath(sessionDirectory)
    let nearestRepository: ProjectHomeType | undefined
    const configuredKey = options.projectKey
    const preferences = await markdownHomes.preferences(options)
    const registeredHomes = await markdownHomes.readRegisteredHomes(preferences.storageDirectory)
    const isCustomVault = preferences.defaultDirectory !== preferences.storageDirectory
    let defaultVault: DefaultVaultType | undefined

    if (isCustomVault) {
      const homes = await markdownHomes.readRegisteredHomes(preferences.defaultDirectory)
      defaultVault = { directory: preferences.defaultDirectory, homes }
    }

    if (configuredKey != null && (typeof configuredKey !== "string" || !/^[a-zA-Z0-9_-]{1,100}$/.test(configuredKey))) {
      throw new Error("Invalid InMemoria projectKey.")
    }

    for (const directory of this.ancestorsOf(invokingDirectory)) {
      const commonDirectory = await this.findGitCommonDirectory(directory)
      const projectKey = commonDirectory ? await this.repositoryKey(directory, commonDirectory, configuredKey) : this.directoryKey(directory)
      let displayNameDirectory = directory

      if (commonDirectory && path.basename(commonDirectory) === ".git") {
        displayNameDirectory = path.dirname(commonDirectory)
      }

      const defaultName = path.basename(displayNameDirectory) || "Project"
      const identity = { checkout: directory, projectKey, displayName: preferences.displayName ?? defaultName }
      const project = this.legacyLocations(identity, preferences.storageDirectory)

      if (commonDirectory && !nearestRepository) nearestRepository = project

      const ownedMemory = await this.findOwnedMemory(project, registeredHomes, defaultVault)

      if (ownedMemory) return ownedMemory

    }

    if (nearestRepository) return markdownHomes.select(nearestRepository, registeredHomes)

    const projectKey = this.directoryKey(invokingDirectory)
    const displayName = preferences.displayName ?? (path.basename(invokingDirectory) || "Project")
    const invokingProject = this.legacyLocations({ checkout: invokingDirectory, projectKey, displayName }, preferences.storageDirectory)
    return markdownHomes.select(invokingProject, registeredHomes)
  }

  async findEnclosingRepository(directory: string) {

    for (const ancestor of this.ancestorsOf(directory)) {

      if (await this.findGitCommonDirectory(ancestor)) return ancestor

    }

    return undefined
  }

  async findGitCommonDirectory(directory: string) {
    const gitEntry = await this.optionalStatus(path.join(directory, ".git"))

    if (!gitEntry) return undefined

    if (!gitEntry.isFile() && !gitEntry.isDirectory()) throw new Error(`Unsupported .git entry in ${directory}.`)

    const gitRootPaths = await $`git rev-parse --path-format=absolute --show-toplevel --git-common-dir`.cwd(directory).text()
    const [checkoutPath, commonPath] = gitRootPaths.split("\n")

    if (!checkoutPath || !commonPath || await realpath(checkoutPath) !== directory) {
      throw new Error(`Cannot identify the Git working copy at ${directory}.`)
    }

    return realpath(commonPath)
  }

  private ancestorsOf(directory: string) {
    const ancestors = [directory]
    let parent = path.dirname(directory)

    while (parent !== directory) {
      ancestors.push(parent)
      directory = parent
      parent = path.dirname(directory)
    }

    return ancestors
  }

  private async findOwnedMemory(project: ProjectHomeType, registeredHomes: Map<string, string>, defaultVault?: DefaultVaultType) {
    const hasRootMarker = await this.hasRootMarker(project.checkout)

    if (registeredHomes.has(project.projectKey) || await this.hasExistingMemory(project)) return markdownHomes.select(project, registeredHomes)

    if (defaultVault && await this.hasMemoryInDefaultVault(project, defaultVault)) {
      throw new Error(`Existing project memory is in ${defaultVault.directory}. Move the matching notes and runs to ${project.storageDirectory} before using this vault.`)
    }

    if (hasRootMarker) return markdownHomes.select(project, registeredHomes)

    return undefined
  }

  private directoryKey(directory: string) {
    return CryptoHasher.hash("sha256", `directory\0${directory}`, "hex")
  }

  private async repositoryKey(directory: string, commonDirectory: string, configuredKey: unknown) {

    if (typeof configuredKey !== "string") return CryptoHasher.hash("sha256", commonDirectory, "hex")

    if (await this.findEnclosingRepository(path.dirname(directory))) {
      throw new Error("One configured projectKey cannot distinguish enclosing Git repositories. Use root markers and the repositories' default keys, or open the intended standalone repository.")
    }

    return configuredKey
  }

  private legacyLocations(identity: Pick<ProjectHomeType, "checkout" | "projectKey" | "displayName">, storageDirectory: string): ProjectHomeType {
    return { ...identity, storageDirectory, notesDirectory: path.join(storageDirectory, "projects", identity.projectKey), commandStateDirectory: path.join(storageDirectory, "runs", identity.projectKey) }
  }

  private async hasRootMarker(directory: string) {
    const marker = await this.optionalStatus(path.join(directory, this.rootMarkerFileName))

    if (marker && !marker.isFile()) throw new Error(`Expected a regular ${this.rootMarkerFileName} file in ${directory}.`)

    return marker !== undefined
  }

  private async hasExistingMemory(project: ProjectHomeType) {
    const evidencePaths = [path.join(project.notesDirectory, "index.md"), path.join(project.commandStateDirectory, "build.json"), path.join(project.commandStateDirectory, "publication.json")]

    for (const evidencePath of evidencePaths) {

      if ((await this.optionalStatus(evidencePath))?.isFile()) return true

    }

    return false
  }

  private async optionalStatus(filePath: string) {
    return lstat(filePath).catch(error => {

      if (error.code === "ENOENT") return undefined

      throw error
    })
  }

  private async hasMemoryInDefaultVault(project: ProjectHomeType, defaultVault: DefaultVaultType) {

    if (defaultVault.homes.has(project.projectKey)) return true

    const defaultVaultProject = this.legacyLocations(project, defaultVault.directory)
    return this.hasExistingMemory(defaultVaultProject)
  }
}

export const projectRoots = new ProjectRoots()

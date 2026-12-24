import { $, CryptoHasher, file } from "bun"
import { lstat, readdir, realpath } from "node:fs/promises"
import type { Dirent } from "node:fs"
import path from "node:path"
import { projectRoots } from "./project-roots.ts"
import { embeddingModelName } from "../search/model-files.ts"
import { omitCredentials } from "../privacy.ts"
import type { MemoryOptionsType, ProjectHomeType } from "../types/project.ts"

type OwnedFileType = { path: string; bytes: number; digest: string }
type InventoryCandidatesType = Map<string, string | undefined>
type SourceScopeType = { checkout: string; memoryDirectories: string[] }

class ProjectCheckout {
  private readonly maximumFilesPerReadingLot = 60

  locate(sessionDirectory: string, options?: MemoryOptionsType | string) {
    return projectRoots.locate(sessionDirectory, typeof options === "string" ? { projectKey: options } : options)
  }

  async inventory(project: ProjectHomeType, byteBudget: number) {
    const candidates = await this.listSourceCandidates(project)
    const paths = [...candidates.keys()].sort()
    const exclusions = []
    const files = []

    for (const sourcePath of paths) {
      const exclusionReason = candidates.get(sourcePath)

      if (exclusionReason) {
        exclusions.push({ path: sourcePath, reason: exclusionReason })
        continue
      }

      const inspection = await this.inspectSourceFile(project, sourcePath)

      if ("reason" in inspection) {
        exclusions.push({ path: sourcePath, reason: inspection.reason })
        continue
      }

      files.push({ path: sourcePath, bytes: inspection.bytes, digest: inspection.digest })
    }

    const lots = []

    for (const lotFiles of this.groupReadingLots(files, 0, byteBudget)) {
      const lotId = CryptoHasher.hash("sha256", JSON.stringify(lotFiles), "hex").slice(0, 24)
      const bytes = this.countSourceBytes(lotFiles)
      const lotPaths = []

      for (const sourceFile of lotFiles) {
        lotPaths.push(sourceFile.path)
      }

      lots.push({ lotId, bytes, paths: lotPaths })
    }
    const rootFolders = new Set<string>()

    for (const sourcePath of paths) {
      const firstSeparator = sourcePath.indexOf("/")

      if (firstSeparator < 0) {
        rootFolders.add("(root)")
        continue
      }

      rootFolders.add(sourcePath.slice(0, firstSeparator))
    }

    const checkoutMap = Array.from(rootFolders).slice(0, 80)
    return { exclusions, lots, byteBudget, retained: files.length, map: checkoutMap }
  }

  historicalSourceExclusion(project: ProjectHomeType, sourcePath: string) {
    return this.findExclusionReason(this.sourceScope(project), path.join(project.checkout, sourcePath), sourcePath)
  }

  async listCandidatePaths(project: ProjectHomeType) {
    const candidates = await this.listSourceCandidates(project)
    return [...candidates].filter(([, exclusion]) => !exclusion).map(([sourcePath]) => sourcePath)
  }

  async readInventorySource(project: ProjectHomeType, sourcePath: string, offset: number) {
    const page = await this.readCandidateSource(project, sourcePath, { offset })

    if ("reason" in page) throw new Error(`Source unavailable: ${page.reason}.`)

    return page
  }

  async readCandidateSource(project: ProjectHomeType, sourcePath: string, selection: { offset: number; maximumFileBytes?: number }) {
    const inspection = await this.inspectSourceFile(project, sourcePath, selection.maximumFileBytes)

    if ("reason" in inspection) return inspection

    const sourceBytes = await file(path.join(project.checkout, sourcePath)).slice(0, inspection.bytes + 1).bytes()

    if (CryptoHasher.hash("sha256", sourceBytes, "hex") !== inspection.digest) throw new Error("Source changed during inspection. Retry the read.")

    const sourceText = omitCredentials(new TextDecoder().decode(sourceBytes))
    const end = selection.offset + 16000
    return { sourcePath, text: sourceText.slice(selection.offset, end), next: end < sourceText.length ? end : null }
  }

  private sourceScope(project: ProjectHomeType) {
    const memoryDirectories = [
      project.notesDirectory, path.join(project.storageDirectory, "projects"), path.join(project.storageDirectory, "runs"),
      path.join(project.storageDirectory, "models", embeddingModelName)
    ]

    if (project.storageDirectory.startsWith(project.checkout + path.sep)) memoryDirectories.push(project.storageDirectory)

    return { checkout: project.checkout, memoryDirectories }
  }

  private async listSourceCandidates(project: ProjectHomeType) {
    const candidates = new Map<string, string | undefined>()
    const scope = this.sourceScope(project)
    const repository = await projectRoots.findEnclosingRepository(project.checkout)

    if (repository) {
      await this.collectGitSourcesInto(scope, project.checkout, candidates)
      return candidates
    }

    await this.collectDirectorySourcesInto(scope, project.checkout, candidates)
    return candidates
  }

  private async collectDirectorySourcesInto(scope: SourceScopeType, directory: string, candidatesAccumulator: InventoryCandidatesType) {
    const entries = await readdir(directory, { withFileTypes: true })

    if (this.hasGitMetadataLayout(entries)) {
      candidatesAccumulator.set(path.relative(scope.checkout, directory) || ".", "Git metadata")
      return
    }

    for (const entry of entries) {
      const absolutePath = path.join(directory, entry.name)
      const sourcePath = path.relative(scope.checkout, absolutePath)
      const reason = this.findExclusionReason(scope, absolutePath, sourcePath) ?? this.plainDirectoryExclusion(entry.name)

      if (reason || !entry.isDirectory()) {
        candidatesAccumulator.set(sourcePath, reason)
        continue
      }

      if (await projectRoots.findGitCommonDirectory(absolutePath)) {
        await this.collectGitSourcesInto(scope, absolutePath, candidatesAccumulator)
        continue
      }

      await this.collectDirectorySourcesInto(scope, absolutePath, candidatesAccumulator)
    }

  }

  private async collectGitSourcesInto(scope: SourceScopeType, directory: string, candidatesAccumulator: InventoryCandidatesType) {
    const listedPaths = await $`git -c core.fsmonitor=false ls-files --cached --others --exclude-standard -z`.cwd(directory).text()

    for (const listedPath of listedPaths.split("\0")) {

      if (listedPath === "") continue

      let entryPath = listedPath

      if (entryPath.endsWith("/")) entryPath = entryPath.slice(0, -1)

      const absolutePath = path.join(directory, entryPath)
      const sourcePath = path.relative(scope.checkout, absolutePath)
      const reason = this.findExclusionReason(scope, absolutePath, sourcePath)

      if (!reason && await this.isNestedWorkingCopy(absolutePath)) {
        await this.collectGitSourcesInto(scope, absolutePath, candidatesAccumulator)
        continue
      }

      candidatesAccumulator.set(sourcePath, reason)
    }

  }

  private async isNestedWorkingCopy(absolutePath: string) {

    const entryStatus = await this.workingCopyStatus(absolutePath)

    if (!entryStatus?.isDirectory()) return false

    if (await realpath(absolutePath) !== absolutePath) return false

    const commonDirectory = await projectRoots.findGitCommonDirectory(absolutePath)
    return commonDirectory !== undefined
  }

  private plainDirectoryExclusion(name: string) {

    if (name.startsWith(".") && ![".github", ".gitlab", ".gitignore", ".gitattributes", ".editorconfig"].includes(name)) return "hidden local file or directory"

    if (/^(?:build|out|bin|obj|target|vendor|venv|env|Pods|DerivedData|bower_components|generated|site-packages|__pypackages__|CMakeFiles)$/i.test(name) || /\.(?:egg-info|log|o|class)$/i.test(name)) return "dependency or generated output"

    if (/^(?:secrets?|credentials?|passwords?|tokens?|auth\.json|kubeconfig|client[-_]?secret|service[-_]?account)(?:[._-].*)?$/i.test(name) || /\.(?:tfstate(?:\.backup)?|tfvars(?:\.json)?|keystore)$/i.test(name)) return "potential credentials"

    return undefined
  }

  private workingCopyStatus(absolutePath: string) {
    return lstat(absolutePath).catch(error => {

      if (error.code === "ENOENT" || error.code === "ENOTDIR") return undefined

      throw error
    })
  }

  private async inspectSourceFile(project: ProjectHomeType, sourcePath: string, maximumFileBytes?: number): Promise<{ reason: string } | Pick<OwnedFileType, "bytes" | "digest">> {
    const absolutePath = path.join(project.checkout, sourcePath)
    const status = await this.workingCopyStatus(absolutePath)

    if (!status) return { reason: "absent from working copy" }

    if (!status.isFile() || await realpath(absolutePath) !== absolutePath) return { reason: "link or non-regular file" }

    if (maximumFileBytes !== undefined && status.size > maximumFileBytes) return { reason: "too large for the starter sample" }

    const contentHasher = new CryptoHasher("sha256")
    const decoder = new TextDecoder("latin1")
    const privateKeyOverlapLength = 96
    let previousChunkEnding = ""

    for await (const chunk of file(absolutePath).stream()) {

      if (chunk.includes(0)) return { reason: "binary content" }

      const textAcrossChunks = previousChunkEnding + decoder.decode(chunk)

      if (/-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY-----/.test(textAcrossChunks)) return { reason: "private key material" }

      previousChunkEnding = textAcrossChunks.slice(-privateKeyOverlapLength)
      contentHasher.update(chunk)
    }

    return { bytes: status.size, digest: contentHasher.digest("hex") }
  }

  private findExclusionReason(scope: SourceScopeType, absolutePath: string, sourcePath: string) {

    if (scope.memoryDirectories.some(directory => absolutePath === directory || absolutePath.startsWith(directory + path.sep))) return "memory artifact"

    if (path.basename(sourcePath) === projectRoots.rootMarkerFileName) return "memory root declaration"

    if (this.isDependencyOrOutputPath(sourcePath)) return "dependency or generated output"

    if (/(?:\.min\.(?:js|css)|\.map|\.pyc|\.tsbuildinfo)$/.test(sourcePath)) return "generated output"

    if (/(^|\/)(?:\.env(?:\..*)?|\.envrc|\.npmrc|\.netrc|\.pypirc|\.git-credentials|id_(?:rsa|ed25519|ecdsa|dsa)|credentials(?:\.json)?|service[-_]?account.*\.json|.*\.(?:p12|pfx|key|pem|jks))$/i.test(sourcePath)) return "potential credentials"

    if (/\.(?:pdf|jpe?g|png|gif|webp|mp[34]|mov|woff2?|zip|gz|wasm|dylib|so|dll|exe)$/i.test(sourcePath)) return "binary format"

    return undefined
  }

  private groupReadingLots(files: OwnedFileType[], depth: number, byteBudget: number): OwnedFileType[][] {

    if (!files.length) return []

    // Cap path count as well as bytes: a report must account for every entry.
    if (files.length <= this.maximumFilesPerReadingLot && this.countSourceBytes(files) <= byteBudget) return [files]

    const folders = new Map<string, OwnedFileType[]>()
    const directFiles = []

    for (const file of files) {
      const segments = file.path.split("/")

      const folder = segments[depth]

      if (!folder || depth >= segments.length - 1) {
        directFiles.push(file)
        continue
      }

      const siblings = folders.get(folder) ?? []
      siblings.push(file)
      folders.set(folder, siblings)
    }

    const readingLots = this.splitFilesByBudget(directFiles, byteBudget)

    for (const filesInFolder of folders.values()) {
      const folderLots = this.groupReadingLots(filesInFolder, depth + 1, byteBudget)

      for (const folderLot of folderLots) {
        readingLots.push(folderLot)
      }

    }

    return readingLots
  }

  private splitFilesByBudget(files: OwnedFileType[], byteBudget: number) {
    const lots = []
    let currentLotFiles: OwnedFileType[] = []
    let currentLotBytes = 0

    for (const sourceFile of files) {

      if (currentLotFiles.length > 0 && (currentLotBytes + sourceFile.bytes > byteBudget || currentLotFiles.length >= this.maximumFilesPerReadingLot)) {
        lots.push(currentLotFiles)
        currentLotFiles = []
        currentLotBytes = 0
      }

      currentLotFiles.push(sourceFile)
      currentLotBytes += sourceFile.bytes
    }

    if (currentLotFiles.length > 0) lots.push(currentLotFiles)

    return lots
  }

  private hasGitMetadataLayout(entries: Dirent<string>[]) {
    let hasHeadEntry = false
    let hasObjectsDirectory = false
    let hasRefsDirectory = false

    for (const entry of entries) {

      if (entry.name === "HEAD") hasHeadEntry = true

      if (entry.name === "objects" && entry.isDirectory()) hasObjectsDirectory = true

      if (entry.name === "refs" && entry.isDirectory()) hasRefsDirectory = true

    }

    return hasHeadEntry && hasObjectsDirectory && hasRefsDirectory
  }

  private isDependencyOrOutputPath(sourcePath: string) {
    const excludedSegments = [".git", "node_modules", ".venv", "__pycache__", ".next", ".gradle", ".terraform", ".nuxt", "dist", "coverage"]
    let previousSegment = ""

    for (const segment of sourcePath.split("/")) {

      if (excludedSegments.includes(segment)) return true

      if (previousSegment === "target" && (segment === "debug" || segment === "release")) return true

      previousSegment = segment
    }

    return false
  }

  private countSourceBytes(sourceFiles: OwnedFileType[]) {
    let totalBytes = 0

    for (const sourceFile of sourceFiles) {
      totalBytes += sourceFile.bytes
    }

    return totalBytes
  }
}

export const projectCheckout = new ProjectCheckout()

import { execFile } from "node:child_process"
import path from "node:path"
import { realpath } from "node:fs/promises"
import { promisify } from "node:util"
import { projectCheckout } from "../project/checkout.ts"
import { projectRoots } from "../project/project-roots.ts"
import { omitCredentials } from "../privacy.ts"
import type { ProjectHomeType, WorkRequestType } from "../types/project.ts"

const readGit = promisify(execFile)

export class ReviewRevisions {
  private repository = ""
  private targetRevision = ""
  private reviewCommits: string[] = []
  private readonly changesByCommit = new Map<string, { parent: string; paths: string[] }>()

  constructor(private readonly project: ProjectHomeType, private readonly invokingDirectory: string) {}

  async resolveComparison(argumentsText: string) {
    const [reference, ...extra] = argumentsText.trim().split(/\s+/)

    if (!reference || extra.length || reference.startsWith("-")) {
      throw new Error("Usage: /inmemoria:review-changes <commit or local branch>")
    }

    const repository = await projectRoots.findEnclosingRepository(await realpath(this.invokingDirectory))

    if (!repository) throw new Error("Open a session inside the intended Git repository, then invoke review-changes again.")

    this.repository = repository
    const history = await this.selectReviewHistory(reference)
    this.targetRevision = history.target
    this.reviewCommits = history.commits

    return { repository: path.relative(this.project.checkout, repository) || ".", reference, firstCommit: history.commits[0], target: history.target, commitCount: history.commits.length, scope: history.scope }
  }

  listCommits(offset: number) {
    const commits = this.reviewCommits.slice(offset, offset + 32)
    return { commits, next: offset + commits.length < this.reviewCommits.length ? offset + commits.length : null }
  }

  async listChanges(commit: string, offset: number) {
    const changes = await this.readCommitChanges(commit)
    const paths = changes.paths.slice(offset, offset + 64)
    return { commit, paths, next: offset + paths.length < changes.paths.length ? offset + paths.length : null }
  }

  async readEvidence(request: Extract<WorkRequestType, { action: "diff" | "source" }>, requireSourceRead: (absolutePath: string) => Promise<void>) {
    const { sourcePath, offset } = request
    const absolutePath = path.resolve(this.project.checkout, sourcePath)
    const repositoryPath = path.relative(this.repository, absolutePath)

    if (path.relative(this.project.checkout, absolutePath) !== sourcePath || this.isOutside(sourcePath) || this.isOutside(repositoryPath) || !repositoryPath) throw new Error("Expected a project-relative source path in the reviewed repository.")

    const exclusion = projectCheckout.historicalSourceExclusion(this.project, sourcePath)

    if (exclusion) return { sourcePath, omitted: exclusion }

    await requireSourceRead(absolutePath)

    if (request.action === "source") return this.evidencePage(await this.readRevisionFile(this.targetRevision, repositoryPath), offset)

    const changes = await this.readCommitChanges(request.commit)

    if (!changes.paths.includes(sourcePath)) throw new Error("This path was not changed by the selected commit.")

    // Both sides must pass the content checks, including keys outside the changed lines.
    await this.readRevisionFile(request.commit, repositoryPath)
    await this.readRevisionFile(changes.parent, repositoryPath)

    const patch = await this.readGitText(["diff", "--no-ext-diff", "--no-textconv", "--no-color", "--no-renames", changes.parent, request.commit, "--", repositoryPath])
    return this.evidencePage(patch, offset)
  }

  private isOutside(relativePath: string) {
    return relativePath === ".." || relativePath.startsWith(`..${path.sep}`) || path.isAbsolute(relativePath)
  }

  private async selectReviewHistory(reference: string) {
    const localBranch = `refs/heads/${reference}`
    const branchTip = await this.optionalGitText(["show-ref", "--verify", "--hash", localBranch])

    if (branchTip) return this.selectBranchHistory(localBranch, branchTip.trim())

    if (!/^[a-f\d]{4,64}$/i.test(reference)) throw new Error("Expected a local branch name or commit SHA.")

    const target = await this.resolveCommit(reference)
    return { target, commits: [target], scope: "Requested commit." }
  }

  private async selectBranchHistory(localBranch: string, target: string) {
    const creationRecord = await this.optionalGitText(["reflog", "show", "--grep-reflog=^branch: Created from ", "-1", "--format=%H", localBranch])
    const creationCommit = creationRecord?.trim()

    if (creationCommit && creationCommit !== target) {
      const history = await this.optionalGitText(["rev-list", "--reverse", "--first-parent", `${creationCommit}..${target}`])
      const commits = history?.trim().split("\n") ?? []
      const oldest = commits[0]

      if (oldest && (await this.optionalGitText(["rev-parse", "--verify", `${oldest}^1`]))?.trim() === creationCommit) {
        return { target, commits, scope: `First-parent commits since local branch creation at ${creationCommit}.` }
      }

    }

    const recentHistory = await this.readGitText(["rev-list", "--first-parent", "--max-count=32", "--reverse", target])
    const commits = recentHistory.trim().split("\n")
    return { target, commits, scope: `Examining ${commits.length} recent first-parent commits. The branch-specific range could not be established; these commits can include inherited history.` }
  }

  private async readCommitChanges(commit: string) {

    if (!this.reviewCommits.includes(commit)) throw new Error("Choose a commit SHA from the review's pinned commit list.")

    const previousRead = this.changesByCommit.get(commit)

    if (previousRead) return previousRead

    const commitObject = await this.readGitText(["cat-file", "commit", commit])
    const firstParent = /^parent ([a-f\d]+)$/m.exec(commitObject.split("\n\n", 1)[0] ?? "")?.[1]
    const parent = firstParent ?? (await this.readGitText(["hash-object", "-t", "tree", "--stdin"])).trim()
    const scope = path.relative(this.repository, this.project.checkout)
    const selectedPaths = scope && !this.isOutside(scope) ? [scope] : []
    const changed = await this.readGitText(["diff", "--no-ext-diff", "--no-renames", "--name-only", "-z", parent, commit, "--", ...selectedPaths])
    const paths = changed.split("\0").filter(Boolean).map(repositoryPath => path.relative(this.project.checkout, path.join(this.repository, repositoryPath)))
    const changes = { parent, paths }
    this.changesByCommit.set(commit, changes)
    return changes
  }

  private async resolveCommit(reference: string) {
    const commit = await this.optionalGitText(["rev-parse", "--verify", "--end-of-options", `${reference}^{commit}`])

    if (!commit) throw new Error(`Revision unavailable locally or ambiguous: ${reference}`)

    return commit.trim()
  }

  private async readRevisionFile(revision: string, repositoryPath: string) {
    const entry = await this.readGitText(["ls-tree", "-z", "-l", revision, "--", repositoryPath])

    if (!entry) return undefined

    const regularFile = /^100(?:644|755) blob ([a-f\d]+)\s+(\d+)\t/.exec(entry)

    if (!regularFile?.[1]) throw new Error("Omitted: link or non-regular source.")

    if (Number(regularFile[2]) > 1024 * 1024) throw new Error("Omitted: source exceeds the 1 MiB review limit.")

    const content = await this.readGitText(["cat-file", "blob", regularFile[1]])

    if (content.includes("\0") || /-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY-----/.test(content)) throw new Error("Omitted: binary content or private key material.")

    return content
  }

  private evidencePage(content: string | undefined, offset: number) {

    if (content === undefined) throw new Error("Source absent at the reviewed revision.")

    const evidence = omitCredentials(content)
    const end = offset + 16000
    return { text: evidence.slice(offset, end), next: end < evidence.length ? end : null }
  }

  private async optionalGitText(argumentsList: string[]) {
    try {
      return await this.readGitText(argumentsList)
    } catch (error) {

      if (error instanceof Error && "code" in error && typeof error.code === "number") return undefined

      throw error
    }
  }

  private async readGitText(argumentsList: string[]) {
    const command = readGit("git", ["--literal-pathspecs", ...argumentsList], {
      cwd: this.repository, maxBuffer: 16 * 1024 * 1024, env: { ...process.env, GIT_NO_LAZY_FETCH: "1", GIT_NO_REPLACE_OBJECTS: "1" }
    })
    command.child.stdin?.end()
    return (await command).stdout
  }
}

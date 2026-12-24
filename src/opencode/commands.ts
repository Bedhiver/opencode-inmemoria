import { pathToFileURL } from "bun"
import type { Plugin } from "@opencode/plugin"
import type { CommandInvocation } from "@opencode/plugin/promise/command"
import type { SessionContext } from "@opencode/plugin/promise/session"
import type { ModelRef, SessionInfo } from "@opencode/client"
import path from "node:path"
import { projectCheckout } from "../project/checkout.ts"
import { SessionHistory } from "./sessions.ts"
import { InitialReference } from "../build-memory/build.ts"
import { Quickstart } from "../quickstart/quickstart.ts"
import { RememberedSession } from "../memorize/remember.ts"
import { ChangeReview } from "../review-changes/review-changes.ts"
import { projectNotes } from "../memory/notes.ts"
import { projectStorage } from "../memory/storage.ts"
import { memoryPublication } from "../memory/publication.ts"
import { buildBrief, publishedReferenceBrief, quickstartBrief, rememberBrief, retrievalBrief, reviewBrief } from "../briefs.ts"
import type { CommandGrantType, ExplorerCoverageType, WorkRequestType, ExplorerAccessType, ProjectHomeType } from "../types/project.ts"
import { ToolRequest } from "./tool-request.ts"

type ActiveCommandType = CommandGrantType & {
  status: "active"
  command: "build-memory" | "quickstart" | "remember" | "review-changes"
  coordinatorInstructions: string
  canAssignExplorers: boolean
  history: SessionHistory
  workflow: InitialReference | Quickstart | RememberedSession | ChangeReview
  parentModel?: ModelRef
}

type CompletedCommandType = { status: "completed"; commandId: string; coordinatorInstructions: string }

const offsetField = { type: "integer", minimum: 0 }
const textField = { type: "string", minLength: 1 }
const textsField = { type: "array", items: textField }
const explorerReportToolName = "inmemoria_submit_report"
const tools = {
  read: {
    name: "inmemoria_read",
    description: "Read a project-relative memory note; use offset to continue a long note.",
    properties: { notePath: textField, offset: offsetField }, required: ["notePath"]
  },
  search: {
    name: "inmemoria_search",
    description: "Search current knowledge and initiatives in English. Set history only for remembered sessions.",
    properties: {
      query: { ...textField, description: "English query for both keyword and semantic search. Keep identifiers, paths, names and domain terms unchanged." },
      history: { type: "boolean" }, offset: offsetField
    }, required: ["query"]
  },
  work: {
    name: "inmemoria_work",
    description: "Advance the invoking explicit InMemoria command. Follow the command instructions for each action.",
    properties: {
      action: { enum: ["next", "bind", "report", "reports", "paths", "pending", "classify", "answers", "drafted", "transcript", "commits", "changes", "diff", "source", "save", "draft", "archive", "remove", "finish"] satisfies WorkRequestType["action"][] },
      sourcePath: textField, commit: textField,
      offset: offsetField, query: textField, lotId: textField, childSessionId: textField, notePath: textField, type: textField,
      title: textField, summary: textField, question: textField, body: textField, evidence: textField, aliases: textsField, questions: textsField,
      findingQuestions: { type: "array", items: { type: "object", required: ["findingNumber", "question"], properties: { findingNumber: { type: "integer", minimum: 1 }, question: textField } } },
      answers: { type: "array", items: { type: "object", required: ["findingIds"], properties: { findingIds: textsField, notePath: textField, passage: textField, uncertainty: textField, replacementSource: textField } } }
    }, required: ["action"]
  }
}

export class MemoryCommands {
  private readonly commandTurns = new Map<string, ActiveCommandType | CompletedCommandType>()
  private readonly assignedExplorers = new Map<string, { assignment: ExplorerAccessType; workflow: InitialReference; model: ModelRef }>()

  constructor(private readonly context: Plugin.Context) {}

  async register(): Promise<void> {
    await this.context.command.transform(editor => {

      editor.add({ name: "inmemoria:build-memory", description: "Build project memory or complete an older reference from retained evidence", execute: invocation => this.startCommand("build-memory", invocation) })
      editor.add({ name: "inmemoria:quickstart", description: "Create a starter overview from a small selection of sources", execute: invocation => this.startCommand("quickstart", invocation) })
      editor.add({ name: "inmemoria:memorize", description: "Save this session and reconcile project knowledge", execute: invocation => this.startCommand("remember", invocation) })
      editor.add({ name: "inmemoria:review-changes", description: "Update project memory from a commit SHA or local branch name", execute: invocation => this.startCommand("review-changes", invocation) })
      editor.add({ name: "inmemoria:reindex", description: "Refresh local semantic search for all published notes", execute: invocation => this.reindexMemory(invocation) })

    })
    await this.context.tool.transform(editor => {
      editor.add({
        name: explorerReportToolName,
        description: "Submit your numbered evidence directly to the active build. Return only the receipt to your parent.",
        options: { codemode: false },
        input: {
          type: "object", required: ["lotId", "coverage", "findings"], additionalProperties: false,
          properties: {
            lotId: textField,
            coverage: { type: "array", items: { type: "object", required: ["fileNumber", "status"], properties: {
              fileNumber: { type: "integer", minimum: 1 }, status: { enum: ["examined", "partial", "unread"] satisfies ExplorerCoverageType["status"][] }, detail: { type: "string" }
            } } },
            findings: { type: "array", items: { type: "object", required: ["subject", "claim", "fileNumbers"], properties: {
               subject: textField, claim: textField, businessQuestion: textField, fileNumbers: { type: "array", items: { type: "integer", minimum: 1 } }
            } } }
          }
        },
        execute: async (report, caller) => ({ content: await this.saveExplorerSubmission(caller.sessionID, caller.messageID, report) })
      })

      for (const definition of Object.values(tools)) {
        editor.add({
          name: definition.name, description: definition.description,
          options: { codemode: false },
          input: { type: "object", properties: definition.properties, required: definition.required, additionalProperties: false },
          execute: async (request, caller) => {

            const response = await this.answerToolRequest(definition.name, new ToolRequest(request), caller.sessionID)
            return { content: JSON.stringify(response) }
          }
        })
      }

    })
    await this.context.session.hook("context", sessionContextTarget => this.applyMemoryPolicyTo(sessionContextTarget))
    await this.context.tool.hook("execute.before", async event => {
      const explorer = this.assignedExplorers.get(event.sessionID)

      if (!explorer) return

      if (event.tool === explorerReportToolName) return

      if (event.tool !== "read") throw new Error("Assigned explorers are read-only.")

      const request = event.input

      if (!request || typeof request !== "object" || !("path" in request) || typeof request.path !== "string") throw new Error("Expected an assigned source path.")

      await explorer.workflow.requireOwnedRead(explorer.assignment, request.path)
    })
  }

  private async applyMemoryPolicyTo(sessionContextTarget: SessionContext) {
    const latestUser = sessionContextTarget.messages.findLast(message => message.role === "user")
    const commandTurn = this.commandTurns.get(sessionContextTarget.sessionID)

    if (commandTurn?.status === "active" && await this.isInvokingTurn(commandTurn)) {
      commandTurn.parentModel = sessionContextTarget.model
      const allowed = [tools.work.name]

      if (commandTurn.command !== "quickstart") allowed.push(tools.read.name, tools.search.name)

      if (commandTurn.canAssignExplorers) allowed.push("subagent")

      this.restrictToolsIn(sessionContextTarget.tools, allowed)
      sessionContextTarget.system.push({ type: "text", text: commandTurn.coordinatorInstructions })
      return
    }

    if (commandTurn?.status === "completed" && latestUser?.metadata?.inmemoriaCommand === commandTurn.commandId) {
      this.restrictToolsIn(sessionContextTarget.tools, [])
      sessionContextTarget.system.push({ type: "text", text: commandTurn.coordinatorInstructions })
      return
    }

    // Release superseded context only after its tagged message has reached history.
    if (commandTurn && sessionContextTarget.messages.some(message => message.metadata?.inmemoriaCommand === commandTurn.commandId) && this.commandTurns.get(sessionContextTarget.sessionID) === commandTurn) {
      this.commandTurns.delete(sessionContextTarget.sessionID)
    }

    if (sessionContextTarget.agent !== "explore" || this.commandTurns.size === 0) {
      this.applyUnassignedMemoryPolicyTo(sessionContextTarget, latestUser)
      return
    }

    const child = await this.context.session.get({ sessionID: sessionContextTarget.sessionID })
    const parent = this.findActiveCommand(child.parentID)

    if (!parent || !(parent.workflow instanceof InitialReference)) {
      this.applyUnassignedMemoryPolicyTo(sessionContextTarget, latestUser)
      return
    }

    const message = await parent.history.readLatestUserMessage(sessionContextTarget.sessionID)
    const assignment = await parent.workflow.findExplorerAccess(child, message)

    if (!assignment) {
      this.applyUnassignedMemoryPolicyTo(sessionContextTarget, latestUser)
      return
    }

    this.assignedExplorers.set(child.id, { assignment, workflow: parent.workflow, model: sessionContextTarget.model })
    this.restrictToolsIn(sessionContextTarget.tools, ["read", explorerReportToolName])
    sessionContextTarget.system.push({ type: "text", text: assignment.instructions })
  }

  private applyUnassignedMemoryPolicyTo(
    sessionContextTarget: SessionContext,
    latestUser: SessionContext["messages"][number] | undefined
  ) {
    this.assignedExplorers.delete(sessionContextTarget.sessionID)
    delete sessionContextTarget.tools[explorerReportToolName]
    delete sessionContextTarget.tools[tools.work.name]

    if (latestUser?.metadata?.inmemoriaCommand) {
      this.restrictToolsIn(sessionContextTarget.tools, [])
      sessionContextTarget.system.push({ type: "text", text: "This InMemoria command is closed. Report its completed result if available. Otherwise report the interruption and request a fresh invocation. Do not continue the workflow with other tools." })
      return
    }

    sessionContextTarget.system.push({ type: "text", text: retrievalBrief })
  }

  private findActiveCommand(sessionId: string | undefined) {

    if (!sessionId) return undefined

    const commandTurn = this.commandTurns.get(sessionId)

    if (commandTurn?.status !== "active") return undefined

    return commandTurn
  }

  private async isInvokingTurn(grant: ActiveCommandType) {
    const latestUser = await grant.history.readLatestUserMessage(grant.session.id)
    return latestUser?.metadata?.inmemoriaCommand === grant.commandId && this.findActiveCommand(grant.session.id) === grant
  }

  private restrictToolsIn(toolsTarget: SessionContext["tools"], allowed: string[]) {

    for (const name of Object.keys(toolsTarget)) {

      if (!allowed.includes(name)) delete toolsTarget[name]

    }

  }

  private async reindexMemory(invocation: CommandInvocation) {
    const session = await this.context.session.get({ sessionID: invocation.sessionID })
    const project = await projectCheckout.locate(session.location.directory, this.context.options)
    await this.requireProjectPermission(session, project, "read")
    await this.requireProjectPermission(session, project, "write")
    const indexed = await memoryPublication.reindex(project, () => this.requireInvokingProject({ session, project }))
    await this.context.session.synthetic({
      sessionID: session.id, delivery: invocation.delivery, resume: false,
      text: `Semantic index refreshed: ${indexed.notes} notes, ${indexed.passages} passages. Markdown unchanged.`
    })
  }

  private async startCommand(command: ActiveCommandType["command"], invocation: CommandInvocation) {
    const cutoff = Date.now()
    const session = await this.context.session.get({ sessionID: invocation.sessionID })
    const project = await projectCheckout.locate(session.location.directory, this.context.options)
    await this.requireProjectPermission(session, project, "write")
    const history = new SessionHistory()
    await history.connect(session)
    const grant = { commandId: crypto.randomUUID(), command, session, project, history, cutoff }
    const workflow = this.createCommandWorkflow({ command, invocation, history }, grant)
    const commandEntry = await memoryPublication.resumePublicationAndApplyCommandChange(project, () => this.requireInvokingProject(grant), async () => await workflow.begin())
    const isComplete = this.isCommandComplete(commandEntry)

    if (command === "quickstart" && isComplete && "notePath" in commandEntry) {
      await this.context.session.synthetic({ sessionID: session.id, delivery: invocation.delivery, resume: false, text: `Project orientation already exists: ${commandEntry.notePath}. No sources were read.` })
      return
    }

    const workflowBriefs = { "build-memory": "publishedReference" in commandEntry ? publishedReferenceBrief : buildBrief, quickstart: quickstartBrief, remember: rememberBrief, "review-changes": reviewBrief }
    const instructions = isComplete ? "Report the command result briefly in English, including the resolved comparison if present." : workflowBriefs[command]
    const coordinatorInstructions = `${instructions}\nCite source paths relative to this project root: ${JSON.stringify(project.checkout)}. Invoking directory: ${JSON.stringify(session.location.directory)}.\nCommand entry: ${JSON.stringify(commandEntry)}\n${this.finalLinkInstructions(project)}`
    const commandTurn: ActiveCommandType | CompletedCommandType = isComplete
      ? { status: "completed", commandId: grant.commandId, coordinatorInstructions }
      : { status: "active", ...grant, workflow, coordinatorInstructions, canAssignExplorers: command === "build-memory" && !("publishedReference" in commandEntry) }
    this.commandTurns.set(session.id, commandTurn)

    try {
      await this.context.session.prompt({
        sessionID: session.id, delivery: invocation.delivery,
        metadata: {
          inmemoriaCommand: grant.commandId,
          ...("comparison" in commandEntry ? { inmemoriaReview: JSON.stringify(commandEntry.comparison) } : {})
        },
        text: { "build-memory": "Build project memory", quickstart: "Create a starter project overview", remember: "Memorize this session", "review-changes": `Review changes: ${invocation.prompt.text}` }[command]
      })
    } catch (error) {

      if (this.commandTurns.get(session.id) === commandTurn) this.commandTurns.delete(session.id)

      throw error
    }

  }

  private createCommandWorkflow(entry: { command: ActiveCommandType["command"]; invocation: CommandInvocation; history: SessionHistory }, grant: CommandGrantType) {
    const requireSourceRead = async (absolutePath: string) => {
      await this.context.permission.assert({ sessionID: grant.session.id, agent: grant.session.agent, action: "read", resources: [absolutePath], save: [absolutePath] })
    }

    switch (entry.command) {
      case "build-memory": return new InitialReference(this.context, grant)
      case "quickstart": return new Quickstart(grant.project, requireSourceRead)
      case "remember": return new RememberedSession(grant, entry.history)
      case "review-changes": return new ChangeReview(grant, entry.invocation.prompt.text, requireSourceRead)
    }

  }

  private finalLinkInstructions(project: ProjectHomeType) {
    return `Project display name: ${JSON.stringify(project.displayName)}. Use this base URL for clickable links to published notes in your final answer: ${pathToFileURL(project.notesDirectory)}/`
  }

  private async saveExplorerSubmission(childSessionId: string, messageId: string, report: unknown) {
    const child = await this.context.session.get({ sessionID: childSessionId })
    const parent = this.findActiveCommand(child.parentID)
    const explorer = this.assignedExplorers.get(child.id)

    if (!parent || !explorer || parent.workflow !== explorer.workflow) throw new Error("Report submission is restricted to the current assigned explorer.")

    await this.requireProjectPermission(parent.session, parent.project, "write")
    return memoryPublication.resumePublicationAndApplyCommandChange(parent.project, async () => {
      await this.requireInvokingProject(parent)

      if (!await this.isInvokingTurn(parent)) throw new Error("The parent build is no longer active.")

      const instruction = await parent.history.readLatestUserMessage(child.id)

      if (!instruction?.text.includes(explorer.assignment.marker)) throw new Error("This worker turn no longer has the assignment.")

    }, () => explorer.workflow.submitExplorerReport(explorer.assignment, { child, model: explorer.model, messageId, report }))
  }

  private async answerToolRequest(toolName: string, request: ToolRequest, callerSessionId: string) {
    const session = await this.context.session.get({ sessionID: callerSessionId })
    const project = await projectCheckout.locate(session.location.directory, this.context.options)

    if (toolName === tools.work.name) {
      const grant = this.findActiveCommand(session.id)

      if (!grant || !this.isSameMemory(project, grant.project)) throw new Error("No active command for this session and Markdown home.")

      await this.requireProjectPermission(session, project, "write")
      return memoryPublication.resumePublicationAndApplyCommandChange(project, async () => {
        await this.requireInvokingProject(grant)

        if (!await this.isInvokingTurn(grant)) throw new Error("This turn is not the invoking command.")

      }, async () => {
        const progress = await grant.workflow.advance(request.workRequest(), grant.parentModel)

        if (this.isCommandComplete(progress) && this.findActiveCommand(session.id) === grant) {
          const summaryInstructions = {
            "build-memory": "Report the returned changes, map, coverage and limitations when present. Link only published notes.",
            quickstart: "Link the starter note if present; otherwise explain why none was published.",
            remember: "Link the saved memory and notes actually changed. Report removed paths as text.",
            "review-changes": "Identify the repository and commits actually examined (first and last SHA and count for consecutive first-parent commits). Disclose the scope limitation if the branch start was not established and any omitted material. Link changedNotes with what changed, or say no notes changed."
          }[grant.command]
          this.commandTurns.set(session.id, { status: "completed", commandId: grant.commandId, coordinatorInstructions: `Report the completed tool result in English. ${summaryInstructions} ${this.finalLinkInstructions(project)}` })
        }

        return progress
      })
    }

    await this.requireProjectPermission(session, project, "read")
    await projectStorage.requirePublished(project)

    if (toolName === tools.search.name) return projectNotes.search(project, request.readSearchRequest())

    const { notePath, offset } = request.readNotePageRequest()
    const markdown = await projectStorage.readNote(project, notePath)

    if (markdown === null) return "No memory at this path."

    const end = offset + 16000
    return { notePath, noteUrl: pathToFileURL(path.join(project.notesDirectory, notePath)).href, displayName: project.displayName, checkout: project.checkout, text: markdown.slice(offset, end), next: end < markdown.length ? end : null }
  }

  private async requireInvokingProject(grant: Pick<CommandGrantType, "session" | "project">) {
    const currentSession = await this.context.session.get({ sessionID: grant.session.id })

    if (currentSession.location.directory !== grant.session.location.directory) throw new Error("The invoking session moved. Start the command again.")

    const project = await projectCheckout.locate(currentSession.location.directory, this.context.options)

    if (!this.isSameMemory(project, grant.project)) throw new Error("The invoking project's root, identity or Markdown home changed. Start the command again.")

  }

  private isSameMemory(firstProject: ProjectHomeType, secondProject: ProjectHomeType) {
    return firstProject.checkout === secondProject.checkout && firstProject.projectKey === secondProject.projectKey && firstProject.storageDirectory === secondProject.storageDirectory && firstProject.notesDirectory === secondProject.notesDirectory
  }

  private async requireProjectPermission(session: SessionInfo, project: ProjectHomeType, operation: "read" | "write") {
    await this.context.permission.assert({ sessionID: session.id, agent: session.agent, action: `inmemoria_${operation}`, resources: [project.projectKey], save: [project.projectKey] })
  }

  private isCommandComplete(commandResponse: unknown) {

    if (commandResponse === null || typeof commandResponse !== "object") return false

    if (!("done" in commandResponse)) return false

    return Boolean(commandResponse.done)
  }
}

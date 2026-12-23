import { OpenCode } from "@opencode/client"
import type { OpenCodeClient, SessionInfo, SessionMessageAssistantTool, SessionMessageInfo } from "@opencode/client"
import { Service } from "@opencode/client/service"
import { omitCredentials } from "../privacy.ts"
import type { TranscriptEntryType } from "../types/project.ts"

export class SessionHistory {
  private client?: OpenCodeClient

  async connect(session: SessionInfo) {
    const endpoint = await Service.discover()

    if (!endpoint) throw new Error("Cannot read persisted messages: the authenticated local OpenCode service is unavailable.")

    this.client = OpenCode.make({ baseUrl: endpoint.url, headers: Service.headers(endpoint) })
    const persisted = await this.client.session.get({ sessionID: session.id })

    if (persisted.projectID !== session.projectID || persisted.location.directory !== session.location.directory) throw new Error("Session location differs on the registered service.")

  }

  async readLatestUserMessage(sessionId: string) {
    const messagePage = await this.requireConnectedClient().message.list({ sessionID: sessionId, type: "user", order: "desc", limit: 1 })
    const latestMessage = messagePage.data[0]

    if (latestMessage?.type !== "user") return undefined

    return latestMessage
  }

  async readCompactionCount(sessionId: string): Promise<number | null> {
    const client = this.requireConnectedClient()
    let compactionCount = 0
    let cursor: string | undefined

    try {

      while (true) {
        const page = await client.message.list({ sessionID: sessionId, type: "compaction", cursor, limit: 32 })

        for (const message of page.data) {

          if (message.type === "compaction" && message.status === "failed") continue

          if (message.type !== "compaction" || message.status !== "completed") return null

          compactionCount++
        }

        if (!page.cursor.next) return compactionCount

        cursor = page.cursor.next
      }

    } catch {
      // An unavailable compaction history requires a transcript review.
      return null
    }
  }

  async readSessionTranscript(sessionId: string, cutoff: number): Promise<TranscriptEntryType[]> {
    const transcriptEntries: TranscriptEntryType[] = []
    let isCommandTurn = false
    let isReviewTurn = false
    let messagePage = await this.requireConnectedClient().message.list({
      sessionID: sessionId, limit: 32, order: "asc"
    })

    while (true) {

      for (const message of messagePage.data) {

        if (message.time.created > cutoff) return transcriptEntries

        if (message.type === "user") {
          isCommandTurn = Boolean(message.metadata?.inmemoriaCommand)
          isReviewTurn = isCommandTurn && typeof message.metadata?.inmemoriaReview === "string"
        }

        if (isReviewTurn) {
          this.appendReviewReceiptTo(message, transcriptEntries)
          continue
        }

        if (!isCommandTurn) this.appendSubstantiveMessageTo(message, transcriptEntries)

      }

      const nextPageCursor = messagePage.cursor.next

      if (!nextPageCursor) return transcriptEntries

      messagePage = await this.requireConnectedClient().message.list({
        sessionID: sessionId, limit: 32, cursor: nextPageCursor
      })
    }

  }

  private appendReviewReceiptTo(message: SessionMessageInfo, transcriptAccumulator: TranscriptEntryType[]) {

    if (message.type === "user") {
      const request = `${message.text}\nComparison: ${message.metadata?.inmemoriaReview}`
      transcriptAccumulator.push({ messageId: message.id, role: message.type, text: omitCredentials(request) })
      return
    }

    if (message.type !== "assistant") return

    const lastTool = message.content.findLastIndex(part => part.type === "tool")
    const receipt = message.content.slice(lastTool + 1).filter(part => part.type === "text").map(part => part.text).join("\n")

    if (receipt.trim()) transcriptAccumulator.push({ messageId: message.id, role: message.type, text: omitCredentials(receipt) })

  }

  private requireConnectedClient() {

    if (!this.client) throw new Error("Session history is not connected.")

    return this.client
  }

  private appendSubstantiveMessageTo(message: SessionMessageInfo, transcriptAccumulator: TranscriptEntryType[]) {
    const messageText = this.extractSubstantiveText(message)

    if (!messageText) return

    transcriptAccumulator.push({ messageId: message.id, role: message.type, text: omitCredentials(messageText) })
  }

  private extractSubstantiveText(message: SessionMessageInfo) {

    if (message.type === "user") {
      const transcriptLines = [message.text]

      for (const attachment of message.files ?? []) {
        transcriptLines.push(`Attachment: ${attachment.name ?? "(unnamed)"}`)
      }

      return transcriptLines.join("\n")
    }

    if (message.type === "shell") return `Shell command: ${message.command}; status: ${message.status}; exit: ${message.exit ?? "unknown"}`

    if (message.type !== "assistant") return ""

    const statements = []

    for (const part of message.content) {

      if (part.type === "text") statements.push(part.text)

      if (part.type === "tool") statements.push(this.describeToolEvidence(part))

    }

    if (message.snapshot?.files?.length) statements.push(`Changed paths: ${message.snapshot.files.join(", ")}`)

    return statements.join("\n")
  }

  private describeToolEvidence(part: SessionMessageAssistantTool) {
    const state = part.state
    const description = `Tool ${part.name}: ${state.status}`

    if (state.status === "error") return `${description}: ${state.error?.message ?? "failed"}`

    if (state.status !== "completed") return description

    const evidenceLines: string[] = []

    for (const content of state.content ?? []) {

      if (content.type === "text") evidenceLines.push(content.text)

    }

    return `${description}\n${evidenceLines.join("\n")}`
  }
}

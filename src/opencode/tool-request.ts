import type { BusinessAnswerType, WorkRequestType } from "../types/project.ts"

export class ToolRequest {
  private readonly fields: Record<string, unknown>

  constructor(fields: unknown) {

    if (!this.hasNamedFields(fields)) throw new Error("Expected named InMemoria tool arguments.")

    this.fields = fields
  }

  readSearchRequest() {
    const offset = this.pageOffset()
    const query = this.requiredText("query")
    const history = this.fields.history === true
    return { query, history, offset }
  }

  readNotePageRequest() {
    const offset = this.pageOffset()
    const notePath = this.requiredText("notePath")
    return { notePath, offset }
  }

  workRequest(): WorkRequestType {
    const action = this.requiredText("action")

    switch (action) {
      case "next":
        return { action }
      case "bind":
        return { action, lotId: this.requiredText("lotId"), childSessionId: this.requiredText("childSessionId") }
      case "report":
        return { action, lotId: this.requiredText("lotId") }
      case "reports":
      case "paths":
      case "pending":
      case "commits":
        return { action, offset: this.pageOffset() }
      case "transcript":
        return { action, offset: this.pageOffset(), query: this.fields.query === undefined ? undefined : this.requiredText("query") }
      case "changes":
        return { action, commit: this.requiredText("commit"), offset: this.pageOffset() }
      case "diff":
        return { action, commit: this.requiredText("commit"), sourcePath: this.requiredText("sourcePath"), offset: this.pageOffset() }
      case "source":
        return { action, sourcePath: this.requiredText("sourcePath"), offset: this.pageOffset() }
      case "classify":
        return { action, lotId: this.requiredText("lotId"), findingQuestions: this.readEntries("findingQuestions").map(entry => ({
          findingNumber: Number(entry.fields.findingNumber), question: entry.requiredText("question")
        })) }
      case "answers":
        return { action, answers: this.readEntries("answers").map(entry => entry.readBusinessAnswer()) }
      case "archive":
        return { action, notePath: this.requiredText("notePath") }
      case "drafted":
        return { action, notePath: this.requiredText("notePath"), offset: this.pageOffset() }
      case "remove":
        return { action, notePath: this.requiredText("notePath"), evidence: this.requiredText("evidence") }
      case "finish":
        return { action, questions: this.optionalTextList("questions") }
      case "save":
        return { action, ...this.noteContent() }
      case "draft":
        return {
          action, ...this.noteContent(), type: this.requiredText("type"),
          notePath: this.requiredText("notePath"), aliases: this.optionalTextList("aliases"), question: this.readDraftQuestion()
        }
      default:
        throw new Error("Unknown InMemoria command action.")
    }

  }

  private pageOffset(): number {
    const offset = this.fields.offset ?? 0

    if (typeof offset !== "number" || !Number.isSafeInteger(offset) || offset < 0) {
      throw new Error("Expected a non-negative integer offset.")
    }

    return offset
  }

  private readEntries(fieldName: string) {
    const entries = this.fields[fieldName]

    if (!Array.isArray(entries)) throw new Error(`Expected a list for ${fieldName}.`)

    return entries.map(entry => new ToolRequest(entry))
  }

  private readBusinessAnswer(): BusinessAnswerType {
    const findingIds = this.optionalTextList("findingIds")

    if (!findingIds?.length) throw new Error("Identify the findings answered by this passage or uncertainty.")

    if (this.fields.uncertainty !== undefined) {

      if (this.fields.notePath !== undefined || this.fields.passage !== undefined) throw new Error("Supply an answer passage or an uncertainty, not both.")

      return { findingIds, uncertainty: this.requiredText("uncertainty") }
    }

    const replacementSource = this.fields.replacementSource === undefined ? undefined : this.requiredText("replacementSource")
    return { findingIds, notePath: this.requiredText("notePath"), passage: this.requiredText("passage"), replacementSource }
  }

  private requiredText(fieldName: string): string {
    const value = this.fields[fieldName]

    if (typeof value !== "string" || !value.length) throw new Error(`Expected text for ${fieldName}.`)

    return value
  }

  private noteContent() {
    return { title: this.requiredText("title"), summary: this.requiredText("summary"), body: this.requiredText("body") }
  }

  private readDraftQuestion(): string | undefined {

    if (this.fields.question === undefined) return undefined

    const question = this.requiredText("question").trim()

    const hasLineBreak = question.includes("\r") || question.includes("\n")

    if (question.length === 0 || hasLineBreak) throw new Error("Expected a single-line navigation question.")

    return question
  }

  private optionalTextList(fieldName: string): string[] | undefined {
    const value = this.fields[fieldName]

    if (value === undefined) return undefined

    if (!Array.isArray(value) || !value.every(item => typeof item === "string")) throw new Error(`Expected a text list for ${fieldName}.`)

    return value
  }

  private hasNamedFields(fields: unknown): fields is Record<string, unknown> {
    return typeof fields === "object" && fields !== null && !Array.isArray(fields)
  }
}

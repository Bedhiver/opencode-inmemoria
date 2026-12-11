import { projectNotes } from "../memory/notes.ts"
import { projectStorage } from "../memory/storage.ts"
import { omitCredentials } from "../privacy.ts"
import type { BusinessAnswerType, BusinessQuestionProgressType, FindingQuestionType, FindingReportType, ProjectHomeType, QuestionReviewRequestType } from "../types/project.ts"

export class BusinessQuestions {
  constructor(
    private readonly reports: Record<string, FindingReportType>,
    private readonly progress: BusinessQuestionProgressType
  ) {}

  async reconcile(request: QuestionReviewRequestType, project: ProjectHomeType, drafts: Map<string, string>) {

    if (request.action === "classify") {
      this.recordLegacyQuestions(request.lotId, request.findingQuestions)
      return
    }

    if (request.action === "answers") {
      const notes = await this.readAnswerNotes(project, drafts, request.answers)
      this.recordAnswers(request.answers, notes)
      return
    }

    const notes = await this.readAnswerNotes(project, drafts, Object.values(this.progress.answersByFinding))
    return this.remainingWork(notes, request.action === "pending" ? request.offset : 0)
  }

  private async readAnswerNotes(project: ProjectHomeType, drafts: Map<string, string>, answers: Iterable<{ notePath: string } | { uncertainty: string }>) {
    const notes = new Map(drafts)

    for (const answer of answers) {

      if (!("notePath" in answer) || notes.has(answer.notePath)) continue

      if (!projectNotes.isCoreSubjectPath(answer.notePath)) throw new Error("An answer must point to a core subject.")

      const markdown = await projectStorage.readNote(project, answer.notePath)

      if (markdown !== null) notes.set(answer.notePath, markdown)

    }

    return notes
  }

  private recordLegacyQuestions(lotId: string, findingQuestions: FindingQuestionType[]) {
    const report = this.reports[lotId]

    if (!report || report.identifiesBusinessQuestions || Object.hasOwn(this.progress.questionsByLegacyLot, lotId)) throw new Error("Expected a legacy report awaiting classification.")

    const seenNumbers = new Set<number>()

    for (const { findingNumber, question } of findingQuestions) {

      if (!Number.isSafeInteger(findingNumber) || !report.findings[findingNumber - 1] || !question.trim() || seenNumbers.has(findingNumber)) throw new Error("Use one supported question per identified finding, numbered from 1.")

      seenNumbers.add(findingNumber)
    }

    this.progress.questionsByLegacyLot[lotId] = findingQuestions.map(entry => ({ ...entry, question: omitCredentials(entry.question.trim()) }))
  }

  private recordAnswers(answers: BusinessAnswerType[], notes: Map<string, string>) {
    const questions = this.collectQuestions()

    for (const answer of answers) {
      const destination = "uncertainty" in answer
        ? { uncertainty: omitCredentials(answer.uncertainty.trim()) }
        : { notePath: answer.notePath, passage: omitCredentials(answer.passage.trim()) }

      if ("uncertainty" in destination && !destination.uncertainty) throw new Error("Describe the missing or conflicting evidence.")

      if ("notePath" in answer && !this.hasPassage(notes, answer.notePath, answer.passage.trim())) throw new Error(`Answer passage missing from ${answer.notePath}. Draft the answer or quote its exact body text.`)

      for (const findingId of answer.findingIds) {

        if (!questions.has(findingId)) throw new Error(`Unknown business question: ${findingId}.`)

        this.progress.answersByFinding[findingId] = destination
      }

    }

  }

  private remainingWork(notes: Map<string, string>, offset: number) {
    const legacyLots = Object.entries(this.reports).filter(([lotId, report]) =>
      report.findings.length && !report.identifiesBusinessQuestions && !Object.hasOwn(this.progress.questionsByLegacyLot, lotId)
    ).map(([lotId]) => lotId)
    const pending = []
    const unresolved = new Set<string>()

    for (const [findingId, question] of this.collectQuestions()) {
      const answer = this.progress.answersByFinding[findingId]

      if (answer && "uncertainty" in answer) {
        unresolved.add(`${question} ${answer.uncertainty}`)
        continue
      }

      if (answer && this.hasPassage(notes, answer.notePath, answer.passage)) continue

      pending.push({ findingId, question })
    }

    return { legacyLots: legacyLots.slice(offset, offset + 25), remainingLegacyLots: legacyLots.length, pending: pending.slice(offset, offset + 50), remainingQuestions: pending.length, unresolved: [...unresolved] }
  }

  private collectQuestions() {
    const questions = new Map<string, string>()

    for (const [lotId, report] of Object.entries(this.reports)) {
      const entries = this.progress.questionsByLegacyLot[lotId] ?? report.findings.map((finding, index) => ({
        findingNumber: index + 1, question: finding.businessQuestion
      }))

      for (const entry of entries) {

        if (entry.question) questions.set(`${lotId}:${entry.findingNumber}`, entry.question)

      }

    }

    return questions
  }

  private hasPassage(notes: Map<string, string>, notePath: string, passage: string) {
    const markdown = notes.get(notePath)
    return Boolean(passage && markdown && projectNotes.isCoreSubjectPath(notePath) && projectNotes.bodyWithoutHeader(markdown).includes(passage))
  }
}

import { omitCredentials } from "../privacy.ts"
import type { ExplorerCoverageType, ExplorerFindingType } from "../types/project.ts"

type ReadingLotType = { lotId: string; paths: string[] }

class ExplorerReportReader {
  readEvidence(report: unknown, lot: ReadingLotType) {

    if (!this.isReportObject(report) || report.lotId !== lot.lotId) throw new Error("Report does not identify its assigned lot.")

    const coverage = this.readCoverage(report.coverage, lot)
    const findings = this.readFindings(report.findings, lot, coverage)
    return { coverage, findings, identifiesBusinessQuestions: true }
  }

  private readCoverage(entries: unknown, lot: ReadingLotType): ExplorerCoverageType[] {

    if (!Array.isArray(entries)) throw new Error("Report needs a coverage list.")

    const pathsAwaitingCoverage = new Set(lot.paths)
    const coverage: ExplorerCoverageType[] = []

    for (const entry of entries) {

      if (!this.isReportObject(entry)) throw new Error("Invalid coverage entry.")

      const sourcePath = this.resolveSourcePath(entry.fileNumber, lot)
      const { status, detail = "" } = entry

      if (!pathsAwaitingCoverage.has(sourcePath)) throw new Error(`Duplicate coverage for file ${entry.fileNumber}.`)

      pathsAwaitingCoverage.delete(sourcePath)

      if (status !== "examined" && status !== "partial" && status !== "unread") throw new Error("Unknown coverage status.")

      if (typeof detail !== "string" || (status !== "examined" && !detail.trim())) throw new Error("Partial and unread files need ranges or reasons.")

      coverage.push({ path: sourcePath, status, detail: omitCredentials(detail) })
    }

    if (pathsAwaitingCoverage.size > 0) throw new Error("Coverage omits assigned files.")

    return coverage
  }

  private readFindings(entries: unknown, lot: ReadingLotType, coverage: ExplorerCoverageType[]): ExplorerFindingType[] {

    if (!Array.isArray(entries)) throw new Error("Report needs a findings list.")

    const citablePaths = new Set<string>()

    for (const entry of coverage) {

      if (entry.status !== "unread") citablePaths.add(entry.path)

    }
    const findings = []

    for (const entry of entries) {

      if (!this.isReportObject(entry)) throw new Error("Invalid finding.")

      const { subject, claim, fileNumbers } = entry
      const businessQuestion = entry.businessQuestion

      if (businessQuestion !== undefined && (typeof businessQuestion !== "string" || !businessQuestion.trim())) throw new Error("Expected a nonempty business question.")

      if (typeof subject !== "string" || !subject.trim() || typeof claim !== "string" || !claim.trim()) throw new Error("Findings need a subject and claim.")

      if (!Array.isArray(fileNumbers) || !fileNumbers.length) throw new Error("Findings need cited file numbers.")

      const paths = fileNumbers.map(fileNumber => this.resolveSourcePath(fileNumber, lot))

      if (paths.some(sourcePath => !citablePaths.has(sourcePath))) throw new Error("Finding cites an unread file.")

      findings.push({ subject: omitCredentials(subject), claim: omitCredentials(claim), paths, businessQuestion: businessQuestion && omitCredentials(businessQuestion.trim()) })
    }

    return findings
  }

  private resolveSourcePath(fileNumber: unknown, lot: ReadingLotType) {

    if (typeof fileNumber !== "number" || !Number.isSafeInteger(fileNumber)) throw new Error("Expected an integer file number from the assignment.")

    const sourcePath = lot.paths[fileNumber - 1]

    if (!sourcePath) throw new Error(`File number ${fileNumber} is outside the assignment.`)

    return sourcePath
  }

  private isReportObject(value: unknown): value is Record<string, unknown> {
    return typeof value === "object" && value !== null && !Array.isArray(value)
  }
}

export const explorerReportReader = new ExplorerReportReader()

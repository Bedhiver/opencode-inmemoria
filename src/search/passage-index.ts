import { CryptoHasher } from "bun"
import type { ProjectHomeType } from "../types/project.ts"
import type { IndexedPassageType } from "../types/search.ts"
import { embeddings } from "./embeddings.ts"
import { indexFiles } from "./index-files.ts"

type NoteSourceType = { notePath: string; noteHash: string; markdown: string; title: string }
type PassageRangeType = { start: number; end: number }
type IndexingContextType = { project: ProjectHomeType; previous: Map<string, Float32Array> }

class PassageIndex {
  async refresh(project: ProjectHomeType, notes: Map<string, string>) {
    const saved = await indexFiles.read(project)
    const previous = new Map(saved.map(passage => [passage.contentHash, passage.vector]))
    const unchanged = Map.groupBy(saved, passage => passage.notePath)
    const passages: IndexedPassageType[] = []
    let indexedNotes = 0

    for (const [notePath, markdown] of notes) {

      // Folder indexes repeat summaries from other notes. Keep them lexical
      // so they cannot outrank the underlying subjects or session accounts.
      if (notePath === "index.md" || notePath.endsWith("/index.md") || !markdown.trim()) continue

      indexedNotes++
      const noteHash = CryptoHasher.hash("sha256", markdown, "hex")
      const existing = unchanged.get(notePath)

      if (existing?.[0]?.noteHash === noteHash) {
        passages.push(...existing)
        continue
      }

      const title = markdown.match(/^title: (.+)$/m)?.[1]?.slice(0, 120) ?? ""
      const note = { notePath, noteHash, markdown, title }

      for (const section of this.sections(markdown)) {
        passages.push(...await this.embedPassages(note, section, { project, previous }))
      }

    }

    await indexFiles.save(project, passages)
    return { notes: indexedNotes, passages: passages.length }
  }

  private sections(markdown: string) {
    const sections = []
    let start = 0
    let fence = ""

    for (const marker of markdown.matchAll(/^ {0,3}(`{3,}|~{3,}|#{1,6}\s)/gm)) {
      const delimiter = marker[1]!

      if (fence) {

        if (delimiter.startsWith(fence)) fence = ""

        continue
      }

      if (!delimiter.startsWith("#")) {
        fence = delimiter
        continue
      }

      const previous = markdown.slice(start, marker.index).trim()

      if (previous && !/^#{1,6} [^\r\n]+$/.test(previous)) {
        sections.push({ start, end: marker.index })
      }

      start = marker.index
    }

    sections.push({ start, end: markdown.length })
    return sections
  }

  private async embedPassages(note: NoteSourceType, range: PassageRangeType, context: IndexingContextType): Promise<IndexedPassageType[]> {
    const { notePath, noteHash, markdown, title } = note
    const { start, end } = range
    const source = markdown.slice(start, end)

    if (!source.trim()) return []

    // Bound tokenizer work even for long, unbroken sections. The tokenizer
    // decides whether each candidate actually fits the 512-token model limit.
    if (source.length <= 2048) {
      const text = `${title}\n${source.trim()}`
      const contentHash = CryptoHasher.hash("sha256", text, "hex")
      const vector = context.previous.get(contentHash) ?? await embeddings.embed({
        storageDirectory: context.project.storageDirectory, kind: "passage", text
      })

      if (vector) return [{ notePath, noteHash, contentHash, start, end, vector }]

    }

    if (source.length < 2) throw new Error(`Unable to split a passage in ${notePath}.`)

    const split = start + this.passageBoundary(source)
    const first = await this.embedPassages(note, { start, end: split }, context)
    const second = await this.embedPassages(note, { start: split, end }, context)
    return first.concat(second)
  }

  private passageBoundary(source: string) {
    const middle = Math.floor(source.length / 2)

    for (const separator of ["\n\n", "\n", " "]) {
      const boundary = source.lastIndexOf(separator, middle)

      if (boundary > middle / 2) return boundary

    }

    if (middle > 1 && /[\uDC00-\uDFFF]/.test(source[middle]!)) return middle - 1

    return middle
  }
}

export const passageIndex = new PassageIndex()

import { CryptoHasher } from "bun"
import type { ProjectHomeType } from "../types/project.ts"
import type { IndexedPassageType, SearchMatchType } from "../types/search.ts"
import { embeddings } from "./embeddings.ts"
import { indexFiles } from "./index-files.ts"

class HybridSearch {
  async rank(project: ProjectHomeType, query: string, notes: Map<string, string>) {
    const textMatches = this.rankByText(notes, query)
    const semanticMatches = await this.rankByMeaning(project, query, notes)

    if (!semanticMatches.length) return textMatches

    const combined = new Map<string, SearchMatchType>()
    this.mergeRanksInto(combined, textMatches, 0.4)
    this.mergeRanksInto(combined, semanticMatches, 0.6)
    this.prioritizeExactIdentifiersIn(combined, notes, query)
    return this.highestScoresFirst([...combined.values()])
  }

  private prioritizeExactIdentifiersIn(matchesTarget: Map<string, SearchMatchType>, notes: Map<string, string>, query: string) {
    const identifiers = this.technicalIdentifiers(query)

    if (!identifiers.length) return

    for (const [notePath, markdown] of notes) {

      for (const identifier of identifiers) {
        const exact = identifier.exec(markdown)

        if (!exact) continue

        // A match in both rankings scores at most 1/61. One exact
        // technical identifier takes precedence over that maximum.
        const score = (matchesTarget.get(notePath)?.score ?? 0) + 1 / 60
        const passage = markdown.slice(Math.max(0, exact.index - 100), exact.index + 300)
        matchesTarget.set(notePath, { notePath, score, passage })
      }

    }

  }

  private rankByText(notes: Map<string, string>, query: string) {
    const terms = query.toLowerCase().match(/\S+/g) ?? []
    const matches: SearchMatchType[] = []

    for (const [notePath, markdown] of notes) {
      const searchable = markdown.toLowerCase()
      const score = terms.filter(term => searchable.includes(term)).length

      if (!score) continue

      const passage = markdown.split("\n").find(line => !line.startsWith("summary:") && terms.some(term => line.toLowerCase().includes(term)))
      matches.push({ notePath, score, passage: passage?.slice(0, 400) })
    }

    return this.highestScoresFirst(matches)
  }

  private async rankByMeaning(project: ProjectHomeType, query: string, notes: Map<string, string>) {
    const passages = await indexFiles.read(project)

    if (!passages.length) return []

    const currentHashes = new Map<string, string>()

    for (const [notePath, markdown] of notes) {
      currentHashes.set(notePath, CryptoHasher.hash("sha256", markdown, "hex"))
    }

    const current = passages.filter(passage => currentHashes.get(passage.notePath) === passage.noteHash)

    if (!current.length) return []

    try {
      const vector = await embeddings.embed({ storageDirectory: project.storageDirectory, kind: "query", text: query })

      if (!vector) return []

      return this.bestPassages(current, vector, notes)
    } catch (error) {
      console.warn("InMemoria is using text search. Run /inmemoria:reindex to restore semantic search.", error)
      return []
    }
  }

  private bestPassages(passages: IndexedPassageType[], queryVector: Float32Array, notes: Map<string, string>) {
    const best = new Map<string, SearchMatchType>()

    for (const { notePath, vector, start, end } of passages) {
      // Both vectors have unit length, so their dot product is cosine similarity.
      let score = 0

      for (let i = 0; i < vector.length; i++) {
        score += queryVector[i]! * vector[i]!
      }

      if (score <= (best.get(notePath)?.score ?? 0)) continue

      const source = notes.get(notePath)!.slice(start, end).trim()
      const passage = source.replace(/^---\r?\n[\s\S]*?\n---(?:\r?\n|$)/, "").trim().slice(0, 400)
      best.set(notePath, { notePath, score, passage })
    }

    return this.highestScoresFirst([...best.values()]).slice(0, 20)
  }

  private mergeRanksInto(matchesAccumulator: Map<string, SearchMatchType>, ranked: SearchMatchType[], weight: number) {
    let rank = 0

    for (const [position, match] of ranked.entries()) {

      if (match.score !== ranked[position - 1]?.score) rank = position + 1

      const previous = matchesAccumulator.get(match.notePath)
      const score = (previous?.score ?? 0) + weight / (60 + rank)
      matchesAccumulator.set(match.notePath, { ...match, score, passage: match.passage || previous?.passage })
    }

  }

  private technicalIdentifiers(query: string) {
    const identifiers = []
    const words = query.match(/\w+(?:[./:-][\w-]+)*/g) ?? []

    for (const word of new Set(words)) {

      if (!/[a-z][A-Z]|[./:_]/.test(word)) continue

      identifiers.push(new RegExp(`(?<!\\w)${word.replaceAll(".", "\\.")}(?!\\w)`, "i"))
    }

    return identifiers
  }

  private highestScoresFirst(matches: SearchMatchType[]) {
    return matches.toSorted((first, second) => second.score - first.score || first.notePath.localeCompare(second.notePath))
  }
}

export const hybridSearch = new HybridSearch()

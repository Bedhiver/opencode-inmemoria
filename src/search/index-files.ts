import { CryptoHasher, file } from "bun"
import { lstat, mkdir } from "node:fs/promises"
import path from "node:path"
import writeAtomic from "write-file-atomic"
import type { ProjectHomeType } from "../types/project.ts"
import type { IndexedPassageType } from "../types/search.ts"
import { embeddingDimensions, modelRevision } from "./model-files.ts"

type PassageReferenceType = Omit<IndexedPassageType, "vector">
type PassageIndexType = {
  version: number
  modelRevision: string
  dimensions: number
  checksum: string
  passages: PassageReferenceType[]
}

class IndexFiles {
  private readonly version = 1
  private readonly bytesPerVector = embeddingDimensions * Float32Array.BYTES_PER_ELEMENT

  async read(project: ProjectHomeType): Promise<IndexedPassageType[]> {
    try {
      const paths = await this.indexPaths(project)
      const index: PassageIndexType = await file(paths.index).json()

      if (index.version !== this.version || index.modelRevision !== modelRevision || index.dimensions !== embeddingDimensions) return []

      const vectors = await file(paths.vectors).bytes()

      if (vectors.length !== index.passages.length * this.bytesPerVector) return []

      if (this.checksum(index.passages, vectors) !== index.checksum) return []

      const stored = new DataView(vectors.buffer, vectors.byteOffset, vectors.byteLength)
      return index.passages.map((passage, position) => {
        const vector = new Float32Array(embeddingDimensions)

        for (let i = 0; i < embeddingDimensions; i++) {
          vector[i] = stored.getFloat32(position * this.bytesPerVector + i * 4, true)
        }

        return { ...passage, vector }
      })
    } catch {
      // Missing, incomplete or unreadable caches leave Markdown search available.
      return []
    }
  }

  async save(project: ProjectHomeType, passages: IndexedPassageType[]) {
    const paths = await this.indexPaths(project)
    await mkdir(paths.directory, { recursive: true, mode: 0o700 })
    const references = []
    const vectors = Buffer.alloc(passages.length * this.bytesPerVector)

    for (const [position, { vector, ...reference }] of passages.entries()) {
      references.push(reference)

      for (let i = 0; i < embeddingDimensions; i++) {
        vectors.writeFloatLE(vector[i]!, position * this.bytesPerVector + i * 4)
      }

    }

    const index: PassageIndexType = {
      version: this.version, modelRevision, dimensions: embeddingDimensions,
      checksum: this.checksum(references, vectors), passages: references
    }

    // Replace the manifest last. Readers reject a mix of two generations.
    await writeAtomic(paths.vectors, vectors, { mode: 0o600 })
    await writeAtomic(paths.index, JSON.stringify(index), { mode: 0o600 })
  }

  private checksum(passages: PassageReferenceType[], vectors: Uint8Array) {
    return new CryptoHasher("sha256").update(JSON.stringify(passages)).update(vectors).digest("hex")
  }

  private async indexPaths(project: ProjectHomeType) {
    const directory = path.join(project.commandStateDirectory, "embeddings")
    const index = path.join(directory, "index.json")
    const vectors = path.join(directory, "vectors.bin")

    for (const location of [directory, index, vectors]) {
      const status = await lstat(location, { throwIfNoEntry: false })

      if (status?.isSymbolicLink()) throw new Error("Linked search index paths are not supported.")

    }

    return { directory, index, vectors }
  }
}

export const indexFiles = new IndexFiles()

import { Worker } from "node:worker_threads"
import type { EmbeddingRequestType, EmbeddingReplyType } from "../types/search.ts"

class Embeddings {
  private worker?: Worker
  private storageDirectory?: string
  private idleTimer?: ReturnType<typeof setTimeout>
  private pending = Promise.resolve()

  async prepareModel(storageDirectory: string) {
    await this.queueRequest({ kind: "prepare", storageDirectory })
  }

  embed(request: Exclude<EmbeddingRequestType, { kind: "prepare" }>) {
    return this.queueRequest(request)
  }

  private queueRequest(request: EmbeddingRequestType) {
    // One inference at a time keeps the large WASM model shared across projects.
    const embedding = this.pending.then(() => this.requestVector(request))
    this.pending = embedding.then(() => {}, () => {})
    return embedding
  }

  private async requestVector(request: EmbeddingRequestType) {
    clearTimeout(this.idleTimer)

    if (this.storageDirectory !== request.storageDirectory) this.releaseModel()

    this.storageDirectory = request.storageDirectory
    const worker = this.worker ??= new Worker(new URL("./embedding-worker.ts", import.meta.url))
    worker.ref()

    try {
      const reply = await new Promise<EmbeddingReplyType>((resolve, reject) => {
        worker.once("message", resolve)
        worker.once("error", reject)
        worker.once("exit", () => reject(new Error("Local embedding worker stopped.")))
        worker.postMessage(request)
      })

      if ("error" in reply) throw new Error(reply.error)

      this.idleTimer = setTimeout(() => this.releaseModel(), 600_000)
      this.idleTimer.unref()
      worker.unref()
      return "vector" in reply ? reply.vector : null
    } catch (error) {
      this.releaseModel()
      throw error
    } finally {
      worker.removeAllListeners("message")
      worker.removeAllListeners("error")
      worker.removeAllListeners("exit")
    }
  }

  private releaseModel() {
    this.worker?.terminate()
    this.worker = undefined
  }
}

export const embeddings = new Embeddings()

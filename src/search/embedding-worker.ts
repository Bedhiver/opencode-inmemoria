import { parentPort } from "node:worker_threads"
import { Tokenizer } from "@huggingface/tokenizers"
import { env as inferenceSettings, InferenceSession, Tensor } from "onnxruntime-web"
import { embeddingDimensions, embeddingModelName, modelFiles } from "./model-files.ts"
import type { EmbeddingRequestType, EmbeddingReplyType } from "../types/search.ts"

class MultilingualEmbeddings {
  private model?: { tokenizer: Tokenizer; session: InferenceSession }

  constructor() {
    inferenceSettings.wasm.numThreads = 1
    parentPort?.on("message", async (request: EmbeddingRequestType) => {
      try {
        parentPort?.postMessage(await this.embed(request))
      } catch (error) {
        parentPort?.postMessage({ error: error instanceof Error ? error.message : String(error) })
      }
    })
  }

  private async embed(request: EmbeddingRequestType): Promise<EmbeddingReplyType> {
    this.model ??= await this.loadModel(request)

    if (request.kind === "prepare") return { ready: true }

    const { tokenizer, session } = this.model
    const encoded = tokenizer.encode(`${request.kind}: ${request.text}`, {
      truncation: request.kind === "query", max_length: 512
    })

    if (encoded.ids.length > 512) return { tooLong: true }

    const representations = await session.run({
      input_ids: this.tokenTensor(encoded.ids),
      attention_mask: this.tokenTensor(encoded.attention_mask)
    })
    const tokenVectors = representations.last_hidden_state?.data

    if (!(tokenVectors instanceof Float32Array) || tokenVectors.length !== encoded.ids.length * embeddingDimensions) {
      throw new Error(`Unexpected ${embeddingModelName} output.`)
    }

    return { vector: this.normalizedMean(tokenVectors, encoded.attention_mask) }
  }

  private async loadModel(request: EmbeddingRequestType) {
    const files = await modelFiles.loadOrDownload(request.storageDirectory, request.kind !== "query")
    const tokenizer = new Tokenizer(files.tokenizer, files.configuration)
    const session = await InferenceSession.create(files.weights, { executionProviders: ["wasm"] })
    return { tokenizer, session }
  }

  private tokenTensor(values: number[]) {
    return new Tensor("int64", BigInt64Array.from(values, BigInt), [1, values.length])
  }

  private normalizedMean(tokenVectors: Float32Array, attentionMask: number[]) {
    const vector = new Float32Array(embeddingDimensions)

    for (const [tokenIndex, included] of attentionMask.entries()) {

      if (!included) continue

      for (let i = 0; i < embeddingDimensions; i++) {
        vector[i] = vector[i]! + tokenVectors[tokenIndex * embeddingDimensions + i]!
      }

    }

    // Dividing by the token count cancels out during normalization.
    const length = Math.hypot(...vector)

    if (!length || !Number.isFinite(length)) throw new Error("Invalid embedding length.")

    return vector.map(component => component / length)
  }
}

new MultilingualEmbeddings()

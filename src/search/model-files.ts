import { CryptoHasher, file } from "bun"
import { lstat, mkdir } from "node:fs/promises"
import path from "node:path"
import writeAtomic from "write-file-atomic"

export const modelRevision = "d128750597153bb5987e10b1c3493a34e5a4502a"
export const embeddingDimensions = 768
export const embeddingModelName = "multilingual-e5-base"

const expectedHashes = {
  "tokenizer.json": "62c24cdc13d4c9952d63718d6c9fa4c287974249e16b7ade6d5a85e7bbb75626",
  "tokenizer_config.json": "efb5c0d09722e5fe59a462cd2a9976ee216d55b037597d997cd3fe833216da15",
  "model.onnx": "84a4d426f7e87a6bf5bf195f0bae2c4a7d15f675b23ca96f42fab8326d7a77aa"
}

class ModelFiles {
  async loadOrDownload(storageDirectory: string, allowDownload: boolean) {
    const modelsDirectory = path.join(storageDirectory, "models")
    const directory = path.join(modelsDirectory, embeddingModelName)

    for (const folder of [modelsDirectory, directory]) {

      if (allowDownload) await mkdir(folder, { recursive: true, mode: 0o700 })

      if (!(await lstat(folder)).isDirectory()) throw new Error(`Expected a local model directory at ${folder}.`)

    }

    const tokenizer = await this.readOrDownload(directory, "tokenizer.json", allowDownload)
    const configuration = await this.readOrDownload(directory, "tokenizer_config.json", allowDownload)
    const weights = await this.readOrDownload(directory, "model.onnx", allowDownload)
    const decoder = new TextDecoder()

    return { tokenizer: JSON.parse(decoder.decode(tokenizer)), configuration: JSON.parse(decoder.decode(configuration)), weights }
  }

  private async readOrDownload(directory: string, name: keyof typeof expectedHashes, allowDownload: boolean) {
    const destination = path.join(directory, name)
    const status = await lstat(destination, { throwIfNoEntry: false })

    if (status) {

      if (!status.isFile()) throw new Error(`Expected a regular file at ${destination}.`)

      const cached = await file(destination).bytes()

      if (CryptoHasher.hash("sha256", cached, "hex") === expectedHashes[name]) return cached

    }

    if (!allowDownload) throw new Error(`Missing or invalid ${name}. Run /inmemoria:reindex.`)

    const remotePath = name === "model.onnx" ? "onnx/model.onnx" : name
    const modelUrl = `https://huggingface.co/intfloat/${embeddingModelName}/resolve/${modelRevision}/${remotePath}`
    const response = await fetch(modelUrl, { signal: AbortSignal.timeout(300_000) })

    if (!response.ok) throw new Error(`Failed to download ${name}: HTTP ${response.status}.`)

    const downloaded = new Uint8Array(await response.arrayBuffer())

    if (CryptoHasher.hash("sha256", downloaded, "hex") !== expectedHashes[name]) throw new Error(`Invalid download for ${name}.`)

    await writeAtomic(destination, Buffer.from(downloaded.buffer), { mode: 0o600 })
    return downloaded
  }
}

export const modelFiles = new ModelFiles()

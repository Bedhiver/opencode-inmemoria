# Changelog

## [1.4.0](https://github.com/Bedhiver/opencode-inmemoria/releases/tag/v1.4.0) - 2026-12-24

### Local hybrid search

`inmemoria_search` now finds passages by meaning as well as by keyword. For example, asking “Will the assistant remember what we discussed in another worktree?” can surface a note about project identity. Exact technical identifiers such as `src/memory/notes.ts` get priority.

Ask questions in your preferred language. InMemoria instructs the assistant to search in English, preserve project names and identifiers, and answer in your language. Saved sessions remain searchable separately from current knowledge and initiatives.

### Upgrading an existing project

Run **`/inmemoria:reindex`** once per project to index existing notes. The command leaves Markdown unchanged and makes no chat model request. Use it again after editing notes outside OpenCode or pulling a shared vault. InMemoria refreshes the index automatically when it publishes notes and reuses embeddings for unchanged passages.

The first indexing operation downloads about **1.13 GB** of model and tokenizer files from Hugging Face, shared across projects in the same vault. The FP32 `multilingual-e5-base` model runs locally using WebAssembly. Embedding works offline after the download and sends no notes or queries to Hugging Face. Keyword search remains available if the model or index is unavailable.

[Full changelog](https://github.com/Bedhiver/opencode-inmemoria/compare/v1.3.0...v1.4.0)

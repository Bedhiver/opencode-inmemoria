# InMemoria

**TL;DR:** InMemoria gives OpenCode a memory of the product, not just the codebase. It documents who uses the product, what they need, and which business rules the code implements. When your team explains why a workflow exists or why an idea was ruled out, `/inmemoria:memorize` keeps that reasoning available the next time you discuss a feature.

## Human-friendly guide

> [!WARNING]
> **Long waits are normal for large projects and sessions. Both commands can use a lot of tokens**, which can be expensive if you pay per token.
>
> - `/inmemoria:build-memory` can take **30 to 60 minutes** for a project with **2,000 files** at **40 tokens per second**. The model explores the code, maps the project and documents the business rules it finds.
> - `/inmemoria:memorize` reuses the current conversation when possible. When a full reread is needed, a session with **200,000 tokens of context** can take **5 to 10 minutes** to summarize and reconcile with project notes.
>
> These are rough estimates. If you want to keep costs down, start with `/inmemoria:quickstart`. You can always run a full build later.

### Install and get started

1. Open `~/.config/opencode/opencode.json` to install the plugin for all projects, or `opencode.json` in a project to install it only there.
2. Add `opencode-inmemoria@latest` to `plugins` and save the file. Keep any existing entries. The example stores your notes in `~/Documents/MyVault`; replace that path with your own folder or Obsidian vault, or omit `options` to use the default location.

   ```json
   {
     "$schema": "https://opencode.ai/config.json",
     "plugins": [
       {
         "package": "opencode-inmemoria@latest",
         "options": { "memoryDirectory": "~/Documents/MyVault" }
       }
     ]
   }
   ```

3. Open your project in OpenCode **2.3.0**. Start with `/inmemoria:quickstart` for a low-cost introduction, or `/inmemoria:build-memory` for a full exploration. Once it finishes, try asking “What is this project for, and where should I start reading?” in a new session.

**On a small budget?** `quickstart` creates one short note with the project's purpose, an annotated map, useful entry points and the limits of what was examined. As you work, use `/inmemoria:memorize` to add the rules and decisions your team actually discusses. A full build is optional: you can request it later without deleting the starter note or the knowledge added in the meantime.

**Already have notes?** Run `/inmemoria:reindex` once per project after upgrading to E5 Base. InMemoria ignores incompatible indexes and uses keyword search until the new index is ready. The first indexing operation downloads about 1.13 GB of model and tokenizer files from Hugging Face, shared across projects in the same vault. Subsequent searches work offline. No API key, database or separate service is required.

### When does it remember something?

**You choose which sessions to save.** OpenCode can read project memory during a conversation without a command. If you explain why your team abandoned a workflow, run `/inmemoria:memorize` in that session to keep the correction. If you skip it, the conversation does not change InMemoria's notes.

| Command | What it does |
| --- | --- |
| `/inmemoria:quickstart` | Creates `core/overview.md` from a small source sample in the current session. If the project already has an orientation, it skips the read and makes no model request. |
| `/inmemoria:build-memory` | Builds the initial project reference and its annotated map. On an older memory, adds a missing map and uses retained reports to fill gaps in business answers. |
| `/inmemoria:review-changes <commit or branch>` | Reads a local Git change, updates the affected notes, and links to what changed. |
| `/inmemoria:memorize` | Saves a summary of the current session and updates the relevant project notes or initiatives. |
| `/inmemoria:reindex` | Refreshes the search index from existing notes, including session memories. Leaves Markdown unchanged and makes no chat model request. |

Git resolves the commit or branch in your local repository before the AI reviews the code. For example:

- `/inmemoria:review-changes a1b2c3d4` reviews one commit. An eight-character SHA prefix is enough if it is unique in your repository. If it is ambiguous, use more characters or the full SHA.
- `/inmemoria:review-changes feature/export` reviews the commits on the local branch named `feature/export`. Use its exact name. You can stay on your current branch, even if `feature/export` has already been merged.

If the reviewed code adds an export selection option, the command can update the existing export note to explain that exporting all records is still the default. The update is published immediately.

### What does the memory look like?

Each project gets a folder of **plain Markdown files**. Open `index.md` in any Markdown reader:

```text
projects/<project-name>/
  index.md       Start here to find a note.
  core/          What the team knows about the product and its code today.
  initiatives/   Changes the team is considering or working on across sessions.
  memories/      Summaries of the sessions you chose to save.
```

By default, the notes live under `~/.local/share/inmemoria/`. **You can choose your own folder**, including an existing **Obsidian vault**: set `memoryDirectory` to the vault's path (for example, `~/Documents/MyVault`). The notes appear under `projects/<project-name>/` alongside your own notes. No Obsidian plugin is required. See the [configuration example](#where-the-notes-live) or [move an existing vault](#moving-an-existing-vault).

The notes are local files. The OpenCode model you select processes the source files during exploration and the session content during memorization.

### Searching notes

Ask questions in your preferred language. InMemoria instructs the assistant to formulate every `inmemoria_search` query in English, including follow-up and history searches, and to answer in your language. Identifiers, paths, names and established domain terms keep their original spelling. Keyword matching and the embedding model receive the same English query. Exact transcript lookups during `/inmemoria:memorize` use the original wording.

InMemoria combines semantic search with keyword matching when the index is available. It gives exact technical identifiers such as `src/memory/notes.ts` priority. `inmemoria_search` searches `core/` and `initiatives/` by default. `history: true` searches only saved sessions in `memories/`.

Publishing notes automatically refreshes the index and reuses embeddings for unchanged passages. After editing Markdown in Obsidian or pulling a shared vault, use `/inmemoria:reindex`. Searches never write files or download the model. They ignore vectors for changed or deleted notes. If indexing fails, the published notes remain available through text search. Run `/inmemoria:reindex` to retry.

The [FP32 multilingual-e5-base model](https://huggingface.co/intfloat/multilingual-e5-base) runs locally through ONNX Runtime WebAssembly. Embedding the query and notes sends no text to Hugging Face. The model loads on demand and is released after ten minutes of inactivity. The first indexing operation can take a while on large vaults.

## AI-friendly guide

### How it works

- **`/inmemoria:quickstart`** lists candidate paths locally and prioritizes a root README, a manifest and likely entry points. It skips files larger than 1 MiB and sends at most six excerpts, up to 2,000 UTF-8 bytes each and 10,000 bytes of source text in total. This bounds the source sample, not the total billed tokens: conversation history, instructions, tool metadata and the reply also count. No explorer sessions, historical build reports or background build are involved. The note lists the selected files and identifies partial reads. Only a full build publishes `core/exploration-coverage.md`.
- **`/inmemoria:build-memory`** reads the selected project directory, including eligible uncommitted files. Explorers cite files by their assigned numbers; the plugin supplies paths relative to the selected root in accepted reports. A rejected report is retried independently, up to three attempts per lot, while other workers continue. If lots remain blocked, the command reports them without publishing an incomplete core. Running it again reuses accepted reports for unchanged lots. An examined lot needs no finding to count as read. The coverage note separates files read, partial reads, unread material, exclusions and unresolved questions. Once published, the initial core is not replaced by a repeated build.
- **Ask a project question** in a new session. InMemoria starts with current knowledge and relevant initiatives and falls back to historical sessions or normal project tools. Reading does not create files.
- **`/inmemoria:reindex`** requires both read and write permissions. The plugin splits Markdown sections to fit 512 tokens, embeds passages and queries with their respective E5 prefixes, and compares normalized 768-dimensional vectors by cosine similarity. Generated folder indexes remain searchable by keyword. Weighted reciprocal rank fusion combines the 20 best semantic matches (60%, one passage per note) with text matches (40%). A score indicates relative rank within a search, not factual confidence.
- **`/inmemoria:review-changes`** takes one commit SHA or local branch name. For a branch, it follows first-parent history from the recorded local creation point when that identifies a range. Otherwise it examines up to 32 recent first-parent commits and reports that the selection may include inherited history. Each patch is read at its commit; surrounding code is read at the pinned tip. In multi-repository projects invoke it from inside the intended repository. Only affected subject notes and their indexes are published; a later conversation can refine them with `/inmemoria:memorize`.
- **`/inmemoria:memorize`** records the current session, then reconciles corrections, proposals, completed changes and abandoned initiatives. Evidence in the saved session can justify revising a rule or removing an entirely obsolete core note. Abandonment or a file missing on another branch is insufficient. Session and initiative history remain readable after removal. Run the command again for a dated revision or to resume interrupted reconciliation. A session with no project relevance gets only its own memory and index entry.

  InMemoria checks the saved OpenCode history locally. If OpenCode has never compacted the conversation, the model can write the first memory directly from its context. Later revisions use the same shortcut when the number of completed compactions is unchanged since the last save. The model can look up a missing detail in the unsaved transcript.

  If the count changes or is unknown (including older checkpoints without a count), the model reads all unsaved transcript pages before saving. InMemoria checks again before a direct save in case OpenCode compacted the conversation during the command. No configuration is needed.

Notes, workflow instructions and command summaries are in English. Local terms, identifiers and paths remain searchable. Authored source, including migrations, documentation and existing tests, is eligible for exploration. Identifiable credential files are excluded; workers and memory authors must omit credentials from other material as well.

Open the project's `index.md` and select **Project map**, the first link under **Where to look**. It jumps to the annotated ASCII tree in the note that contains it, even when that note has a different title.

For an older published memory that already has the tree, run `/inmemoria:build-memory` once to add the missing shortcut. That invocation updates only the main index, without reading project sources or reviewing old reports. If the tree itself is missing, the command reuses matching reports or reads selected current entry points, including for Markdown-only vaults. `/inmemoria:review-changes` updates the map for relevant Git changes; `/inmemoria:memorize` does so for structural changes established as completed in the session.

During the same exploration, findings can flag **business questions**, such as what happens to related records when a category is deleted. Before publication each flagged question needs an answer passage in a core note, or an explicit explanation of the uncertainty. Several findings can share one answer. The plugin checks that the quoted passage exists; the model judges whether it explains the rule.

Running `/inmemoria:build-memory` on an older published reference also checks for missing business answers if the complete local reports from that checkout are still in `runs/`. It classifies those reports once, consults current sources for changed lots and fills gaps without rebuilding the initial reference. Interrupted work can resume. Without matching reports it reports that limitation; it does not launch a new exploration. Once the upgrade finishes, repeat invocations skip it. Use `/inmemoria:review-changes` for subsequent code changes.

**A long repair can span several sessions.** If the conversation fills up, interrupt it and run `/inmemoria:build-memory` in a fresh session in the same checkout and vault. `runs/<project-key>/reference-update.json` records which retained reports have already been classified. Those classifications are reused; saved answers and drafts also resume when the source inventory and notes still match.

Core notes answer independently useful questions. Local indexes link by the optional `question` in a note's header, falling back to the title for older notes. The core index points to its immediate subjects and areas rather than listing every nested note. Projects can document evidenced decisions and operating procedures without creating a mandatory folder tree.

Exploration has a fixed limit of ten concurrent explorers. Each worker receives its file list privately, submits evidence through `inmemoria_submit_report`, and returns only a short status to the coordinator. A worker finishing without a saved report does not count as coverage. Detailed findings are available to the coordinator during synthesis.

### Select a project root

Place an empty regular file named `.inmemoria-root` in the directory you want a session to use. For example, run `touch Moonfen/.inmemoria-root` to share one memory across `Moonfen/pipelines/`, `Moonfen/warehouse/` and `Moonfen/contracts/`. The first two can be independent Git repositories and the third a plain directory. You can commit the marker to share the root choice; it contains no key, notes or storage settings.

Read, search, `/inmemoria:quickstart`, `/inmemoria:memorize` and `/inmemoria:build-memory` look upward from the invoking session's real directory. **The nearest directory with a marker or existing memory wins**, even across a Git boundary. Evidence includes a registered project directory, a legacy key-based `index.md`, a `build.json` checkpoint (including an unfinished build), or a pending `publication.json` journal. A shared vault or matching display name alone does not select a source root: mark a plain or multi-repository root when sharing notes without its registry. Discovery creates nothing and never recovers a journal.

From `warehouse/models/`, a `.git` entry alone does not override `Moonfen/`. To give `warehouse/` its own memory, run `touch Moonfen/warehouse/.inmemoria-root` before invoking a memory command. Existing warehouse notes already qualify without the marker. Selecting a nested memory does not move notes from the parent. A build explicitly targeting the parent still inventories eligible sources in both repositories.

With no declaration or existing memory, the fallback is the nearest Git working copy, or **exactly the invoking directory** outside Git. Open the desired plain directory for a first build, or mark it before working from a subdirectory. Merely having repositories somewhere underneath a directory does not make it a project.

Inside a working copy, Git lists tracked and untracked, non-ignored paths; the build reads their current contents. Outside Git, the build walks regular files, pruning known dependency and output directories, credential names, and most hidden entries. Authored files such as `contracts/schema.sql` remain eligible. Symlinks, binary content, recognized private key material, root markers and InMemoria's own data are excluded. A pruned directory appears once in coverage with its reason.

### Where the notes live

**Default:** InMemoria keeps everything under `~/.local/share/inmemoria/` (or `$XDG_DATA_HOME/inmemoria/`). New notes use `projects/<project-name>/`. Checkpoints, locks, reports and pending publications use `runs/`. The source directory and Git working copies stay where they are.

**One vault for every project (optional):** In your global `~/.config/opencode/opencode.json`, set `memoryDirectory` on the InMemoria entry as shown below. Use an absolute path or one starting with `~/`. A relative path such as `docs/memory` is rejected. Keep your other plugin entries:

```json
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": [
    {
      "package": "opencode-inmemoria@latest",
      "options": { "memoryDirectory": "~/Documents/MyVault" }
    }
  ]
}
```

Open `~/Documents/MyVault` itself in Obsidian or Git. It can already contain personal notes, `.obsidian/` or `.git/`. New projects use this layout:

```text
MyVault/
  projects/
    Moonfen/index.md
    Emberfinch/index.md
  runs/
    markdown-homes.json
    <project-key>/
```

Each project's index links to `core/`, `initiatives/` and `memories/`. The folder name comes from the **selected source root**: starting in `Moonfen/contracts/` still gives `projects/Moonfen/` when `Moonfen/` owns the session. Optionally set `displayName` for one project to change its label and initial folder name. Later label changes never move registered notes. If two identities request the same registered folder, choose a different project-specific `displayName`.

**Inside a repository:** An absolute setting such as `/work/Moonfen/docs/vault` uses `docs/vault/projects/Moonfen/` and `docs/vault/runs/`. Source references still start at `/work/Moonfen`; storage artifacts are excluded from exploration.

**Search cache:** `models/multilingual-e5-base/` holds the shared model files. `runs/<project-key>/embeddings/` holds the passage references in `index.json` and little-endian Float32 vectors in `vectors.bin`. Both cache directories can be rebuilt with `/inmemoria:reindex`. Keep the rest of `runs/` for command history and recovery.

**Git sharing:** You can version the vault as one repository. To share only Markdown, ignore `runs/` and `models/` and commit the complete `projects/<name>/` after publication finishes. A colleague selecting the same project name can search and read recognized notes without a local checkpoint. A valid core index and the generated `core/exploration-coverage.md` protect a published core from rebuilding; indexes created by `/inmemoria:memorize` alone do not. If you also transfer `runs/`, retain the matching notes and coordinate writes: syncing copies of a lock is not distributed locking.

#### Moving an existing vault

1. Finish active memory commands and back up the vault. Move the **whole vault**, including `projects/` and `runs/`, or move those directories into an existing Obsidian vault. Use an unused destination for each directory; do not merge over another project's files.
2. Set global `memoryDirectory` to the **new vault root**. Changing the setting alone never moves files.
3. Open a session in the same source project and read `index.md`. New registry and publication paths are relative to the vault, so moving a vault created by this version needs no per-project changes or rebuild.

**Upgrading older layouts:**

- Original `projects/<key>/` and matching `runs/<key>/` still work, at the default location or moved together. No rename is required. To adopt a readable name deliberately, move only the notes folder to an unused `projects/<name>/`, keeping `runs/<key>/` intact. If `runs/markdown-homes.json` already maps that key, update its value to `projects/<name>` while commands are stopped.
- For an intermediate `markdown/<name>/` installation, keep that directory alongside `runs/` or move the notes to `projects/<name>/`. If the old registry contains absolute paths, change the affected values in the backed-up registry's **working copy** to the corresponding vault-relative paths before relocating. For example, `"/old/vault/markdown/Emberfinch"` becomes `"projects/Emberfinch"` if you moved those notes there. Keep the project keys unchanged.
- An old exact `memoryDirectory` or `markdownHome` meant **one project's notes**, not the vault. Finish pending publications with the previous version. Move those notes under `projects/<name>/`, bring the matching `runs/` from the old application directory, and update the registry as above. Replace the old option with `memoryDirectory` pointing to the common parent.

Moving **the source checkout** is different from moving the vault. Git keys derive from the real Git common directory: linked worktrees share a key, separate clones do not. Other roots hash their canonical source path. A moved standalone Git repository can reconnect with its former `projectKey` in project-specific options; an override ambiguous between enclosing Git repositories is rejected.

OpenCode's permission rules apply. The parent needs permission to launch `explore`, workers need `read` on their assigned sources, and the plugin asserts `inmemoria_read` and `inmemoria_write` against the project key. A denied permission, unavailable service, malformed worker report or unsupported checkout is reported rather than interpreted as successful coverage.

### Develop from source

#### Finding your way around `src/`

Start with the command you want to understand. Each command has a folder named after it. The shared folders answer three other questions: which project are we reading (`project/`), how are its notes stored (`memory/`), and how does OpenCode invoke the command (`opencode/`)?

```text
src/
├── index.ts                   Plugin entry point
├── briefs.ts                  Instructions for the AI
├── privacy.ts                 Credential filtering
│
├── build-memory/              Build the initial reference
│   ├── build.ts
│   └── explorer-report.ts
├── quickstart/                Create a starter overview from a small sample
│   └── quickstart.ts
├── memorize/                  Learn from a conversation
│   └── remember.ts
├── review-changes/            Learn from a commit or branch
│   ├── review-changes.ts
│   └── review-revisions.ts
│
├── memory/                    Read and publish Markdown notes
│   ├── notes.ts
│   ├── drafts.ts
│   ├── publication.ts
│   ├── storage.ts
│   └── markdown-homes.ts
├── search/                    Index passages and rank notes
│   ├── passage-index.ts
│   ├── index-files.ts
│   ├── hybrid-search.ts
│   ├── embeddings.ts
│   ├── embedding-worker.ts
│   └── model-files.ts
├── project/                   Find the project and its sources
│   ├── project-roots.ts
│   └── checkout.ts
├── opencode/                  Connect commands, tools and sessions
│   ├── commands.ts
│   ├── tool-request.ts
│   └── sessions.ts
└── types/
    ├── project.ts             Shared project types
    └── search.ts              Shared search types
```

For example, to see what `/inmemoria:memorize` saves, start with [`memorize/remember.ts`](src/memorize/remember.ts). To see how typing that command starts the workflow, open [`opencode/commands.ts`](src/opencode/commands.ts). For the instructions the AI follows when deciding what belongs in a note, read [`briefs.ts`](src/briefs.ts).

#### Running a local build

Use OpenCode **2.3.0**, its registered local background service, Git and **Bun 1.4.0 or newer**. From the source checkout:

```sh
bun install --frozen-lockfile
bun run check
```

To load your working copy, use its absolute directory path instead of the npm package name in `plugins`:

```json
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": ["/absolute/path/to/InMemoria"]
}
```

### License

See [LICENSE](./LICENSE) for the Apache License 2.0 and the Commons Clause 1.0. These terms permit internal use, including by businesses, but do not grant the right to sell the software as defined by the Commons Clause.

# Antigravity

Google Antigravity (CLI and IDE). CodeBurn reads previously recorded usage from disk only. It does not contact the Antigravity service or retrieve quota.

- **Source:** `src/providers/antigravity.ts`
- **Loading:** lazy via `src/providers/index.ts`. Lazy because the protobuf dependency is heavy.
- **Test:** focused helper coverage in `tests/providers/antigravity.test.ts`.

## Where it reads from

CodeBurn discovers Antigravity sessions in the following local directories:

1. **Session Discovery:** It scans the following folders for `.pb` or `.db` files:
   - **Antigravity CLI:** `%USERPROFILE%\.gemini\antigravity-cli\conversations` (and `implicit`)
   - **Antigravity App/older path:** `%USERPROFILE%\.gemini\antigravity\conversations`. New conversations use `.db`, older ones can be opaque `.pb`.
   - **Antigravity IDE:** `%USERPROFILE%\.gemini\antigravity-ide\conversations` (and `implicit`). The IDE also maintains VSCode-style global state at `%APPDATA%\Antigravity IDE\User\globalStorage\state.vscdb`, but that DB stores trajectory metadata (titles, timestamps, workspace paths) — not token usage. Token usage data still comes from the `.db` conversation files.
2. **Recorded usage:** SQLite conversation databases and previously captured status-line events contain historical token counts.
3. **Legacy cache:** Older opaque `.pb` blobs can only contribute values already present in CodeBurn's current or prior historical cache. A miss means there are no decodable counts for that file, not proof of zero usage.

For Antigravity CLI (`agy`), CodeBurn can also install an opt-in status line
hook with `codeburn antigravity-hook install`. The hook records the CLI's
sanitized `context_window.current_usage` payload the CLI itself supplies,
without prompts or local working-directory paths. The installed command points at a
persistent `codeburn` binary from PATH rather than a local build artifact, and
running `codeburn antigravity-hook install` again repairs older CodeBurn-owned
statusLine commands that used stale absolute paths. Remove it with `codeburn
antigravity-hook uninstall`; if `--force` replaced an existing statusLine
command, uninstall restores that previous command.

## Storage format

Protobuf and SQLite.

### SQLite `.db` Files
Native Antigravity Desktop, IDE, and CLI sessions store structured state in SQLite databases under `~/.gemini/<app>/conversations/<id>.db`:

1. **`gen_metadata` (Model Generations)**:
   - Each row represents a completed LLM completion turn.
   - `data` BLOB Protobuf:
     - **Field 1 (`ChatModel`)**: Token usage (`Field 4`, see Accuracy), model config id (`Field 19`, e.g. `gemini-pro-default`), key/value metadata including `model_enum` (`Field 20`), display name (`Field 21`, absent in the standalone app), and generation timestamp (`Field 9 -> Field 4`).
     - **Field 2 (`stepIndices`)**: Packed varints listing the exact `steps.idx` rows produced during that generation turn.
     - **Field 4**: Generation UUID used for deduplication (`<cascadeId>:<responseId>`).
2. **`steps` (Execution Steps & Tools)**:
   - Monotonic step records (`idx`, `step_type`, `status`, `metadata`).
   - `metadata` BLOB Protobuf:
     - **Field 4 (`ToolCallMetadata`)**: Contains `call_id` (Field 1), canonical `tool_name` (Field 2), and `argumentsJson` (Field 3).
     - Standard tool calls are mapped directly:
       - `run_command`: populates `bashCommands`.
       - `call_mcp_tool`: extracts `ServerName` and `ToolName` as `mcp__<server>__<tool>`.
       - `view_file`: scans `AbsolutePath` for `SKILL.md` to identify activated skills.
       - `invoke_subagent`: parses `Subagents` array for subagent archetype roles.
       - Assistant-to-assistant replies (`send_message`) are explicitly excluded from developer tools.
3. **Concurrency & Lifecycle**:
   - Operates in SQLite WAL mode.
   - Transient database write locks during progressing sessions propagate `SQLITE_BUSY` to allow automatic retry on the next refresh pass.
   - In-flight steps (`status = 2`) settle into subsequent generation records once completed.
   - User-cancelled turns (`status = 7`) commit partial token spend to `gen_metadata`.

Older opaque `.pb` files are never queried. Retained cache entries keep their recorded timestamps.

## Accuracy

The usage message is `exa.codeium_common_pb.ModelUsageStats`; field numbers
in archived SQLite records are decoded as follows:

| Field | Name | CodeBurn |
|---|---|---|
| 1 | `model` (enum, e.g. 1016 = `MODEL_PLACEHOLDER_M16`) | not read; the same id comes from the `model_enum` key |
| 2 | `input_tokens` (uncached) | `inputTokens` |
| 3 | `output_tokens` (= 9 + 10) | fills `outputTokens` when 9 and 10 are missing or disagree |
| 4 | `cache_write_tokens` | `cacheCreationInputTokens` |
| 5 | `cache_read_tokens` | `cacheReadInputTokens` |
| 6 | `api_provider` (24 = `API_PROVIDER_GOOGLE_GEMINI`) | ignored |
| 9 | `thinking_output_tokens` | `reasoningTokens`, billed at the output rate |
| 10 | `response_output_tokens` | `outputTokens` |
| 11 | `response_id` | dedup key |

- **Exact:** call count, input, output, thinking and cache-read tokens, from
  the SQLite files. Cache read is separate from input (it is often
  larger), so it is priced at the cache-read rate on top of input.
- **Estimated:** the model of `.db` calls that carry only a placeholder. The
  standalone app writes `model_enum=MODEL_PLACEHOLDER_M16` and
  `gemini-pro-default`, with no display name. CodeBurn maps the placeholder
  through a small table of prior observed model names: `M16` and `M37` are Gemini 3.1 Pro (High), `M36`
  Gemini 3.1 Pro (Low), `M84` Gemini 3.5 Flash (High), `M18` Gemini 3 Flash,
  `M35` Claude Sonnet 4.6, `M26` Claude Opus 4.6 (Thinking). These calls carry
  `costIsEstimated`, because a later app build can repoint a placeholder.
  Cached `.pb` values keep their original recorded attribution. Gemini 3.1 Pro prices as `gemini-3.1-pro-preview`:
  $2/M input, $12/M output, $0.20/M cache read, and $4/$18/$0.40 per request
  whose prompt (input + cache read) reaches 200,000 tokens. Google's rule is
  "over 200k", so a prompt of exactly 200,000 gets the higher rate one token
  early; the shared threshold check uses `>=` for every tiered provider.
- **Timestamps:** `ChatStartMetadata.created_at` when present. Standalone-app
  rows leave it out; they take the time of the generation's first step
  (`steps.metadata` #1), which equals `created_at` to the second wherever both
  exist. The file mtime is the last resort.
- An unmapped placeholder stays
  unpriced and shows as `$0` under `codeburn models --unpriced`.

## Caching

Custom file cache at `$CODEBURN_CACHE_DIR/antigravity-results.v<n>.json` (version 11, defaults to `~/.cache/codeburn/`). The unsuffixed `antigravity-results.json` is left for older binaries; a matching-version copy is adopted once and never overwritten. The cache can retain historical data for opaque files that cannot be decoded directly.

## Deduplication

Per `<cascadeId>:<responseId>` for conversation data. The status line fallback collapses
repeated identical usage snapshots, ignores singleton intermediate snapshots
when a later stabilized usage total is observed for the same conversation, and
uses positive deltas for monotonic snapshots so cumulative counters are not
double-counted.

## Operational notes

- `~/.gemini/antigravity-backup` is not scanned.
- An opaque file with no saved history cannot contribute usage. This is not a measured zero. Usage analytics never launch Antigravity or attempt a network fallback.
- Quota is separate: supported macOS Electron builds and their widgets use only the official `agy usage --json` subcommand where available. The standalone native menu bar, Windows, and repository quota CLI do not query Antigravity quotas.
- Use synthetic SQLite, status-line, and cache fixtures to validate regressions without a live provider session.

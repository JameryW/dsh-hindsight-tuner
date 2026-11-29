![Diagram: git history and conversations enter one Hindsight bank, become pages, and reach the agent inside a token budget](preview.svg)

## Self-contained Hindsight Memory & Governance

`@jameryw/dsh-hindsight-tuner` runs **standalone as a single DSH plugin** with zero external npm or plugin dependencies:

- **Built-in Hindsight engine (`memoryLane: auto`)**: directly pulls `pages`, `recall`, or `reflect` context into turns, auto-wakes local `hindsight-embed` / `uvx` daemons (`serverMode: daemon`), reads Git commits/tags/packfiles/index purely via `lib/git-fs.js`, syncs bank config via `/import` (`manageBankConfig`), replays `401` on live token changes, and incrementally retains completed DSH session turns (`agent/turn-stopping` & `agent/disposed`) with automatic credential redaction (`Bearer`, `sk-*`, `apiToken`, etc.).
- **Peaceful coexistence**: if `@vectorize-io/hindsight-coding-agents` is also installed and enabled, `memoryLane: auto` automatically yields recall fetching and tool registration while continuing to enforce outer token-budget governance without double-injecting.
- **Native agent tools**: `hindsight_tuner` (read-only diagnostics by default) plus `hindsight_search_pages`, `hindsight_list_pages`, `hindsight_read_page`, `hindsight_recall`, `hindsight_reflect`, `hindsight_sync_status`, `hindsight_diagnose`, `hindsight_retain`, `hindsight_ingest_document`, `hindsight_capture_initiative`, and `hindsight_survey_codebase`.
- **Hard token budget & framing**: enforces `maxInjectTokens` (default `calibrated` zero-dependency BPE accounting in `cordis.patch.yml`, or `fast`), adaptive/scenario tiers, `repeatPolicy: skip` + `new-facts delta`, compaction re-injection, `[snapshot #N]` headers, and untrusted-memory data boundaries.
- **Bounded cross-project preferences**: with `globalBankId` configured, the shared-bank block is marked `## 全局偏好（跨项目）[global-pref]` … `[end global-pref]`, capped by `globalBankMaxTokens` (default 600) and `globalBankMaxSharePct` (default 20% of the chosen tier, with a 60-token floor), enforced even when the whole turn fits; forged markers are escaped, cuts are named, and `status` reports the ceilings plus capped/saved counters.
- **Verification surfaces are guarded**: `npm run docs:check` regenerates/validates the README configuration table against `normalizeConfig` and `cordis.patch.yml`; contract snapshots pin the five `dsh.client.inject` slots, slot registrations and both dashboard routes; `scripts/verify-live.mjs` adds `ui` and opt-in `ui-live` reachability checks; `eval/` supports optional advisory rubric scoring (LLM-as-a-Judge) that never replaces the deterministic `check` gate.

## Slash Commands

- `/hindsight` or `/hindsight status [--json]` — health, active lane, effective config layers, and token budget report
- `/hindsight stats [--json]` — bank node/observation/link counts and page inventory
- `/hindsight init [--limit N]` — idempotently initialize coding bank strategies, core pages, and recent Git commits
- `/hindsight sync [--limit N] [--json]` — flush session retains, incrementally ingest new Git commits since `lastGitSha`, and inspect sync status
- `/hindsight survey [--dry-run] [--json]` — build a zero-LLM static repository architecture survey (`survey:codebase-map`)
- `/hindsight docs [query] [--limit N] [--json]` — list ingested bank documents (optionally filtered by query)
- `/hindsight forget <doc_id|page:id> [--json]` — prune a stale document or `page:<id>` directly from the bank (slash-command-only)
- `/hindsight export <file> [--json]` / `/hindsight import <file> [--json]` — portable secret-redacted bank snapshot backup and restore
- `/hindsight daemon [status|start|stop] [--json]` — inspect, start, or stop the local daemon server
- `/hindsight pages [query] [--limit N]` — browse page tree or run hybrid search
- `/hindsight read <page_id|title|path> [--json]` — read the full Markdown body of a page directly
- `/hindsight consolidate [--json]` / `/hindsight ops [status|active] [--limit N] [--json]` — flush retains, trigger bank consolidation, and inspect background operations queue
- `/hindsight config [key [value]] [--unset] [--dry-run] [--json]` — inspect redacted config or update/unset validated keys in `~/.hindsight/coding-agent.json`
- `/hindsight recall <query> [--limit N]` — retrieve atomic facts and experiences
- `/hindsight reflect <query>` — synthesize patterns across bank memories
- `/hindsight retain <note>` — save a verified project note (secrets auto-redacted)
- `/hindsight seed [--limit N]` — seed recent Git commits into the bank
- `/hindsight tune [--dry-run] [--overwrite] [--cap N]` / `/hindsight revert [--dry-run]` — apply or undo the shared `~/.hindsight/coding-agent.json` preset

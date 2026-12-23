# Repository Guidelines

## Project Structure & Module Organization

npm workspaces monorepo (`packages/`):

- `packages/core/src/` — `session.ts` (LLM loop, compaction, queue, undo), `tools/` (10 handlers), `common/` (permissions, settings, PLUS, slash commands, notifications), `mcp/`; prompts/bundled skills in `packages/core/templates/`.
- `packages/cli/src/` — Ink/React TUI (`ui/`), `cli-args.ts`, `exec-runner.ts`, `doctor.ts`, `plus-setup.ts`.
- `packages/vscode-ide-companion/` — VSCode extension (`src/`, `resources/`); shares settings/sessions; adds Plan Mode, undo/queues, API key setup, trajectory panel.
- `docs/` user docs; `scripts/` build/release/docs sync; `patches/` `patch-package`; `dist/`/`out/` gitignored builds.

## Build, Test, and Development Commands

- `npm run check` — typecheck, lint, Prettier check.
- `npm run check:self-refer` — verify `docs/`/READMEs mirror `deepcode-self-refer` references (`sync:self-refer` updates).
- `npm test` — all workspace tests (Node 22+; CI: 22/24 across OSes).
- `npm run build` / `build:vscode` — build CLI/extension; `npm start` runs bundle; single test: `node --import tsx --test packages/core/src/tests/session.test.ts`.
- Release: `npm run release:version -- <bump>`, then `prepare:package` / `prepare:vscode` (`RELEASE.md`; v0.7.2).

## Coding Style & Naming Conventions

- 2-space indent, double quotes, semicolons, `es5` trailing commas, 120-char lines, LF; TypeScript strict.
- `import type` for type-only imports; `_` prefix for unused vars; ES2022/ESNext; JSX `react-jsx`.
- Prettier + ESLint; Husky/lint-staged formats staged files. Files: `kebab-case.ts`, `kebab-case.tsx`, `*.test.ts`.

## Testing Guidelines

- Node native test runner (`node:test`) via `tsx` with `node:assert/strict`, run by each package's `run-tests.mjs`.
- Tests live in `packages/*/src/tests/`, named after the source module; run `npm test` before PRs. No coverage gate.

## Commit & Pull Request Guidelines

- Conventional commits: `feat:`, `fix:`, `chore:`, `refactor:`, `style:`, `test:`, `docs:`, `perf:`, `build:`.
- PRs: clear description, linked issues, UI screenshots, passing `npm run check && npm test` (`check:self-refer` for docs), no unintended `dist/`/`out/` or lockfile changes.

## Architecture Overview

- `SessionManager` (`@vegamo/deepcode-core`) drives the Ink TUI LLM loop via a 180s keep-alive OpenAI client; CLI and VSCode share settings, sessions, and slash commands.
- Tools (10): `bash`, `read`, `write`, `edit`, `skill`, `AskUserQuestion`, `UpdatePlan`, `WebSearch`, `ReadImage`, `UnderstandImage`; `read`/`write` return `snippet_id` for `edit`; edit/write results and prompts show diffs; `bash` bounds output and supports `run_in_background`; `WebSearch` supports default, `deepseekSearchApiEnabled`, or `webSearchTool` search.
- 12 permission scopes (`/permissions`, session grants, `addWorkingDirs`); Plan Mode forces write/delete/`mutate-git-log` asks and offers post-plan actions. `/undo` restores code/conversation; busy prompts queue.
- Default `deepseek-flash`; `/model` offers `deepseek-v4-pro`, `deepseek-v4-flash`, `deepseek-v4-flash-vision-exp` (effort `max`/`high`/`low`/off); `/experimental` toggles reasoning summaries.
- PLUS (`~/.deepcode-plus/settings.json`): `subscriptionPlan` (`default`/`on`/`off`) and `env.PLUS_API_KEY` (`sk-` + 24/26 chars; 24 → `deepcode.vegamo.cn`, 26 → `www.deepcodeplus.com`; LLM `chat.deepcodeplus.com`), shared by search/images/telemetry; set via `--plus`/startup prompt.
- Sessions persist as JSONL (fork/resume/continue); compaction uses `autoCompactWindow`, `retainRatio` (0.16) or `retainTokens`, and `/compact`. CLI adds queued prompts, `/copy`, `Ctrl+R` history search (`~/.deepcode/history.jsonl`), `Ctrl+G` vim editing, `?` shortcuts, `SESSION_ID` notifications, and `.deepcode/plugins/` statusline providers.
- CLI flags: `--doctor`, `--plus`, `-s/--settings`, `-x/--exec` (`--json`, `--session-id`), `-r/--resume`, `-f/--fork`, `-l/--last`; commands include `/plan`, `/compact`, `/undo`, `/mcp`, `/raw`.

## Agent-Specific Instructions

- AGENTS.md loads from `./.deepcode/AGENTS.md`, `./AGENTS.md`, then `~/.deepcode/AGENTS.md` (first readable non-empty wins).
- Skills load from `./.deepcode/skills`, `./.agents/skills`, or `~` equivalents via `skill`. Bundled (`packages/core/templates/skills/bundled`): `deepcode-self-refer`, `image-generator`, `video-generator`, `skill-digester`, `skill-writer`.
- Do not commit API keys or `.deepcode/settings.json` (gitignored). File references: `@path/to/file`.

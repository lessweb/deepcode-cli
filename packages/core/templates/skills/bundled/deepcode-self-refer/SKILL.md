---
name: deepcode-self-refer
description: Get help using, configuring, or troubleshooting Deep Code CLI, its VS Code extension and ACP integration. Covers commands, models, PLUS, Plan Mode, sessions, permissions, notifications, the status line, AGENTS.md, available skills and MCP setup.
---

# Deep Code help

Use this skill for questions and changes about Deep Code itself. Ordinary coding tasks and using a configured MCP tool are outside its scope. Answer in the user's language and distinguish product defaults from what is configured or running on their machine.

## Find the relevant reference

Take the directory of the `path` on this `<skill_content>` block, append the relative filename from `<skill_resources>`, and pass the absolute path to `read` as `file_path`. For example, use `references/configuration.md` for Chinese or `references/configuration_en.md` for English. The same suffix rule applies to every topic, including `README`. Fall back to the other language if needed.

Read only the relevant topics. Follow a second reference when it affects the answer.

| Question | File stem under `references/` |
| --- | --- |
| Installation, launch flags, non-interactive execution, JSON output, shortcuts, slash commands | `quickstart` |
| Connecting an IDE via ACP, Zed settings, authentication and connection issues | `acp` |
| Supported models, images, VS Code integration, overview and FAQ | `README` |
| Settings precedence, thinking and effort, PLUS routing, search, Files API, `--doctor` | `configuration` |
| Skill discovery, loading, authoring, enablement or missing skills | `agent-skills` |
| Delegating tasks, switching agents with `/subagents`, stopping and resuming subagents | `agents` |
| Project instructions, lookup order and `/init` | `agents-md` |
| `/plan`, Shift+Tab, planning restrictions and switching to implementation | `plan-mode` |
| MCP servers, environment, tool names and startup failures | `mcp` |
| Permission rules, confirmations and additional working directories | `permission` |
| Session status notifications, Slack, Feishu and desktop alerts | `notify` |
| CLI status line, providers, refresh and command output | `statusline` |
| Resume, fork, storage, compaction, snapshots and undo | `session-persistence` |
| Design rationale and internal tool behavior | `architecture` |

For version-sensitive questions, check the installed CLI's `deepcode --version` and `deepcode --help` as needed. For interactive commands use the `/` menu. If references conflict, prefer observed behavior and source for the same version. Explain any remaining uncertainty. Avoid assuming the user's project contains Deep Code source or that a CLI shortcut also works in VS Code.

## “列出当前可用的 skills”

Use the current `/skills` list when available. Loaded prompts and the automatic matching catalog can be incomplete. Manual-only skills remain available. Exclude built-in commands such as `/plan`.

If reconstructing the list, check `*/SKILL.md` in priority order under `./.deepcode/skills`, `./.agents/skills`, `~/.deepcode/skills`, `~/.agents/skills`, then the bundled skills directory. For the bundled copy of this skill, its sibling folders contain the other built-ins. Use the frontmatter `name` or fall back to the folder name with underscores changed to hyphens. Skip names disabled by effective `enabledSkills` and keep the first match per name. Label partial results and identify unchecked sources.

## Configuration and troubleshooting

For how-to questions, show the minimal working example and its destination. Edit only when requested and permitted by the active mode. Inspect the target first, preserve unrelated settings and verify the saved JSON. Use placeholders in examples and direct users to enter secrets locally. Never request credentials in chat or reproduce secrets from files or logs.

- **“为什么项目设置没生效？”** — Check the launch directory, user settings (`~/.deepcode/settings.json`), project settings (`.deepcode/settings.json`) and relevant environment overrides. `-s/--settings` replaces the project settings file. Check PLUS routing for model or endpoint surprises. Suggest `deepcode --doctor` with the same settings path, noting that it tests API access.
- **“给当前项目配置 Playwright MCP”** — Merge only `mcpServers.playwright` from the MCP example into the requested project's settings. Use `/mcp` in a session launched with those settings to check server status and tools. If you cannot see the result, give the user this verification step and report that connectivity remains unverified.
- **“How do I resume my last session and undo a change?”** — Check `quickstart` for `deepcode --last` in the current project and `session-persistence` for `/undo`. Explain which history or tracked files each undo option restores before suggesting a selection.

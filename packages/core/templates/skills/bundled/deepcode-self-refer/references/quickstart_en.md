# Quickstart

Deep Code is an open-source terminal AI coding assistant for the DeepSeek-V4 model, supporting deep thinking, reasoning effort control, and extend its capabilities with Skills and MCP.

## Prerequisites

Before you start, make sure you have:

- Node.js `22` or later
- A DeepSeek API key

## Install

Install Deep Code globally with npm:

```bash
npm install -g @vegamo/deepcode-cli
```

Check the installed version:

```bash
deepcode --version
```

## Configure DeepSeek-V4

Deep Code defaults to `deepseek-flash` and also supports `deepseek-v4-pro` and `deepseek-v4-flash`. Create `~/.deepcode/settings.json` and add your DeepSeek model configuration:

```json
{
  "env": {
    "MODEL": "deepseek-flash",
    "BASE_URL": "https://api.deepseek.com",
    "API_KEY": "sk-..."
  },
  "thinkingEnabled": true,
  "reasoningEffort": "max"
}
```

Replace `API_KEY` with your DeepSeek API key.

Common fields:

| Field | Description |
| ----- | ----------- |
| `env.MODEL` | DeepSeek model name, default `deepseek-flash` |
| `env.BASE_URL` | DeepSeek API endpoint, default `https://api.deepseek.com` |
| `env.API_KEY` | DeepSeek API key |
| `thinkingEnabled` | Whether to enable thinking mode |
| `reasoningEffort` | Reasoning effort: `"low"`, `"high"`, or `"max"` |

You can also create `.deepcode/settings.json` inside a project to customize the model, permissions, or MCP settings for that project only.

For DeepSeek's official setup notes, see the [Deep Code integration guide](https://api-docs.deepseek.com/zh-cn/quick_start/agent_integrations/deepcode).

For all configuration options, see [configuration_en.md](configuration_en.md).

## Start

Open your project directory:

```bash
cd path/to/your/project
deepcode
```

Deep Code starts an interactive terminal UI in the current directory. Type a task and press `Enter`.

To start with an initial prompt:

```bash
deepcode -p "Summarize this project"
```

### Non-interactive execution and session selection

Run a single task in a script and print the final assistant message as one JSON object.

```bash
deepcode -x -p "Summarize this project" --json
```

- `-x` (`--exec`) requires a non-empty `-p` (`--prompt`). Omit `--json` for plain text. If the task needs permission confirmation or user input, execution fails. Use interactive mode for those tasks.
- `--last` (`-l`) resumes the latest session in this project. `--resume <UUID>` (`-r`) resumes a specific session. In interactive mode, bare `--resume` opens the session picker.
- `--fork [UUID]` (`-f`) copies the specified session or the latest one if the ID is omitted. Choose only one of `--last`, `--resume` and `--fork`.
- Both `--json` and `--session-id <UUID>` require `--exec`. Use `--session-id` to assign an unused UUID to a new session. It cannot be combined with resume or fork options.

### Use ACP in your IDE

If your IDE supports the Agent Client Protocol (ACP), add a custom agent with `deepcode` as the command and `["acp"]` as the arguments. Open your project and select the agent to start Deep Code.

If you haven't configured an API key, set `DEEPCODE_API_KEY` in the agent's environment. For a DeepCode Plus subscription, run `deepcode --plus` in a terminal to configure your subscription key.

## Try These First

Start with a read-only task:

```text
Summarize this repository and explain how to run it.
```

```text
Find the main entry points and explain the request flow.
```

Then try a coding task:

```text
Add a unit test for the login validation logic.
```

```text
Run the test suite and fix the failing tests.
```

You can also ask for a plan first:

```text
Before editing files, propose a plan for adding pagination to the user list.
```

## Basic Controls

| Action | Key |
| ------ | --- |
| Send message | `Enter` |
| Switch between Plan Mode and Default Mode | `Shift+Tab` |
| Insert a newline | `Shift+Enter` or `Ctrl+J` |
| Interrupt the current response | `Esc` |
| Paste an image | `Ctrl+V` (macOS / Linux) or `Alt+V` (Windows) |
| Quit | Press `Ctrl+D` twice, or use `/exit` |

## Slash Commands

Type `/` in the input box to open the command menu.

| Command | Action |
| ------- | ------ |
| `/new` | Start a new conversation |
| `/resume` | Choose a previous conversation to continue |
| `/fork` | Fork the current conversation |
| `/continue` | Continue the active conversation or open the session picker |
| `/compact` | Manually compact the current conversation |
| `/plan` | Enter Plan Mode or submit a planning request with `/plan <task>` |
| `/experimental` | Configure experimental features such as reasoning summaries |
| `/copy` | Copy the last assistant response's text to the clipboard |
| `/model` | Switch model, thinking mode, and reasoning effort |
| `/permissions` | Configure tool permissions interactively |
| `/init` | Create an `AGENTS.md` instruction file for the current project |
| `/skills` | Show available Agent Skills |
| `/mcp` | Show MCP server status and available tools |
| `/undo` | Restore code and/or conversation to an earlier point |
| `/raw` | Open the display mode menu or specify `lite`, `normal` or `raw-scrollback` |
| `/exit` | Quit Deep Code |

## Add Project Instructions

Run this inside a project:

```text
/init
```

Deep Code helps create `AGENTS.md`. Use it to record project conventions, such as:

- How to install dependencies and run tests
- Code style and contribution expectations
- Important directory notes
- Checks to run before or after editing code

Deep Code automatically uses these instructions when working in the project.

## Use Skills

Agent Skills are reusable workflows, such as code review, release checks, documentation generation, or framework-specific development steps.

List available skills:

```text
/skills
```

You can also type `/` and choose a skill from the menu.

For more details, see [agent-skills_en.md](agent-skills_en.md).

## Connect External Tools

Use MCP to connect Deep Code to GitHub, browsers, databases, or other services.

After configuring MCP, run:

```text
/mcp
```

This shows connected MCP servers and available tools.

For setup instructions, see [mcp_en.md](mcp_en.md).

## Permissions and Safety

Deep Code may read files, edit code, or run commands. You can configure which actions are allowed automatically, which require confirmation, and which are denied.

Deep Code supports YOLO mode by default, so it can smoothly read and write files, run commands, and continue common coding tasks. If you prefer a more cautious setup, use strict permissions so Deep Code asks before higher-risk actions.

For details, see [permission_en.md](permission_en.md).

## Task Completion Notifications

Deep Code can run a notification script when a task finishes, such as sending a Slack message, Feishu message, system notification, or terminal alert.

For examples, see [notify_en.md](notify_en.md).

## Next Steps

- Read the full configuration guide: [configuration_en.md](configuration_en.md)
- Configure permissions: [permission_en.md](permission_en.md)
- Write Agent Skills: [agent-skills_en.md](agent-skills_en.md)
- Configure MCP tools: [mcp_en.md](mcp_en.md)
- Configure task completion notifications: [notify_en.md](notify_en.md)

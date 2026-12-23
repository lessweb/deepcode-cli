# Use Deep Code in your IDE with ACP

IDEs that support the Agent Client Protocol (ACP) can start Deep Code with `deepcode acp`. You can ask questions, review file changes and approve tool requests in the IDE's chat panel.

## Connect your IDE

Follow the [quickstart](quickstart_en.md) to install the CLI. Run `deepcode acp --help` in a terminal to check that the command is available. Add a custom ACP agent in your IDE, entering the command and arguments separately.

```json
{
  "command": "deepcode",
  "args": ["acp"]
}
```

### Zed

Add the following [external agent configuration](https://zed.dev/docs/ai/external-agents) to Zed's user `settings.json`. If you already have an `agent_servers` entry, add only the `Deep Code` entry inside it.

```json
{
  "agent_servers": {
    "Deep Code": {
      "type": "custom",
      "command": "deepcode",
      "args": ["acp"]
    }
  }
}
```

Save the settings and open your project. Start a new conversation in the Agent panel and select **Deep Code**.

## Credentials and project settings

If you already use the CLI, the IDE can usually reuse your [user and project settings](configuration_en.md). For a new installation, choose the option that matches your key.

- **API key** — Set `DEEPCODE_API_KEY` in the agent's environment or configure `env.API_KEY` in `~/.deepcode/settings.json`.
- **DeepCode Plus** — Run `deepcode --plus` in a terminal and follow the prompts to configure your subscription key.

Keep credentials out of version control. Restart the agent in your IDE after changing environment variables.

To use a separate settings file in the IDE, set `args` to `["acp", "--settings", "/absolute/path/settings.json"]` and substitute the actual absolute path. This file replaces the project's `.deepcode/settings.json`. User settings still apply.

## Verify the connection

Send `/skills` in the project chat. You should see a list of available skills or a message that none were found. Then try a read-only request to check the model and tools.

```text
Look at the project root and explain how to run the tests. Don't change files or run the tests.
```

## Sessions and tools

Available controls vary by IDE.

- **Chat** — Send text, images and file context. Follow streaming replies, tool progress and file diffs, or cancel a task. Audio input is unsupported.
- **History** — Open the same project directory to resume sessions saved by the CLI or VS Code extension. You can also fork a session. Closing a session preserves its history. Deleting it removes the local record.
- **Modes and models** — Enter Plan mode with `/plan` and decide whether to implement the finished plan. Changes to the model, thinking mode and reasoning effort apply to the current session only.
- **Commands** — Use `/skills` to list skills, `/init` to create project instructions, `/compact` to compact context and `/continue` to resume a task.
- **MCP** — Check server status with `/mcp`. Deep Code supports stdio, Streamable HTTP and SSE. Servers supplied by the IDE take precedence over [local settings](mcp_en.md) with the same name for the current session.

The VS Code extension's trajectory viewer, queue editor and code rollback are unavailable over ACP.

## File changes and permissions

Save your work before asking Deep Code to edit it. Deep Code reads files and runs shell commands locally. When the IDE supports both reading and writing text, Edit and Write use the IDE to modify existing files. If Deep Code detects a difference between the editor and disk versions, it stops the write. Review and save your changes, then ask Deep Code to read the file again and retry. If the IDE lacks the required file capabilities, Deep Code writes locally.

Deep Code follows your [permission settings](permission_en.md). Some operations run automatically by default. When prompted, you can allow a request once or deny it. Choosing to always allow saves the listed permissions in the project settings for future operations.

## Troubleshooting

| Symptom | What to do |
| --- | --- |
| The IDE cannot find `deepcode` | Run `command -v deepcode` on macOS or Linux, or `where.exe deepcode` on Windows. Set `command` to the full executable path. |
| Running `deepcode acp` in a terminal shows no output | The command is waiting for the IDE. Press Ctrl+C to exit and let the IDE start it automatically. |
| Missing credentials or failed model requests | Check that the IDE can access your key. Run `deepcode --doctor` from the project directory to test the API connection. Include the same `--settings` option if you use a custom file. |
| A previous session is missing | Open the original project directory. Deep Code saves a new session when you submit its first task. |
| The session is busy | Wait for the task to finish or cancel it before sending another message or switching models. |

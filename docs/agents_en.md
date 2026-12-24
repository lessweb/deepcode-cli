# Main Agent and Subagents

In Deep Code, you can ask the main agent to delegate a self-contained task to a subagent. The subagent works in the background and sends its result back to the agent that assigned the task. You can keep working in the main session or switch to the subagent to check progress or ask a follow-up question.

## Delegate a task

In a project that uses GitLab CI, try sending this request to the main agent.

```text
Ask a subagent named gitlab-ci-check to read .gitlab-ci.yml and any local files it
includes. Have it identify which tests run on merge requests. Meanwhile, check the
local test commands in the README. Compare the two lists and report which tests
run only in CI. Read files only. Don't run tests or change code.
```

Each subagent starts a separate conversation without the main session's history. Include the task scope, relevant context, and expected result in the instructions. All agents share the same working directory. If they need to edit code, assign different files to different agents where possible.

## Switch sessions in the CLI

| Action | How to do it |
| --- | --- |
| List agents working on this task | Enter `/subagents`. The main agent is always first. The current session is marked `← current`. |
| Inspect a subtask | Type a name to filter the list, select an agent with `↑` or `↓`, and press `Enter`. The line below the input now shows `🤖 gitlab-ci-check`. |
| Return to the main session | Select the first row in `/subagents`. Switching sessions leaves running tasks active. |
| Resume a previous session | `/resume` lists only main sessions. From a subagent, look for `← current main` next to its main session. After resuming, use `/subagents` to find the original child session. |

## Wait, stop, and continue

If subtasks are still active when the main agent finishes a reply, the status line shows `waiting_for_agent` and a spinner. You can still send messages. If a subagent needs [permission](permission_en.md) or has a question, use `/subagents` to switch to that session and respond.

While the main agent is waiting, press `Esc` or `Ctrl+C` in the main session to interrupt it and all unfinished subtasks. To stop just one branch, switch to that subagent before interrupting. Other branches keep running.

To resume an interrupted subtask, switch to its session and enter `/continue`. You can also ask a follow-up question in a completed subagent session.

```text
Which tests run only on the default branch? List the relevant rules and file locations.
```

When the subagent starts working again, the main agent returns to the waiting state even if it had already finished or been interrupted. It automatically continues with the new result. You don't need to forward the answer. Viewing a subagent session alone does not restart the task.

## Nested delegation

By default, only the main agent can create subagents, with up to eight active subagents across the tree. Set `subagent.maxDepth` to `2` to let subagents delegate too. For example, `gitlab-ci-check/rules` reports to `gitlab-ci-check`, which in turn reports to the main agent. See [Subagent limits](configuration_en.md#subagent--subagent-limits) to adjust depth or capacity.

## Use agents in an IDE

- In the **VS Code extension**, use the dropdown in the chat panel to switch agents. Select **Review permission** or **Reply** to handle a pending request. While the main agent is waiting, select **Stop** to interrupt the whole tree.
- Open **Trajectory** at the top of the VS Code chat panel. Select a delegation or result, then choose **Open** to view the subagent's trajectory. Use **Parent call** to locate the original delegation or **Main agent** to return to the main trajectory. Viewing another agent's trajectory leaves the chat session unchanged.
- **[ACP clients](acp_en.md)** let you handle subagent permission requests and questions in the main session. Cancelling the main task in your IDE also stops unfinished subtasks. Controls vary by client.

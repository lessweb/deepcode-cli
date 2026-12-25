# Main Agent and Subagents

In Deep Code, the main agent interprets your goal, coordinates the work, and summarizes the results. It can use the `subagent` tool to delegate part of the work. Each subagent runs in the background and automatically reports back to the agent that assigned the task.

## When to delegate

Tasks that can produce useful answers independently can run in parallel. For example, one subagent can find all the callers of an API while another checks test coverage. The main agent can use both reports to assess the impact of a change.

Each subagent makes its own model requests and consumes tokens. For a quick function lookup, a typo fix, or a sequence of steps where each depends on the last, it's usually simpler to let the main agent handle the work directly.

## Delegate a task

Ask the main agent to delegate directly in chat. Use `/subagents` to view and switch between existing sessions. You can let the main agent decide how to divide the work or specify the task, relevant files, constraints, and expected output in your message.

The assignment defines the subagent's role. You can give it a name to make it easier to find in the list. Deep Code assigns names such as `agent-1` and `agent-2` if you omit the name. Names must be unique under the same parent and contain 1–32 lowercase English letters, digits, or hyphens, starting with a letter. The name `lead` is reserved.

## Conversations, files, and permissions

- **Each subagent has its own conversation.** It starts with its assignment and cannot see earlier messages in the main conversation. Include the context it needs in the assignment. Intermediate steps and tool output stay in the subagent's session. The main agent receives the final result.
- **Agents share a working directory.** They can see one another's file changes. When assigning parallel edits, give each agent separate files where possible to avoid overwriting changes.
- **Tool calls follow your [project and user permission settings](permission_en.md).** A new subagent inherits its parent's current session grants and [Plan Mode](plan-mode_en.md) setting. Session permissions you grant later in the CLI do not apply to other existing sessions. Session grants expire on restart.

## Switch sessions in the CLI

| Action | How to do it |
| --- | --- |
| List agents working on this task | Enter `/subagents`. The main agent is always first. The current session is marked `← current`. |
| Inspect a subtask | Type a name to filter the list, select an agent with `↑` or `↓`, and press `Enter`. The subagent's name appears below the input, for example `🤖 gitlab-ci-check`. |
| Return to the main session | Select the first row in `/subagents`. Switching sessions leaves running tasks active. |
| Resume a previous session | `/resume` lists only main sessions. From a subagent, look for `← current main` next to its main session. After resuming, use `/subagents` to find the original child session. |

Deep Code saves each agent's [session history](session-persistence_en.md) separately on your machine. Deleting the main session also deletes all subagent sessions in its tree.

## Wait, stop, and continue

If subtasks are still active when the main agent finishes a reply, the status line shows `waiting_for_agent` and a spinner. You can still send messages. If a subagent needs [permission](permission_en.md) or has a question, use `/subagents` to switch to that session and respond.

While the main agent is waiting, press `Esc` or `Ctrl+C` in the main session to interrupt it and all unfinished subtasks. To stop just one branch, switch to that subagent before interrupting. Other branches keep running.

To resume an interrupted subtask, switch to its session and enter `/continue`. You can also ask a follow-up question in a completed subagent session.

When the subagent starts working again, the main agent returns to the waiting state even if it had already finished or been interrupted. It automatically continues with the new result. You don't need to forward the answer. Viewing a subagent session alone does not restart the task.

## Set delegation limits and project conventions

You can adjust two [subagent limits](configuration_en.md#subagent--subagent-limits) in `settings.json`.

| Setting | Default | How it works |
| --- | --- | --- |
| `subagent.maxDepth` | `1` | By default, only the main agent can delegate. Set it to `0` to disable new subagents or `2` to let direct subagents delegate one level further. |
| `subagent.maxActiveSubagents` | `8` | Subagents at all depths share this limit. Those waiting for approval or an answer still count. At the limit, wait for a subtask to finish before delegating again. |

For nested tasks, a slash in the name separates levels. For example, `gitlab-ci-check/rules` reports to `gitlab-ci-check`, which in turn reports to the main agent.

You can record your team's delegation conventions in the project's [`AGENTS.md`](agents-md_en.md).

## Use agents in an IDE

- In the **VS Code extension**, use the dropdown in the chat panel to switch agents. Select **Review permission** or **Reply** to handle a pending request. While the main agent is waiting, select **Stop** to interrupt the whole tree.
- Open **Trajectory** at the top of the VS Code chat panel. Select a delegation or result, then choose **Open** to view the subagent's trajectory. Use **Parent call** to locate the original delegation or **Main agent** to return to the main trajectory. Viewing another agent's trajectory leaves the chat session unchanged.
- **[ACP clients](acp_en.md)** let you handle subagent permission requests and questions in the main session. Cancelling the main task in your IDE also stops unfinished subtasks. Controls vary by client.

# 主 agent 与子 agent

在 Deep Code 中，你可以让主 agent 把独立的任务委派给子 agent。子 agent 在后台工作，完成后自动把结果发给委派它的 agent。你可以留在主会话中继续工作，也可以切换到子会话查看进度或追问。

## 委派任务

在有 GitLab CI 配置的项目中，试着向主 agent 发送以下请求。

```text
请让一个名为 gitlab-ci-check 的子 agent 阅读 .gitlab-ci.yml 和它引用的本地文件，
找出合并请求中会运行的测试。你同时检查 README 中的本地测试命令。
最后对比两份清单，指出哪些测试只在 CI 中运行。只读文件，不执行测试或修改代码。
```

子 agent 从独立的对话开始，无法看到主会话之前的消息。委派时请写清任务范围、必要的上下文和预期结果。各 agent 共享同一个工作目录，如果需要修改代码，尽量让不同的 agent 负责不同文件。

## 在 CLI 中切换会话

| 操作 | 用法 |
| --- | --- |
| 查看当前任务的所有 agent | 输入 `/subagents`。主 agent 始终排在第一位，`← current` 标出当前会话。 |
| 查看子任务 | 输入名称筛选，用 `↑`、`↓` 选择并按 `Enter`。切换后，输入框下方会显示 `🤖 gitlab-ci-check`。 |
| 返回主会话 | 在 `/subagents` 中选择第一行。切换会话不会停止正在运行的任务。 |
| 恢复历史会话 | `/resume` 只列出主会话。在子会话中打开时，所属主会话标有 `← current main`。恢复后，用 `/subagents` 找到原来的子会话。 |

## 等待、停止和继续

主 agent 完成本轮回复后，如果仍有子任务未完成，状态栏会显示 `waiting_for_agent` 和旋转动画。此时可以继续发送消息。若子 agent 需要[权限确认](permission.md)或等待你回答问题，按提示用 `/subagents` 切换到对应会话处理。

在主会话等待时，按 `Esc` 或 `Ctrl+C` 会中断主 agent 及其所有未完成的子任务。要只停止某个分支，先切换到该子 agent 再中断。其他分支会继续工作。

要继续中断的子任务，切换到子会话并输入 `/continue`。你也可以在已完成的子会话里直接追问。

```text
请再检查哪些测试只在默认分支运行，并列出对应的规则和文件位置。
```

即使主 agent 此前已经完成或被中断，子 agent 重新工作时，主 agent 也会重新进入等待状态。新结果会自动交给主 agent 继续处理，无需手动转发。仅查看子会话不会重新启动任务。

## 多层委派

默认情况下，主 agent 可以创建子 agent，整棵树最多有 8 个活跃子 agent。要让子 agent 也能委派任务，可将 `subagent.maxDepth` 设为 `2`。例如，`gitlab-ci-check/rules` 的结果会先交给 `gitlab-ci-check`，再由它向主 agent 汇报。调整深度或数量请参阅[子 agent 限制](configuration.md#subagent--子-agent-限制)。

## 在 IDE 中使用

- **VS Code 插件**支持在聊天面板的下拉列表中切换 agent。点击 **Review permission** 或 **Reply** 处理待确认事项。主 agent 等待时，点击 **Stop** 可中断整棵树。
- **Trajectory** 可从 VS Code 聊天面板顶部打开。选中委派记录或返回结果，点击 **Open** 查看子 agent 的轨迹。用 **Parent call** 定位到上一级的委派记录，用 **Main agent** 返回主轨迹。查看其他 agent 的轨迹不会切换聊天会话。
- **[ACP 客户端](acp.md)** 可以在主会话中处理子任务的权限请求和问题。通过 IDE 取消主任务也会停止未完成的子任务。具体控件取决于客户端。

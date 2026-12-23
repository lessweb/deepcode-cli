# 在 IDE 中通过 ACP 使用 Deep Code

支持 Agent Client Protocol（ACP）的 IDE 可以用 `deepcode acp` 启动 Deep Code。你可以在 IDE 的对话面板中提问、查看文件改动和确认工具权限。

## 连接 IDE

先按[快速开始](quickstart.md)安装 CLI，在终端运行 `deepcode acp --help` 确认命令可用。然后在 IDE 中添加自定义 ACP 代理。命令和参数分开填写。

```json
{
  "command": "deepcode",
  "args": ["acp"]
}
```

### Zed

打开 Zed 的用户设置文件 `settings.json`，加入以下[外部代理配置](https://zed.dev/docs/ai/external-agents)。已有 `agent_servers` 时，只在其中添加 `Deep Code`。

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

保存设置，打开项目，在 Agent 面板中新建对话并选择 **Deep Code**。

## 配置密钥和项目设置

如果命令行已能正常对话，IDE 通常可以沿用现有的[用户和项目配置](configuration.md)。首次使用时，可按密钥类型选择以下方式。

- **普通 API Key** 可在 IDE 的代理环境变量中设置 `DEEPCODE_API_KEY`，或在 `~/.deepcode/settings.json` 中配置 `env.API_KEY`。
- **DeepCode Plus** 用户可在终端运行 `deepcode --plus`，按提示配置订阅密钥。

不要将密钥提交到项目仓库。修改环境变量后，重新启动 IDE 中的代理。

如需为 IDE 单独指定设置文件，将 `args` 改为 `["acp", "--settings", "/absolute/path/settings.json"]`，并替换为实际绝对路径。该文件替代项目的 `.deepcode/settings.json`，用户级设置仍然生效。

## 验证连接

在项目对话中发送 `/skills`，应能看到可用技能列表或没有技能的提示。再发送一个只读任务，确认模型和工具可以正常工作。

```text
请查看项目根目录，说明如何运行测试。不要修改文件或执行测试。
```

## 会话和工具

各 IDE 提供的控件不同，以下功能以客户端支持为准。

- **对话**支持文本、图片和文件上下文。可以查看流式回复、工具进度及文件差异，也可中断当前任务。暂不支持音频输入。
- **历史会话**可以在同一项目目录中恢复或分叉，包括 CLI 或 VS Code 插件保存的会话。关闭会话会保留历史，删除会话会移除本地记录。
- **计划模式**可以通过 `/plan` 启用，方案完成后可选择是否实施。会话设置中的模型、思考模式和推理强度调整只影响当前会话。
- **常用命令**包括 `/skills` 查看技能、`/init` 创建项目说明、`/compact` 压缩上下文和 `/continue` 继续任务。
- **MCP** 支持 stdio、Streamable HTTP 和 SSE。IDE 传入的服务在当前会话中优先于同名的[本地配置](mcp.md)。用 `/mcp` 检查服务状态。

ACP 中不提供 VS Code 插件的轨迹查看、队列编辑和代码回滚。

## 文件写入和权限

请先保存正在修改的文件。Deep Code 在本地读取文件、执行 Shell 命令。IDE 支持读取和写入文本时，Edit 和 Write 优先通过 IDE 修改已有文件。如果检测到编辑器内容与磁盘不一致，写入会停止。核对并保存改动后，让 Deep Code 重新读取文件再试。缺少所需的 IDE 文件能力时，Deep Code 会在本地写入。

工具按 Deep Code 的[权限设置](permission.md)执行。默认情况下，部分操作可以直接执行。需要确认时，可允许一次或拒绝。选择始终允许会把列出的权限范围保存到项目设置，影响后续同类操作。

## 常见问题

| 现象 | 处理方法 |
| --- | --- |
| IDE 找不到 `deepcode` | 在 macOS 或 Linux 上运行 `command -v deepcode`，在 Windows 上运行 `where.exe deepcode`。将 `command` 改为可执行文件的完整路径。 |
| 在终端运行 `deepcode acp` 后没有输出 | 命令正在等待 IDE 连接。按 Ctrl+C 退出，让 IDE 自动启动它。 |
| 提示缺少密钥或模型请求失败 | 检查 IDE 进程能否访问密钥。在项目目录运行 `deepcode --doctor` 检查 API 连接。若指定了设置文件，诊断时也传入相同的 `--settings` 参数。 |
| 找不到之前的会话 | 确认 IDE 打开的是原项目目录。新会话提交首条任务后才会保存。 |
| 提示会话忙 | 等待当前任务完成或取消它，再发送下一条消息或切换模型。 |

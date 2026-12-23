# 快速开始

Deep Code 是一款开源的终端 AI 编程助手，专为 DeepSeek-V4 系列模型适配，支持深度思考、推理强度控制，并通过 Skills 和 MCP 扩展更多能力。

## 前置要求

使用前请确认本机已安装：

- Node.js `22` 或更高版本
- 一个可用的 DeepSeek API Key

## 安装

使用 npm 全局安装：

```bash
npm install -g @vegamo/deepcode-cli
```

安装后检查版本：

```bash
deepcode --version
```

## 配置 DeepSeek-V4

Deep Code 默认使用 `deepseek-flash`，也支持 `deepseek-v4-pro` 和 `deepseek-v4-flash`。创建 `~/.deepcode/settings.json`，写入你的 DeepSeek 模型配置：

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

把 `API_KEY` 替换成你的 DeepSeek API Key。

常用字段：

| 字段 | 说明 |
| ---- | ---- |
| `env.MODEL` | DeepSeek 模型名称，默认 `deepseek-flash` |
| `env.BASE_URL` | DeepSeek API 地址，默认 `https://api.deepseek.com` |
| `env.API_KEY` | DeepSeek API Key |
| `thinkingEnabled` | 是否启用思考模式 |
| `reasoningEffort` | 推理强度，可选 `"low"`、`"high"` 或 `"max"` |

也可以在项目目录中创建 `.deepcode/settings.json`，为当前项目单独设置模型、权限或 MCP。

更多 DeepSeek 官方配置说明可参考 [Deep Code 集成指南](https://api-docs.deepseek.com/zh-cn/quick_start/agent_integrations/deepcode)。

更多配置项请参考 [configuration.md](configuration.md)。

## 启动

进入你的项目目录：

```bash
cd path/to/your/project
deepcode
```

Deep Code 会在当前目录中启动交互式界面。你可以直接输入任务，然后按 `Enter` 发送。

如果想带着初始问题启动：

```bash
deepcode -p "总结这个项目"
```

### 非交互执行与会话选择

下面的命令执行一次任务，并以 JSON 对象的形式输出助手的最后一条回复。

```bash
deepcode -x -p "总结这个项目" --json
```

- `-x`（`--exec`）需要非空的 `-p`（`--prompt`）。省略 `--json` 时输出回复文本。需要确认权限或回答问题时，非交互执行会失败，可改用交互模式。
- `--last`（`-l`）恢复当前项目最近的会话，`--resume <UUID>`（`-r`）恢复指定会话。交互模式下单独使用 `--resume` 可打开会话列表。
- `--fork [UUID]`（`-f`）复制指定会话，省略 ID 时复制最近的会话。`--last`、`--resume` 和 `--fork` 互斥。
- `--json` 和 `--session-id <UUID>` 仅用于 `--exec`。`--session-id` 给新会话指定未使用的 UUID，不能与恢复或复制会话的选项组合。

### 在 IDE 中使用 ACP

如果 IDE 支持 Agent Client Protocol（ACP），在其设置中添加自定义代理，将命令设为 `deepcode`，参数设为 `["acp"]`。打开项目并选择该代理后，IDE 会自动启动 Deep Code。

如果还没有配置密钥，可以在代理的环境变量中设置 `DEEPCODE_API_KEY`。使用 DeepCode Plus 订阅时，可在终端运行 `deepcode --plus` 配置订阅密钥。

## 第一次可以这样问

可以先从只读任务开始：

```text
总结这个仓库，并说明如何运行它。
```

```text
找出主要入口文件，并解释请求流程。
```

然后尝试让 Deep Code 修改代码：

```text
为登录校验逻辑添加一个单元测试。
```

```text
运行测试用例，并修复失败的测试。
```

也可以让它先给出计划：

```text
在修改文件前，先给出一个为用户列表添加分页的计划。
```

## 常用操作

| 操作 | 用法 |
| ---- | ---- |
| 发送消息 | `Enter` |
| 切换规划模式和默认模式 | `Shift+Tab` |
| 输入多行 | `Shift+Enter` 或 `Ctrl+J` |
| 中断当前回复 | `Esc` |
| 粘贴图片 | `Ctrl+V` (macOS / Linux) 或 `Alt+V` (Windows) |
| 退出 | 连续按两次 `Ctrl+D`，或使用 `/exit` |

## 斜杠命令

在输入框中输入 `/` 可以打开命令菜单。

| 命令 | 作用 |
| ---- | ---- |
| `/new` | 开始新对话 |
| `/resume` | 选择历史对话继续 |
| `/fork` | 从当前对话创建独立的新会话 |
| `/continue` | 继续当前对话，或打开历史会话列表 |
| `/compact` | 手动压缩当前对话上下文 |
| `/plan` | 进入规划模式，也可用 `/plan <任务>` 直接提交规划请求 |
| `/experimental` | 配置实验功能，如思维链摘要 |
| `/copy` | 将最近一条助手回复的文本复制到剪贴板 |
| `/model` | 切换模型、思考模式和推理强度 |
| `/permissions` | 交互式配置工具权限 |
| `/init` | 为当前项目生成 `AGENTS.md` 指令文件 |
| `/skills` | 查看可用 Agent Skills |
| `/mcp` | 查看 MCP 服务状态和可用工具 |
| `/undo` | 将代码和/或对话恢复到之前的状态 |
| `/raw` | 打开显示模式菜单，或在命令后指定 `lite`、`normal` 或 `raw-scrollback` |
| `/exit` | 退出 Deep Code |

## 为项目添加说明

在项目中运行：

```text
/init
```

Deep Code 会帮助你创建 `AGENTS.md`。这个文件适合记录项目约定，例如：

- 项目如何安装依赖和运行测试
- 代码风格和提交要求
- 重要目录说明
- 修改代码前后需要执行的检查

之后 Deep Code 在该项目中工作时会自动参考这些说明。

## 使用 Skills

Agent Skills 适合保存可复用工作流，例如代码审查、发布检查、文档生成或某个框架的固定开发流程。

查看可用 skills：

```text
/skills
```

也可以输入 `/`，在菜单中选择某个 skill。

更多说明请参考 [agent-skills.md](agent-skills.md)。

## 连接外部工具

如果你想让 Deep Code 连接 GitHub、浏览器、数据库或其他服务，可以配置 MCP。

配置后，在 Deep Code 中运行：

```text
/mcp
```

即可查看已连接的 MCP 服务和可用工具。

更多说明请参考 [mcp.md](mcp.md)。

## 权限与安全

Deep Code 可能会读取文件、修改代码或运行命令。你可以通过权限配置控制哪些操作自动允许、哪些操作需要确认、哪些操作直接拒绝。

Deep Code 默认支持 YOLO 模式，可以更流畅地执行读写文件、运行命令等操作。如果你希望更谨慎，可以使用严格模式，让 Deep Code 在执行较高风险操作前询问你。

更多说明请参考 [permission.md](permission.md)。

## 任务完成通知

如果希望 Deep Code 完成任务后通知你，可以配置通知脚本，例如发送 Slack、飞书、系统通知或终端提示。

更多说明请参考 [notify.md](notify.md)。

## 下一步

- 阅读完整配置说明：[configuration.md](configuration.md)
- 配置权限策略：[permission.md](permission.md)
- 编写 Agent Skills：[agent-skills.md](agent-skills.md)
- 配置 MCP 外部工具：[mcp.md](mcp.md)
- 配置任务完成通知：[notify.md](notify.md)

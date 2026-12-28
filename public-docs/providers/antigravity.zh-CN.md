---
title: Antigravity
description: 通过官方 agy CLI 的 ACP 接口在 Paseo 中运行 Antigravity。
nav: Antigravity
---

# Antigravity {#antigravity}

Paseo 通过你已安装的 `agy` CLI 提供的官方 Agent Client Protocol（`agy acp`）运行 Antigravity。Paseo 使用你现有的登录状态驱动本地 CLI，而不会直接调用 Google 端点。

## 开始使用 {#getting-started}

Antigravity 内置于 Paseo，无需安装插件。在这个版本中它默认关闭，需要手动添加；Paseo 默认通过 T3 运行 Antigravity，请参阅[通过 T3 使用 Antigravity](/docs/providers/antigravity-t3)。

1. 在 daemon 主机上安装 1.5.1 或更高版本的 [Antigravity CLI](https://antigravity.google/docs/getting-started?tab=cli)（`agy`）。
2. 在终端中运行 `agy` 并登录。
3. 在 Paseo 中通过 **设置 → Providers → 添加 Provider → Antigravity** 添加它。
4. 启动 Agent 时选择 **Antigravity**。

如果 `agy` 不在 daemon 的 PATH 中，请使用[命令覆盖](/docs/providers/custom#custom-binary)，并在参数中保留 `acp`。

## 更新 {#updates}

打开 **设置 → Providers → Antigravity** 可以检查 `agy` CLI 是否有新版本，或运行 `agy update`。只有在你打开 Provider 设置或手动刷新检查时，Paseo 才会查询对应平台和架构（`linux_amd64`、`linux_arm64`、`darwin_amd64`、`darwin_arm64`、`windows_amd64` 或 `windows_arm64`）的官方 Antigravity CLI 发布清单。

如果无法访问清单、请求超时、响应内容无法解析，或当前主机架构没有已发布的清单，Paseo 会将更新状态显示为未知。

点击 **Update** 会直接运行 `agy update` 并实时输出日志。自动更新要求使用直接的 `agy` 命令，且在 `acp` 之前不包含额外参数；如果你配置了封装脚本或额外的 `acp` 前置参数，请手动更新 CLI。

### 在主机安装或固定 CLI 版本 {#managed-cli}

在 daemon 主机运行 `paseo provider install-antigravity`，安装最新的官方 AGY CLI。
加上 `--release <版本>` 固定版本，或在命令末尾加入原生账号的 provider ID，为该账号选择版本。
Paseo 校验官方发布包的 SHA-256，并把各版本存放在该主机的 Paseo 数据目录中。
新会话使用选择的版本，运行中的会话继续使用启动时的版本。

## 多账号与转交 {#accounts-and-handoff}

打开 **设置 → Providers → 添加 Provider → 添加 Antigravity 账号**，给每个账号取名并选择登录方式。对于 Google 或 Gemini Enterprise 登录，打开账号详情中的 Google 链接，然后把授权码或回调地址粘贴回 Paseo。每个账号使用独立的登录文件。

在 `config.json` 里为每个账号添加一个 `extends: "antigravity"` 的 provider。为它们设置不同的
`label`，并在 `env` 中为每个账号设置不同的绝对路径 `GEMINI_HOME`。Paseo 使用该目录启动
`agy`，并设置 `AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1`。用下面的命令登录该目录：

```sh
AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1 agy acp --gemini-dir "/profile/绝对路径" --login
```

在同一个聊天的模型选择器中选择另一个账号及模型。发送下一条消息时，Paseo 会把当前聊天的上下文转交给新账号。
正在通过 **Antigravity (via T3)** 运行的聊天也可以这样转交到原生账号。

### 导入 T3 账号 {#import-accounts-from-t3}

在 daemon 主机上运行：

```sh
paseo provider import-t3-antigravity
```

默认读取 `~/.t3/userdata` 或 `$T3CODE_HOME/userdata`。如果 T3 用的是另一个目录，通过
`--t3-state-dir` 指定存放 `settings.json` 的目录。导入会创建原生 provider，复制各账号的本地 OAuth
token 文件或由 T3 保管的 API 密钥，并迁移认证方式、Google Cloud 设置、二进制路径、自定义模型、环境变量与启用状态。
如果 T3 使用它管理的 CLI，Paseo 可以直接启动该二进制。重复导入会保留 Paseo 里已有的配置和凭证。

如果导入提示需要重新登录，用该 provider 的 `GEMINI_HOME` 路径运行：

```sh
AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1 agy acp \
  --gemini-dir "/导入的/profile/绝对路径" --app-data-dir antigravity-acp --login
```

如果 API 密钥由外部服务保管，在设置里打开导入的账号并选择 **设置 API 密钥**。Paseo 会把新密钥保存在该账号的私有 profile。重新加载运行中的会话即可使用新密钥。

要带回可续聊的历史，请在本地 Paseo daemon 运行时加上 `--with-history`。Paseo 从 T3 的
`statev2.sqlite` 识别会话，将 AGY 原生记录复制到各账号的 profile，并用原工作目录加载。
对于只保存在 T3 的聊天，Paseo 会将消息、可读取的用户附件和近期的命令、编辑及动态工具记录导入新的原生会话。
发送第一条消息时会附上导入的上下文和文件引用。每个聊天最多导入 50 MiB 的附件。
重复运行会保留 Paseo 已有的原生记录和已导入的聊天。命令会报告无法读取的文件、账号或工作目录。
已在 Paseo 里的 **Antigravity (via T3)** 聊天仍可在聊天中转交给原生账号。

在 Git 链接工作树中，原生 AGY 完成一轮后可以记录文件 checkpoint。工作树仍与 checkpoint 一致时，
可以从最近一次 checkpoint 对应的消息回退文件。暂存区和聊天记录会保留。

### 共享 agy 和内容 {#shared-agy-and-content}

每个账号都有自己的 `GEMINI_HOME`，agy 只从这个账号里读取插件、技能、规则和 MCP 服务器。
Paseo 会让各账号与默认账号（`~/.gemini`，或默认提供方配置的 `GEMINI_HOME`）保持一致：

- `config/plugins` 里的插件、`config/skills` 里的技能、`GEMINI.md` 和 `AGENTS.md`，以及
  `antigravity-cli/mcp` 里的 MCP 服务器，会在 daemon 启动、账号变化和每次开会话前复制到各账号。
  插件只需在默认账号里安装或更新一次。
- Paseo 只替换或删除它自己复制过去的内容。账号里原本就有的同名内容保持不变。
- 在 **设置 → Providers** 里打开某个账号，可以查看每一项的状态、为这个账号关掉某一项，或选择
  **立即同步**。默认的 Antigravity 提供方会列出所有账号，并提供 **同步所有账号**。
- 从 T3 导入的账号可能在用 T3 自己的 agy 版本，Paseo 不会更新它。账号页面会提示这一点；
  选择 **改用共享 agy** 即可改用默认账号的 agy。

## 账号用量 {#account-usage}

打开 **用量**，手动刷新 Antigravity 账号或刷新该主机的全部账号。
Paseo 会用对应的 profile 执行[用量](#usage)一节所述的额度命令，显示 CLI 返回的额度。
打开页面和后台轮询只读取本次 daemon 运行期间缓存的结果。如果本机 profile 有近期原生用量记录，
用量卡还会显示近七天可读取的本地 token 汇总，并在记录提供模型名称时按实际模型列出用量。默认账号会归集本机标准 CLI 与 IDE 目录，隔离账号只读取自己的 profile 和导入时关联的 T3 记录。

## 权限 {#permissions}

Paseo 连接到 `agy acp`，并显示 CLI 提供的权限模式。**Full access** 是默认模式。

| 模式         | 效果                                                                                               |
| ------------ | -------------------------------------------------------------------------------------------------- |
| Full access  | 如果工具请求只提供一个 **Allow once** 操作，Paseo 会自动批准。Antigravity 仍会执行自己的工具策略。 |
| Default      | 如果 Antigravity 的策略要求批准编辑或命令，Paseo 会显示审批请求。                                  |
| Accept edits | Antigravity 会自动批准工作区内的编辑，仍会询问需要审批的命令。                                     |
| Auto         | Antigravity 可以在工作区外写入文件，无需请求审批。                                                 |
| Plan         | Antigravity 先规划，再执行。                                                                       |

使用 `agy` 1.6.4 时，**Auto** 模式仍可能在运行 MCP 工具前请求审批。

切换到 **Full access** 或从该模式切换到其他模式前，请先完成或停止当前轮次。

## 登录和条款 {#sign-in-and-terms}

Antigravity 的[条款](https://antigravity.google/terms/)和[常见问题](https://antigravity.google/docs/faq/)允许通过其支持的接口运行未经修改的 harness。这包括 Paseo 使用的 `agy acp` 连接，以及由其他 Agent 作为子 Agent 启动的 Antigravity Agent。

个人 Google 登录（`oauth-personal`）使用你的 Antigravity 套餐配额。如果你希望按用量付费，或者你的 Agent 会达到套餐限额，请配置 API 密钥认证（`GEMINI_API_KEY` 或 `agent-platform`）。

## 用量 {#usage}

Paseo 在 **Usage** 中显示你的 Antigravity 套餐配额。在 `agy` 1.5.22 或更高版本上，Paseo 会运行 `agy usage --output-format json`。在较早版本（或不支持 `usage` 子命令的封装脚本）上，Paseo 会回退到 `agy -p "/usage" --output-format json --print-timeout 20s`。这两条命令都不会启动模型轮次，也不消耗模型配额，但每次运行都会在 Google 后端刷新你的配额。

除非你在 Provider 环境中显式设置了 `AGY_CLI_DISABLE_AUTO_UPDATE`，否则 Paseo 会在检查用量时设置 `AGY_CLI_DISABLE_AUTO_UPDATE=true`，以禁用 `agy` 的后台自动更新。

Paseo 只在你选择 Antigravity 卡片上的 **Refresh** 或 **Refresh all** 时运行该命令。daemon 启动、打开 Usage 或任何定时计划都不会运行该命令。在 daemon 启动后你第一次刷新之前，卡片会显示尚未检查用量。刷新之后，卡片会保留该结果，直到你再次刷新。

API 密钥认证没有订阅配额，所以使用 API 密钥时，Antigravity 卡片会显示一条说明，而不是配额。对于未返回配额桶的托管 Google Workspace 或 Gemini Enterprise 账号，卡片会显示 `agy` 返回的说明。

## 会话和工具 {#sessions-and-tools}

- Paseo 可以导入 CLI 历史。已有 Paseo 历史且 CLI 公告支持恢复时，重新打开聊天会使用 ACP resume。如果 CLI 报告原生会话已丢失，Paseo 可创建新会话，并在下一条消息中带入已保存的上下文。
- Antigravity 提供斜杠命令和技能、接收图片附件，也会使用为 Agent 配置的 MCP 服务器。CLI 公告对应能力时，Paseo 会用 ACP 原生格式发送音频、PDF 和文本附件。带自由文本的表单回答也可上传附件。
- 当前轮次运行时，可以用 **Steer** 追加指令，也可以中断当前轮次来改变方向。CLI 支持多根工作区时，将账号的 `options.additionalDirectories` 设为绝对路径数组，即可加入其他项目目录。
- 本地 Antigravity 会话会从 `agy` 的本地转录日志中把派生的子 Agent（包括嵌套子 Agent）显示在 Paseo 的 **Subagents** 轨道中；启用 wrap 或 `--remote-agent` 的会话则以内联卡片显示子 Agent 调用。原生 profile 记录能关联到启动工具时，也可以在主聊天中查看子 Agent 的记录。

输入 **/skills**，可展开查看工作区和当前账号发现的技能文件。Paseo 的 MCP 工具支持按需发现，自定义 MCP 服务器继续由 Antigravity 直接连接。

要从旧消息重来，可以在该消息的菜单中选择回退对话。Paseo 会创建新的原生会话，并把回退点之前保留的聊天摘要带入下一条消息。此操作只影响对话历史。

升级 Paseo 后，较早的 Hub 触发器可能会提示其 Antigravity 模型不可用。请在 Hub 中打开该触发器，并重新选择模型和思考级别。

## 故障排查 {#troubleshooting}

在 Paseo 中打开 **设置 → Providers → Antigravity**，然后在 ⋮ 菜单中选择 **诊断报告**。报告会显示 Paseo 运行的命令、daemon 找到 `agy` 的位置、`agy` 的版本、模型数量，以及 `agy` 是否在 SSH 会话中运行。

### 缺少新模型 {#new-models-are-missing}

Paseo 会在首次启动（或升级 `agy` CLI 后）探测一次 Antigravity 的模型和思考级别，并将目录缓存到磁盘以便在 daemon 重启后复用，不会在后台定时轮询。当你的账号获得新模型时，请打开 **设置 → Providers → Antigravity** 并选择 **刷新**。

### Paseo 显示的模型与 `agy models` 不同 {#paseo-shows-different-models-than-agy-models}

`agy` 在同一台机器上保存两份登录状态。在 SSH 会话中，`agy` 从 token 文件读取登录状态。在 SSH 会话之外，`agy` 从操作系统的密钥环读取登录状态。如果两份登录状态使用不同的 Google 账号，你的终端和 Paseo 会显示不同的模型。[Antigravity CLI issue 1336](https://github.com/google-antigravity/antigravity-cli/issues/1336) 跟踪此行为。

Paseo 使用 daemon 的环境运行 `agy`。从 SSH 会话启动的 daemon 会在 SSH 会话中运行 `agy`。由桌面会话或服务管理器启动的 daemon 会在 SSH 会话之外运行 `agy`。诊断报告中的 `SSH session` 行会显示当前属于哪种情况。

如果该行显示 `SSH session: no`，请在 daemon 主机的终端中执行以下步骤：

1. 列出 Paseo 所用登录状态下的模型：

   ```bash
   env -u SSH_CONNECTION -u SSH_CLIENT -u SSH_TTY agy models
   ```

2. 如果列表与预期不符，请用同一份登录状态启动 `agy`：

   ```bash
   env -u SSH_CONNECTION -u SSH_CLIENT -u SSH_TTY agy
   ```

3. 运行 `/logout`，然后用拥有你的订阅计划的账号登录。
4. 在 Paseo 中打开 **设置 → Providers → Antigravity** 并选择 **刷新**。

如果该行显示 `SSH session: yes`，请在非 SSH 会话的终端中执行相同步骤。第 1 步使用 `SSH_CONNECTION=1 agy models`，第 2 步使用 `SSH_CONNECTION=1 agy`。

如果想保留两份登录状态，并让 Paseo 使用 SSH 终端的那一份，请在 `~/.paseo/config.json` 中为该 Provider 设置一个 SSH 变量：

```json
{
  "agents": {
    "providers": {
      "antigravity": {
        "env": { "SSH_CONNECTION": "paseo" }
      }
    }
  }
}
```

运行 `paseo reload`，然后选择 **刷新**。之后该行会显示 `SSH session: yes (SSH_CONNECTION)`。

### 无界面 Linux 或 SSH 主机上的密钥环错误 {#keyring-errors-on-headless-linux-or-ssh-hosts}

当无界面 Linux 或 SSH 主机上的系统密钥环被锁定或不可用时，`agy` 可能无法读取或保存登录状态。请在 `~/.paseo/config.json` 中为该 Provider 设置 `AGY_CLI_FORCE_FILE_TOKEN_STORAGE` 为 `1`，让 `agy` 改用基于文件的 token 存储：

```json
{
  "agents": {
    "providers": {
      "antigravity": {
        "env": { "AGY_CLI_FORCE_FILE_TOKEN_STORAGE": "1" }
      }
    }
  }
}
```

运行 `paseo reload`，使用 `AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1 agy` 重新登录，然后在 Paseo 中选择 **刷新**。

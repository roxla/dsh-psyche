# Psyche Project MCP

独立 stdio 服务用来读取 Owner 指定的一个心灵项目分支，也可按单独授权提交待审核检查点。服务通过 Psyche 本机进程协议登记，浏览器按激活代次授权。读写均复用既有 Core 治理。Node.js 24.9.0 或以上可运行。

## 使用

1. 在独立环境安装 `dsh-psyche-mcp-0.1.3.tgz`。运行 `psyche-mcp keygen mcp.pem`，保存私钥文件并复制输出的组件标识和公钥。应为不同的开发工具使用独立的参与者密钥与激活授权。
2. 启动已完成人格初始化的 Psyche，使用 Owner 签名在「设置 → 能力插件 → 配对本机进程」填写组件和公钥。保存生成的配对 JSON。
3. 在 MCP 客户端配置 stdio 命令 `psyche-mcp connect <mcp.pem 的路径> <配对 JSON 的路径>`。工作台显示「心灵项目 MCP」后，签名授权并启用。
4. 在该参与者卡片选择「共享项目分支」，填入已绑定项目的桌面会话 ID 和要授权的分支键。通用进度使用空分支键。读取「已共享」核对项目和分支。

| 工具 | 结果 |
| --- | --- |
| `psyche_project_index` | 已授权项目分支的标识和名称。 |
| `psyche_project_brief` | 项目简报，返回 Markdown。可选 `revision`。 |
| `psyche_project_checkpoint` | 检查点标识、版本及授权简报。可选 `revision`。 |
| `psyche_project_search` | 按 `query` 搜索检查点明确引用的来源，最多八条片段。可选 `revision`。 |
| `psyche_project_versions` | 分支获准读取的版本和保存时间。使用 `nextBefore` 作为下次请求的 `beforeRevision`。 |
| `psyche_project_decisions` | 当前仍可读取的历史决策和保存它的版本。可选 `revision` 读取单个版本。 |
| `psyche_project_submit_checkpoint` | 提交一个待审核草稿。必填 `requestId`、`expectedRevision` 和 `draft`。 |

检索需要在共享表单中勾选「允许检索检查点引用的来源片段」。历史查询及指定 `revision` 需要勾选「允许读取此分支的历史版本及决策」。检索指定版本的来源需要两项授权。每次读取复核分支归属、请求版本和实际证据。撤回来源时收回有关版本、决策及片段。撤回共享、解除会话关联、归档项目或注销参与者后，调用返回不可用。进程重连使用新的配对凭据和授权。

提交前在此 MCP 实例的分支共享中勾选「允许提交此分支的待审核草稿」。从检查点读取 `expectedRevision`，生成本次稳定的 `requestId`（12 至 80 个字母、数字、下划线或短横线）。`draft` 包含 `goal` 与至少一项 `completed`、`blocker`、`nextStep`、`decision`，各字段限 320 字符的单行文本。

提交返回 `submissionId` 和处理状态，待审期间仍读取原版本。Owner 在「设置 → 能力插件 → 检查点草稿审核」查看并签名决定。批准产生同一分支的新检查点和受该分支约束的外部来源记录。批准要求提交方仍具当前授权，且分支版本与预期一致。拒绝清除待审正文并保留审计回执。同一请求及内容可安全重发。

安装包使用固定的 [`@modelcontextprotocol/sdk@1.31.0`](https://www.npmjs.com/package/@modelcontextprotocol/sdk/v/1.31.0)，MIT。stdio 使用 [MCP 2025-11-25 传输契约](https://modelcontextprotocol.io/specification/2025-11-25/basic/transports)。开发自检在工作区运行 `node packages/mcp/test/project-context-development.mjs`。

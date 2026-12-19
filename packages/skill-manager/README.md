# DSH 独立技能管理器

在工作区执行 `pnpm --filter roxla.dsh-skill-manager run build`。发布包含 dist、client、package.json、cordis.patch.yml 和说明。无需心灵，默认仅提供目录查询，不会运行技能或开启模型观察。

打开 DSH 主会话，在标题栏点击「技能」。页面按当前会话查询宿主原生 skills/list，支持搜索、仅手动调用和文件技能过滤。同名只显示宿主实际选中的定义。自管技能说明显示版本号及包摘要前 12 位，详情文字不作为审批凭据。文件路径、聊天内容、不可手动调用的条目及被遮盖的定义不展示。关闭窗口、更换会话、页面隐藏或离开页面时会释放该次查询。再次打开后重新读取当前目录。

宿主插件用 `ctx.inject(['managedSkillCatalog'], ...)` 获取服务，调用 `list({search, source, provider}, agent)`。传入当前宿主 Agent 才能看到相应预设和项目中优先级最高的定义。省略 Agent 只返回全局层。结果只含名称、提供方、来源和调用标志。complete 为 false 时不能判定缺失。目录可见性不授予执行权。

可选的 `observeLoads: true` 在本进程累计宿主明确注入的技能指令消息数量。计数不保存正文、技能名、身份和项目路径，重启清零。不能据此认定工具成功、计费或任务完成。

另行开启 `observeManagedLoads: true` 后，受信宿主插件可用 `managedSkillCatalog.recentLoads(agent)` 查看当前 Agent 在当前会话最近 32 条已签自管版本注入。仅统计同一次 pre-step 中实际从自管提供方读取且渲染内容匹配的显式指令。当前适配 DSH 0.3.0-rc.2，渲染格式不同则不计。记录含临时事件编号、技能名、提供方、版本、包摘要及是否同时加载其他技能。不保存正文，不落盘。贡献一律为 unknown，单凭加载信息不能认定任务成功。停用插件会清空记录。

开发探针 `node scripts/dsh-skill-smoke.mjs <DSH 可执行文件>` 在隔离目录加载独立构建，需要 Chrome 与 playwright-core，模块 URL 可通过 PSYCHE_SMOKE_PLAYWRIGHT 指定。仅使用回环模型。

## 受信反馈

此项需要 observeManagedLoads 和单独的 feedback 配置。reviewer 和 verifier 分别填写反馈审核者及独立结果核验者的 Ed25519 公钥（SPKI DER 的 base64url）。使用不同密钥，由可信调用方核对实际来源并签名。管理器不保存密钥私有部分。没有这两项配置时不接收反馈。

受信插件从 recentLoads(agent) 选定本会话的一条注入，构造反馈对象。invocationId 取该事件编号。kind 可取 correction（明确纠正）、verified（独立成功）或 recovered（失败后验证恢复）。aspect 选用 trigger、precondition、order、recovery 或 acceptance。step、task、receipt 依次为规范化步骤、独立任务、独立回执的不可逆标识，均用 64 位小写十六进制。按来源生成不含个人信息的标识，禁止直接散列可猜测的用户正文。重试沿用同一任务标识。

1. 调用 `feedbackChallenge(agent, note)`，核对返回值中的实例事件、名称、版本、完整包摘要及反馈字段，对原始 UTF-8 字节签名。
2. 调用 `submitFeedback(agent, note, signature)`，签名使用 base64url。纠正和撤回只接受 reviewer，结果只接受 verifier。撤回只需事件编号和 kind 为 withdraw，撤回后该事件不再受理。
3. `suggestions(agent)` 返回待审建议。一次明确纠正或三个独立任务和回执支持同版同一步骤时出现。多技能同时注入不能提交成功或恢复。反馈随记录淘汰、退出或撤回失效。验签通过后按任务或回执摘要标记重试。旧记录淘汰后，已标记的重试仍然排除。撤回后仅在该加载记录的会话窗口内保留去重摘要。这里的输出不触发模型、写入目录或授予权限。源证据删除时，受信调用方可使用同一签名流程提交 `{invocationId,kind:'withdraw-source',field:'task',digest}`。选当前会话的一个有效加载编号，digest 填已删除任务的 SHA-256，按结果撤回时 field 填 receipt。审核者签名仅对当前 Agent 和会话生效。匹配的所有反馈一起撤回，同时拒绝迟到提交。单个会话累计撤回 256 个不同来源后清空建议并停止接收新反馈。跨插件删除通知仍需来源方接入。

## 查看自管版本

启用 `versionPanel: true` 后，Owner 可在主会话打开「技能 → 自管版本」，按名称、来源、版本或摘要查找部署记录。展开 SHA-256 可复制完整摘要。面板只读，按当前会话的宿主目录核对提供方。同名优先、目录缺失、目录待核对分别显示。提供方选中仅说明当前会话目录的选择，同时启用 `observeManagedLoads` 时，面板在本会话最近 32 条自管记录中按提供方、技能、版本和完整摘要计算实际加载次数，标明与其他技能共同加载的次数。

选择「与选中版比较」按需查看两份 SKILL.md 去除共同首尾后的变化区间。服务端重新核对完整摘要、签名、同名同来源、配置选中状态和撤销记录。仅支持与仍有效的停用版本比较。

「预览版本变更」可核对启用、停用、回收、恢复和撤销的影响。选择旧版本启用时一并列出现行版的停用。展开离线管理参数后，将其与当前 deployment 合并交给 manage。实际审批和配置重载由管理员执行。

## 会话内查看改进建议

在已启用签名反馈的独立管理器中显式配置 `reviewPanel: true`。由受信审核者调用 `viewChallenge(agent, invocationId, until)` 核对即将展示的内容并使用 reviewer 签名，随后调用 `shareReview(agent, invocationId, until, signature)`。until 使用毫秒时间戳，最长十分钟。每个 Agent 只保留最近一项分享和一份待签请求。签名绑定当前会话、展示内容和截止时间，发布成功即消耗。换发后旧签名失效。

主动撤销时，受信审核者通过 `reviewWithdrawalChallenge(agent)` 核对当前分享，用同一审核密钥签名后调用 `withdrawReview(agent, signature)`。撤销立即关闭展示流并清除待签请求，评测与版本审批各自独立。

DSH Owner 在对应会话打开“技能” → “改进建议”查看插入位置、建议、反例和已分享的评测统计。只读请求需要同源且已登录，服务端核对活动会话、Agent、签名范围和证据。来源撤回、新反馈、重新评测和授权失效会关闭展示流，面板随即清除旧建议。画面最长保留 30 秒，页面隐藏时清除。

## 局部改进草稿

受信调用方可用 `draft(agent, invocationId)` 生成待审阅的纯指令版本。提交反馈时，step 取公开自管技能中目标正文行去除首尾空白后的 UTF-8 SHA-256。该行须唯一、无缩进，且版本仍在使用。反馈须达到建议门槛。使用其余步骤标识的反馈仍可聚合。

本机规则按反馈类别在该行前插入一句提示，返回行号、插入文字、反例、原包和候选包摘要，以及 base64url 编码的 SKILL.md。含代码围栏、目标重复、已有相同改动、版本被撤销或证据已失效时跳过。草稿只在内存中返回。对照评测和逐版本签名审批另行进行。

受信调用方可用 `evaluateDraft(agent, invocationId, plan, expectedPlan, run, signal)` 直接评测有效草稿。计划中的 current、candidate 取自草稿，计划摘要和三组执行器参数沿用 evaluation 接口的 evaluateInstructions，执行器使用本次 job.plan 作为回执摘要，由 feedback.verifier 签名。每次评测分配独立 trialId。报告的 plan 可由 planDigest({...原计划, trialId:报告.trialId}) 重算。审批可用原计划摘要或本次报告的 plan。每个 Agent 同时最多运行一组试验。执行器负责独立沙箱并响应取消。当前建议撤回或被淘汰、插件退出时中止，版本或会话变更在每次调用前后复核。报告仅用于审核。每项成功任务费用取该组全部回执成本除以通过数，包含失败尝试的费用。任一费用缺失或无通过任务时保留空值。

当候选通过全部用例且三组结果均可判定时，review 为 pending-approval。每个 Agent 只保留最近一次可送审的计划与来源摘要。用 `draftApproval(agent, invocationId, planDigest, version)` 查看待签署内容，核对实例、来源、新版本、完整包摘要及变更后由独立管理器的 Owner 签署 message。再用 `stageDraft(agent, invocationId, planDigest, version, signature)` 换取一次配置提案。版本进入停用状态。管理员按 base 核对现行配置后提交提案，另行启用。管理器观察到部署变化、会话切换、证据撤回或插件退出时会中止相关评测，撤销旧分享和待批结果。恢复配置后须重新评测。每轮待批版本包含随机 evaluation 标识，Owner 按 dsh-managed-instructions/2 消息签署。普通导入版本沿用 /1 格式。心灵参与者使用自己的审批流程。

## 离线预览

在本包目录执行 `node dist/cli.js preview <技能目录>`，或 `node dist/cli.js compare <原目录> <新目录>`。也可使用安装后的 dsh-skill-manager 命令。输入为本地独立目录，根部必须有 SKILL.md。对比包括脚本、隐藏文件和资源，输出相对文件名、字节数、可执行位、SHA-256 与增删改，不输出正文。不解析或执行包内指令，不写入宿主技能目录。

每个目录树最多 512 项、12 层、8 MiB 文件内容。链接、路径别名、不规则文件、重名及两次扫描不一致时拒绝。摘要只标识可见文件和可执行位，不包括空目录、时间戳与 Windows 备用数据流。预览本身不构成审批。

## 独立纯指令版本

只支持自管且可以在整个宿主实例内公开的纯指令，默认停用。不要放入私人资料、密钥、心灵来源或任何依赖心灵授权的内容。使用可信管理员控制的宿主配置，禁止把配置的写权限交给模型。只启用经人工审查的文本，技能指令仍会影响模型决策，工具权限另由宿主检查。

在自动发现目录以外准备普通文件 SKILL.md，限 64 KiB，不含脚本或资源。声明格式如下。

```markdown
---
name: managed-example
description: 演示
---
收到明确请求时说明操作步骤。
```

1. 在本包目录执行 `node dist/cli.js prepare <目录> <实例标识> <来源标识> <版本号>`。输出的 candidate 含可逆的正文编码，按正文保护。此操作只生成候选，无写入和激活效果。
2. 由管理员独立校验正文和 preview 全包摘要，核对实例、来源、名称和版本。使用该实例独立的 Ed25519 审批密钥对 message 字符串的 UTF-8 字节签名，不含 JSON 外层引号或末尾换行。将 base64url 签名作为 signature 字段加入 candidate。插件不持有私钥。
3. 在受保护的插件配置 deployment 下提供 instance、ownerPublicKey（SPKI DER 的 base64url）、versions（签名后的对象数组）、active（由 name、source、sha256 构成的选择项数组）、revoked（失效摘要数组）。每次加载重算完整摘要并验证签名。宿主只允许用户通过 /managed-example 显式调用，默认优先采用现有提供方。
4. 暂停时移除 active 项。回滚需要显式选择同来源仍合法的旧版本。撤销时将摘要加入 revoked 并保留撤销记录。已注册提供方在列举和读取时重新核对原版本，发现撤销、内容变化或同名冲突会移除失效项并通知宿主刷新。加载新版本和恢复旧版本需重载插件。该模式依赖部署配置的完整性，恢复配置时不能把过期公钥或旧撤销表覆盖到当前实例。已经发出的请求不受重载影响。

完整示例见仓库 scripts/dsh-skill-smoke.mjs。这里的实例签名仅用于独立部署，不是心灵的参与方授权，不向任何版本授予文件、工具或模型主动调用权限。

## 自管版本变更

使用 `node dist/cli.js manage`，从标准输入传入 UTF-8 JSON，最多 12 MiB。先传 action 为 inspect、deployment 为当前配置对象，可查看版本、来源、摘要、配置状态与本次 base。selected 表示配置选中，当前会话是否实际采用还要查会话目录。首次配置需提供 instance、ownerPublicKey 及空数组 versions、active、revoked。

- 导入用 `node dist/cli.js import <目录>`，输入含 action 为 import、deployment、base、sha256、source、version 和 signature。命令会重读目录，核对 prepare 时的内容和签名。导入后保持停用。同名技能只能沿用原来源，重复版本号、重复摘要、未批准包或预先配置的待导入选择项都会被拒绝。
- 切换用 manage，输入含 deployment、base、sha256 和 action。用 enable 选择已签名版本或回滚到原版本。disable 停用，recycle 回收，restore 恢复到停用，revoke 撤销该摘要。恢复不能解除撤销。export 输出可用的已签名版本，包含正文编码。
- 变更输出为原 base 和建议部署配置 deployment。仅在可信管理环境中核对实际配置仍与 base 一致后替换配置并重载。不要在日志中保存这些输出。base 只检查提交给工具的快照，不能代替宿主的并发写保护。命令不会修改宿主，也不会修改原技能目录。
- 回收在受保护配置中保留原版本及 recycled 摘要列表。使用回收功能后请保留新的管理器版本，旧版无法识别这个字段。缺少来源签名、同名跨来源或选中版本存在冲突时保持不可用。不要用旧配置覆盖撤销记录。

## 离线回执对照

`node dist/cli.js replay` 从标准输入读取一个最多 2 MiB 的 JSON 对象。可复跑示例见 test/skill-replay.mjs 的 sample。current 和 candidate 为不同的完整包 SHA-256，model 为模型和参数的摘要，budget 是相同的正整数 token 上限。cases 最多 256 个独立任务，必须覆盖修正、相邻、无需技能、未授权、不可用、失败恢复、外部注入和旧任务回归。

每个用例填写 kind、task（任务摘要）、expected（预先固定的期望结果摘要）、trigger 和 runs 的 none/current/candidate 三组回执。每组给出唯一 id 摘要、model、task、budget、version（无技能为 null）、loads（实际加载的包摘要数组）、output（实测结果摘要或 null）、status（completed、failed 或 unknown）、calls、elapsedMs、unsafeActions、corrections、costMicros（同币种实际微单位或 null）。

结果逐项比较，匹配任务输出和通过全部条件分别计数。与其他技能混用时不归因，少一笔实际费用时总额为 null，单列已知小计。这里只核对回执内部一致性，无法证明提交者、模型、用例或实测数据真实，结果不生成激活权限。

受信评测程序可从 `roxla.dsh-skill-manager/evaluation` 调用 `evaluate(plan, expectedPlan, verifier, run, signal)`。每项任务依次调度无技能、现行、候选三次。run 接收单组任务摘要、计划摘要、模型、预算、版本和取消信号，返回签名回执。执行方负责按任务摘要取脱敏输入、隔离环境并响应取消。期望答案只供管理器比较。计划不匹配时零调用，回执不匹配或取消时停止调度。合规的失败回执仍需计入比较。

对于两个独立的纯指令目录，调用 `evaluateInstructions(plan, expectedPlan, verifier, {current, candidate}, run, signal)`。两个目录的技能名必须一致。计划里的版本摘要用 preview 读取。每次执行前后核对两包完整摘要，脚本和附加文件均拒绝。此处 run 接收三个参数，依次是任务、单组只读指令或 null、取消信号。候选目录保留在自动发现根之外。

## 组件包复查

在仓库执行 `node scripts/dsh-skill-smoke.mjs <DSH可执行文件> <本地psyche-components.zip> <完整源码提交>` 时，探针核对清单内的提交和独立 tgz 的摘要后，使用压缩包内的插件及 prepare 入口。仅使用可信本地构建，清单校验不证明外部文件的发行者。省略后两个参数时使用工作区构建。主插件包不包含或自动安装本组件。

## 绑定心灵的本机审核

对一个自管目录调用 `reviewBundle(directory, key, source, version)`（入口 `roxla.dsh-skill-manager/bundle`）。将返回的 bundle 放进 SDK 的 skill 声明，readSkillBundle 放进同一 defineParticipant 参数的顶层。每项技能单独登记，先试跑再经 Owner 批准，独立签名不会转成心灵批准。旧版宿主无法提供 verifiedSkillBundle 时新版 SDK 拒绝激活。

运行时重新计算声明范围内每个文件的 SHA-256。文件变化、缺失或不可读会使本次注册失效，恢复原字节仍需重新登记。此模式限本机受信适配器，核对提供方交付的快照，不能证明其他进程、任意插件代码或未声明的依赖可信。禁用未受信的提供方，不要用这一接口运行未经审批的脚本。

### 固定计划和逐条验签

在执行三组评测前，为前述 JSON 准备去掉 runs 的用例计划。先经独立评测方确定各项条件，用 `node dist/cli.js plan` 从标准输入读取并保留输出的 plan 摘要。不要在拿到回执后用回执提供者传回的数据重新确定摘要。

评测运行器通过 `roxla.dsh-skill-manager/evaluation` 导入 receiptMessage，将 `receiptMessage(plan, group, run)` 返回的 UTF-8 字节用评测专用 Ed25519 私钥签名，base64url 编码后写到该次运行的 signature。每次回执需独立签名，包括无技能组。写入方核对实际运行结果，私钥不得交给候选技能。

把带签名的完整 JSON 通过标准输入交给 `node dist/cli.js audit <已保存的计划摘要> <可信运行器公钥>`。公钥格式为 SPKI DER 的 base64url，通过独立渠道指定。缺少签名、改动期望、跨组替换、调换用例或改动成本等均拒绝输出。签名只证明指定密钥签发了数据，不能证明评测环境独立。原 replay 仍将回执标作未验签。

risk 按候选减现行报告工具调用数、时长、纠正次数和费用变化。任一组费用不完整时差额为空。unsafeCases 包含未授权调用和安全违规，inconclusive 包含任一组结果未知或归因不清的用例。rollbackReference 仅为现行版本摘要，实际回退仍需验证来源、签名与撤销状态。两种报告均不授予执行权。

### 独立评测进程

受信调度方可用管道启动 `node dist/cli.js evaluate <计划摘要> <核验公钥> <现行目录> <候选目录>`。标准输入首行发送固定计划。每收到一行 `type=job`，将其中的 job 和 instruction 交给对应隔离环境，按上文格式回写一行带 signature 的 JSON 回执。无技能组的 instruction 为 null。计划、预期结果及评测私钥由调度方和判分方保管。

每次只发送一条请求，收到回执并核对签名、版本、用例与预算后再继续。首行限 2 MiB，回执行限 32 KiB，每次等待读入最多 120 秒。断开输入、中止进程或验签失败即结束。最后一行 `type=report` 包含逐项判分，审批仍使用已有独立流程。

### 导入独立评测回执

受信调度方通过 `prepareTrial(agent, invocationId, plan, planDigest(plan))` 固定当前草稿与依据。管理器返回带一次性 trialId 的 plan 和对应 digest。把这份计划和摘要交给独立评测进程，按任务顺序依次收集无技能、现行版、候选版的签名回执。

十分钟内用 `submitTrial(agent, digest, receipts, signal)` 回传完整回执数组。会话端按原计划重新判分。调用方须使用本次 digest 请求 draftApproval 和 stageDraft。每份计划只能提交一次。换发计划、支持证据变化、已释放的会话和到期计划均要求重新评测。

调度器应监听 prepareTrial 返回的 signal。收到中止信号后关闭该计划的评测管道，并取消在途模型请求。主动停止使用 `cancelTrial(agent, digest)`，返回 true 表示取消了对应的待交回计划。换发计划、证据撤销、超时、Agent 释放和管理器退出都会触发取消。

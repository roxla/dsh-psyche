# Psyche 能力插件 SDK 0.1.3

技能声明可选填 `evidencePage: { url, sha256 }`。使用无凭据、查询参数和片段的公开 HTTP(S) 地址，摘要为网页导入所得正文的 UTF-8 SHA-256 小写十六进制。请在心灵设置中单独导入对应版本。心灵在试跑、批准、调用及结果返回时检查本地来源。来源不可读时可撤回授权。文档由心灵本地核对，技能只接收试跑样例或用户输入。

`examples/skill.mjs` 提供单独注册的去重技能。使用 `operations: { skill: ['run'] }` 并在 `skill` 声明用途、风险、依据、样例输入和预期结果。示例只处理用户在设置页输入的文本。加载后依次启用插件、授权一次样例试跑、核对结果、批准当前实例并手动执行。插件激活阶段只注册处理器。调用时响应 `signal`，撤回后重新试跑和审批。宿主对 Skill 协议的授权仅控制经心灵发起的调用，原生插件本身处于宿主的信任边界内。

解压开发者包，在 Node 24.9 或更高版本的空目录使用随包的两个归档。npm 离线安装后运行公开契约检查。

```sh
npm install --offline --ignore-scripts --no-audit --no-fund ./dsh-psyche-contract-0.0.3.tgz ./dsh-psyche-sdk-0.1.3.tgz
node node_modules/dsh-psyche-sdk/check.mjs
```

## 第一个插件

使用 examples/channel.mjs 作为独立 Cordis 插件入口。在插件的 package.json 中设置 type 为 module、main 为 ./channel.mjs，并在所在目录安装以上两个包。由 DSH 加载插件，按宿主提示重载或重启。心灵完成人格初始化后，插件通过 psycheEcosystem.register 登记。Owner 在设置的扩展管理中选择本地公告栏，授权并启用，打开设置，勾选显示公告并保存。Channel 的 status 能力随开关变化。读取通道状态后，可以预览启用时产生的本地公告。

通过 `channelPreview: true` 声明 `channel.preview` 的 `owner-read` 范围。提供方返回自身通道的状态和最近消息，数据仅用于所有者本次预览。通道切换账号、重新连接或权限变化时须更新 generation。

- `status` 返回 online 布尔值和 account、generation 字符串。
- `recent` 可选。先核对输入 account、generation、limit，再返回相同的 account、generation 和 messages 数组。上限 5 条，每条含 account、generation、唯一 id、sender、毫秒时间戳 at 和最多 500 字符的 text。标识符使用 1 至 96 个英文字母、数字或 `_.:@-`。
- 读取时检查调用的 AbortSignal。宿主复核账号与代次，并在撤权、断开和预览关闭时丢弃迟到结果。

在 examples/video.mjs 中调用 videoParticipant(readDuration) 即可提供 Media.duration。回调参数为已授权的本地媒体 ID、取消信号和实例 ID，返回整数毫秒。插件自行核对媒体授权。check.mjs 演示如何取消任务、丢弃迟到结果。激活时通过 context.addCleanup 注册资源释放函数，宿主按逆序调用。注销时等待 registration.dispose()，超时或清理失败的实例在工作台可见。

## 版本与协商

用 `intakeReview: true` 和 `operations: { intake: ['preview-source'] }` 声明待复核的个人来源。操作接收 null，返回 `{ source, version, text }`。source 和 version 分别使用最多 96 和 64 个标识符字符，正文最多 4000 个 UTF-16 代码单元。首次读取供所有者预览，确认后重新读取，同一来源版本的正文须保持一致。保存的个人私有来源可通过来源 CLI 按来源 ID 撤回。示例见 check.mjs。

协议坐标与 TypeScript 类型见契约包 dist/ecosystem.d.ts，贡献类型见 SDK 的 dist/index.d.ts。开发者 ZIP 中的 dsh-plugin-0.15.schema.json 和许可证来自锁定的 @dsh-std/manifest 0.1.1-rc.3。examples/channel.mjs 的 participant().manifest 可直接导出为 JSON。

| 领域 | 当前接入方式 |
| --- | --- |
| Intake | 外部插件用 preview-source 提供待复核文本，Core 负责来源写入 |
| Memory | Owner 按实例、条目和版本授权。用 `search-shared` 传入 `{ query: "关键词" }` 获取命中的 `artifactId`、`revision`、`state`，再用 `read-shared` 读取该版本 |
| Persona | 独立对话和朗读由宿主按实例单独授权 |
| State | snapshot 和本机 IPC 订阅 |
| Activity | availability 提供状态，执行及取消使用 Owner 入口 |
| Media | 视频时长示例，可扩展独立操作 |
| Channel | 所有者可读状态及最近消息，真实平台发送由业务层审批 |
| SettingsContribution | read 返回字段值，write 接收 key 和 value |

协议采用 v1alpha1，按 apiVersion 和 kind 配对。依赖可写为 `requires: [{ domain: "media", operations: ["video-coverage"] }]`。宿主会检查同一提供方能否提供列出的所有操作，并把本次发现和调用限制在清单内。设置 `optional: true` 后允许跳过。省略 `operations` 时沿用按协议匹配。多提供方需 Owner 明确选择。必需依赖失效会终止实例。再次启用需重新取得实例标识和权限。升级时核对宿主支持的协议坐标、字段类型及操作名，保留旧接入端直至新版本读回通过。

defineParticipant 默认申请 capability.public，声明 settings.write 操作时同时申请本地配置权限。只读操作返回可序列化的数据。用户保存偏好时，持久字段先调用 saveSetting 再应用。插件以 read 回报实际值，字段状态可通过 $application 按键声明 applied、pending、restart 或 failed。secret-ref 和 file-ref 的 $references 按键列出 value、label，可选文件 sha256。value 使用 ref- 加 32 位小写十六进制，空字符串清除选择。引用只在提供方授权范围内解析。

## 错误和调试

SDK_MISSING_HANDLER 表示声明缺少实现，SDK_UNDECLARED_OPERATION 表示操作或协议坐标不匹配。AbortError 表示取消。宿主返回 ECOSYSTEM_REVISION_CONFLICT 时重新读取设置，ECOSYSTEM_ACTIVATION_EXPIRED 时重新发现实例。实际结果未知时应先核实执行记录。

下载包的 ecosystem-status.mjs 提供独立 IPC 示例。运行 node ecosystem-status.mjs keygen status.pem 生成独立身份，将输出的组件名和公钥交给工作台完成配对，保存返回的配对对象为 pairing.json。运行 node ecosystem-status.mjs connect status.pem pairing.json，授权后观察 State 订阅及撤权。密钥和配对文件由插件本机管理。

### 本机词表技能示例

将交付包中的 `managed-glossary.mjs` 放入受信插件目录，离线安装 SDK、契约及同一提交组件包中的 `roxla.dsh-skill-manager`。在示例旁建立 `glossary/SKILL.md` 与 `glossary/names.json`，后者填写 `{"from":"Ling Ban","to":"Psyche"}`。用 DSH 加载示例模块，打开心灵设置，授权该组件、试跑样例、批准当前实例后才可提交文本。独立管理器的部署许可不能代替这一步。

示例直接读取通过摘要校验的词表字节，只作字面替换。更改目录内任一资源后须重新登记和审批。只加载已审查的本机适配器，目录摘要无法证明适配器或其外部依赖可信。示例不开放远程执行。

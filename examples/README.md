# 本机状态监视器

`ecosystem-status.mjs` 只依赖 Node.js。它订阅 Core 的初始化及写入冻结状态，设置项「在终端显示状态更新」控制终端输出，也能读取 Owner 指定共享的记忆版本。

## 宿主能力诊断

在心灵的「设置 → 高级与维护 → 宿主能力自检」读取 13 项结果和当前加载入口摘要。只有实际完成读取的页面能报告该次页面连接。CLI 对此项保留「待验证」。

受信启动程序可运行 `node tools/psyche-host-doctor.mjs http://127.0.0.1:端口 --session-stdin`。环境变量 `PSYCHE_HOST_DOCTOR_OWNER_KEY` 只指定已配置的 .psyche-owner 或 Ed25519 PEM 文件路径。启动程序通过私有标准输入管道发送一个 JSON 对象并关闭输入。

| 字段 | 内容 |
| --- | --- |
| origin | 与参数完全一致的回环来源，含协议和端口，不含尾斜线 |
| cookie | 受信启动程序自己获授的当前 DSH 会话 Cookie 请求头值 |
| passphrase | 仅解锁加密文件时需要 |

不要将口令或会话写进命令行、历史、日志或诊断报告。命令不会自动提取宿主凭据或跟随重定向。没有受信管道时直接使用已登录的设置页。兼容旧宿主的 PEM 调用可省略管道参数，宿主仍会独立验证访问权限。

## 配置 Owner 签名

1. 在 DSH 的「插件 → 心灵 Psyche」或心灵侧栏选择「创建加密凭据」。设置至少 16 字符的独立口令，分别下载 `psyche-owner.psyche-owner` 和 `psyche-owner.yml`。分开保管加密文件与口令，另外记录页面公钥 SHA-256。YAML 只含公钥。
2. 在可信终端用 `dsh --profile <名称> --patch <公钥配置完整路径>` 启动该实例，每次启动都带此覆盖文件。已有固定宿主配置时可更新其中的 `ownerPublicKey`。旧环境变量 `PSYCHE_ECOSYSTEM_OWNER_PUBLIC_KEY` 仍可读取。两处不一致或格式无效会拒绝管理请求，修正后重载。
3. 回到面板选择加密文件，核对文件声明的指纹，输入口令并提交。客户端校验密钥对和宿主指纹，宿主独立验证请求签名。首次授权后从侧栏初始化人格。旧的 PKCS#8 PEM 文件可留空口令使用。使用 `node tools/psyche-ecosystem-owner-key.mjs owner.pem` 生成旧格式时，私钥文件必须保存在受信账户目录内。
4. 换机时复制加密凭据和相同的公钥配置，单独取回口令。数据备份不提供 Owner 信任锚。轮换或丢失口令时从可信宿主重新生成一对凭据，替换覆盖文件与旧环境设置，重启宿主后核对新指纹、旧凭据拒绝和新凭据可用。重新授权前检查关联旧 Owner 的授权和任务。不要用匿名 HTTP 注册或替换公钥。

## 配对与调用

1. 在独立终端运行 `node examples/ecosystem-status.mjs keygen participant.pem`，生成参与者的专用密钥。复制其 `component` 和 `publicKey`。
2. 打开能力插件的「配对本机进程」，填写这两项并生成一次性配对凭据。将其 JSON 保存为 `pairing.json`。
3. 在参与者终端运行 `node examples/ecosystem-status.mjs connect participant.pem pairing.json`。能力插件列表出现 `Psyche Status Monitor` 后，核对组件名和指纹，再点「授权并启用」。
4. 终端会收到能力列表及状态。输入 `snapshot` 主动读取。打开工作台中的动态设置可切换终端状态更新的显示。保存后，同一密钥重新配对并重新授权时恢复该偏好。换密钥时使用默认值。使用「共享指定记忆版本」选择合法的 `art_…` 和当前版本，终端输入 `search 关键词` 检索已共享内容，再输入 `memory art_…` 读取授权内容。
5. 从能力插件页撤权后，终端收到停止事件，旧激活随即失效。终端输入 `quit` 或按 Ctrl+C 注销。Owner 也可以从设置页使用「断开并注销」。重新连接需要重新配对和授权。

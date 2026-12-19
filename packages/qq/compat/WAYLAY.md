# Waylay QQ 接入兼容补丁

Psyche 的 Waylay 候选使用 `Micuks/waylay-qq-bridge` 0.5.1，固定提交 `32518ae15c62e5eec6baf93f6567899c792e3ef5`。扩展版本为 2，由 `get_version_info` 的 `psyche_source_id_version` 返回。上游许可证为 Apache-2.0，本目录附原文。[上游源码](https://github.com/Micuks/waylay-qq-bridge/tree/32518ae15c62e5eec6baf93f6567899c792e3ef5) · [许可证](WAYLAY-LICENSE.txt)

| 文件 | SHA-256 |
| --- | --- |
| [waylay-0.5.1-source-id.patch](waylay-0.5.1-source-id.patch) | `c0dab779bcbc78f36b38b380fd0a70c5eefd3cd8bed3ea9807a9a279d12429b7` |
| [WAYLAY-LICENSE.txt](WAYLAY-LICENSE.txt) | `3ad162a44695ea3eb7b777d3667910a4b2aa053e2bf61bd17d991c16e4f1b1fc` |

## 应用补丁与检查

在 Psyche 仓库的同级目录运行以下命令。已有旧补丁的工作目录继续保存，可新增独立检出供此次构建。

```bash
git clone --no-checkout https://github.com/Micuks/waylay-qq-bridge.git waylay-psyche
cd waylay-psyche
git -c core.autocrlf=false checkout --detach 32518ae15c62e5eec6baf93f6567899c792e3ef5
git apply --check ../dsh-psyche/packages/qq/compat/waylay-0.5.1-source-id.patch
git apply ../dsh-psyche/packages/qq/compat/waylay-0.5.1-source-id.patch
npm ci --ignore-scripts --omit=dev
node --check src/onebot/actions.js
node --check src/onebot/events.js
node --check src/onebot/message.js
```

## 构建与启动

上游 Dockerfile 使用 Node 24 和 Debian trixie，支持 Linux `amd64` 和 `arm64`，依赖 Linux QQ `3.2.36-55123`、Xvfb、D-Bus 和 FFmpeg。实际构建需要可访问 QQ 安装包及依赖源。记录平台、基础镜像摘要及下载的 QQ 包 SHA-256 供 DSH 重现。 [上游 Dockerfile](https://github.com/Micuks/waylay-qq-bridge/blob/32518ae15c62e5eec6baf93f6567899c792e3ef5/Dockerfile)

在已应用补丁的目录构建镜像。启动前在本地环境设置 `ONEBOT_TOKEN`，用独立数据卷保存测试账号登录状态。登录页面和 OneBot 端口映射到宿主回环地址。

```bash
docker build --tag psyche-waylay:0.5.1-lb2 .
docker run --name psyche-waylay --detach \
  --publish 127.0.0.1:13000:13000 --publish 127.0.0.1:3001:3001 \
  --env BRIDGE_HOST=0.0.0.0 --env BRIDGE_PORT=13000 \
  --env ONEBOT_WS_HOST=0.0.0.0 --env ONEBOT_WS_PORT=3001 --env ONEBOT_TOKEN \
  --mount type=volume,source=psyche-waylay-qq,target=/home/node/.config/QQ \
  psyche-waylay:0.5.1-lb2
```

在 `http://127.0.0.1:13000` 登录实际测试账号。在 Psyche 的 QQ 运行管理选择 Waylay，填写 `ws://127.0.0.1:3001`、相同令牌和实际登录账号，保存再应用。远程接入可使用经过 TLS 保护的 `wss`。独立替代验收时将 SnowLuma 和 NapCat 一并停止。 [上游运行说明](https://github.com/Micuks/waylay-qq-bridge/blob/32518ae15c62e5eec6baf93f6567899c792e3ef5/README.md)

## 能力、升级与回退

| 验收等级 | 当前证据 |
| --- | --- |
| L0 接口兼容 | 固定源码补丁、一个回环 OneBot 会话与异常账号保护已有开发证据。 |
| L1 基础文本替代 | 独立 QQ 登录及真实私聊文本往返交 DSH。 |
| L2 日常替代 | 原始消息与入站引用 ID 已接线。真实群聊、稳定性、出站引用和主动消息仍有未验或受限项。 |
| L3 完整替代 | 图片、表情、语音与其他必要 QQ 能力继续列入正式需求。 |

| 能力 | 当前实现 |
| --- | --- |
| 账号与连接 | 标准 OneBot 请求核验登录账号、补丁版本与在线状态。只有匹配账号的事件进入业务。 |
| 私聊和群消息身份 | 读取 QQ 原始记录的十进制字符串 `msg.msgId`。缺原始 ID 的事件放弃采集。归属由 Provider 路由、实际账号和对象共同限定。 |
| 入站历史引用 | 读取 `replyElement.sourceMsgIdInRecords`。引用按同一来源命名空间匹配本地已有记录，并通过原有群会话与账号门禁。 |
| 出站文本及主动发送 | 复用 OneBot 动作、echo 回执、联系人策略和队列。真实登录、收发和断线恢复待 DSH。 |
| 出站引用、图片和语音 | 发送回执的进程内短编号缺少持久归属，故无法注册可复用的 Waylay 出站引用。Psyche 暂无图片或语音发送能力。入站媒体按现有文本占位处理。 |

普通 OneBot `message_id` 和 Waylay 的 `real_id` 可能是进程内短编号。补丁只使用 QQ 原始历史记录 ID，原始 ID 缺失时放弃持久归属。跨 Provider 保留各自的历史和队列身份。 [事件转换](https://github.com/Micuks/waylay-qq-bridge/blob/32518ae15c62e5eec6baf93f6567899c792e3ef5/src/onebot/events.js) · [引用转换](https://github.com/Micuks/waylay-qq-bridge/blob/32518ae15c62e5eec6baf93f6567899c792e3ef5/src/onebot/message.js) · [回执与查询](https://github.com/Micuks/waylay-qq-bridge/blob/32518ae15c62e5eec6baf93f6567899c792e3ef5/src/onebot/actions.js)

固定源码的出站引用解析依赖当前进程的短编号索引，发送回执仍缺少可核验的稳定引用绑定。媒体声明也需要用实际发送和收件结果复验。Psyche 继续将这些能力分别读回，稳定标识补丁与许可证随独立 QQ 构建包交付。 [固定源码的出站引用与媒体声明](https://github.com/Micuks/waylay-qq-bridge/blob/32518ae15c62e5eec6baf93f6567899c792e3ef5/src/onebot/actions.js)

升级时固定新提交，复核原始记录 ID、引用 ID 和原始事件账号，再验证重投、重连、重启查询及相同文本重复发送。确认协议兼容后同步更新允许的版本、补丁和哈希。故障回退可在管理台安全停止，再重新核验原先可用的接入端，或恢复已经验收的 Waylay 镜像。扩展版本 1 与无补丁版本会被当前 Psyche 拒绝启用。

当前证据覆盖在固定提交应用补丁、锁定 npm 依赖及三处 JavaScript 语法检查。Linux 镜像构建、QQ 安装包校验、真实收发及资源占用由 DSH 独立验证。

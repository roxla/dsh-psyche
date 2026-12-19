# 心灵本机语音

这个可选包在 Windows 上调用已安装的系统音色和语音识别器。普通 TTS 输出 PCM WAV，识别返回文本、分段时间和系统置信度。单次请求完成或取消后关闭本机进程。

```powershell
psyche-voice list
psyche-voice synthesize .\text.txt .\speech.wav 'Microsoft Huihui Desktop'
psyche-voice recognizers
psyche-voice transcribe .\speech.wav 'MS-2052-80-DESK'
```

使用上一步实际列出的名称。文字文件使用 UTF-8，最多 320 字符。省略音色名称时使用 Windows 默认音色。输出路径需要是新文件。

识别使用 `recognizers` 实际列出的名称，支持 30 秒以内的单声道 8 位或 16 位 PCM WAV。Node 接口 `createWindowsVoiceProvider()` 提供 `list`、`synthesize`、`listRecognizers`、`transcribe` 和 `close`。合成和识别都接受 `AbortSignal`。

在 DSH rc.5 中可将 0.1.4 作为单独的插件包安装。到「心灵 → 设置 → 能力插件」授权启用「心灵本机语音」。验证 Owner 后，可从「本机语音试听」生成音频，也可在「本机语音识别」选择最多 1 MB 的 WAV 文件并查看识别文本。浏览器上传逐段复核当前 Owner 授权。完成、取消或撤权时清理本次暂存。开发自检可运行 `node test/voice-preview-development.mjs` 和 `node test/voice-asr-development.mjs`。

## 可选 CPU 复刻试听

将 Python 3.11 的独立环境配置为 `numpy==2.2.6`、`onnxruntime==1.23.2`、`sentencepiece==0.2.1` 和 `scipy==1.16.3`。以绝对路径设置应用启动环境中的以下变量，然后重新打开 DSH。

| 变量 | 本地内容 |
|---|---|
| `PSYCHE_MOSS_PYTHON` | 独立环境的 Python 可执行文件 |
| `PSYCHE_MOSS_ENGINE` | OpenMOSS 固定提交 `dc75ef90620157bc73cd2950614c79b4eba3ee01` 的 `ort_cpu_runtime.py` |
| `PSYCHE_MOSS_MODELS` | 包含下列两个同名模型目录的父目录 |

运行 `psyche-voice clone-status` 或在设置页点「检查 MOSS CPU 引擎」。若 `issues` 列出变量名，检查该进程中相应的绝对路径和文件。模型目录需同时包含两套资源。修正后重新加载语音插件。若返回 `runtime-unavailable`，核对下方依赖版本和文件摘要。诊断仅包含配置项名称及状态。

使用 Python 3.11，固定 sentencepiece 0.2.1、numpy 2.2.6、onnxruntime 1.23.2 和 scipy 1.16.3。启动时核对运行时和 16 个模型文件的 SHA-256。代码的 LICENSE、两套权重各自的模型卡均标注 Apache-2.0。参考声音的使用范围由授权人确认。

源码使用固定提交，两套模型的推理文件合计约 762 MB。安装独立语音包时无需下载模型，配置后的试听仅使用本地文件和两个 CPU 推理线程。 [OpenMOSS 固定提交](https://github.com/OpenMOSS/MOSS-TTS-Nano/tree/dc75ef90620157bc73cd2950614c79b4eba3ee01) · [MOSS-TTS-Nano-100M-ONNX](https://huggingface.co/OpenMOSS-Team/MOSS-TTS-Nano-100M-ONNX/tree/1a901c370ea95b087bb36ed0b6e227c51c9801ef) · [MOSS-Audio-Tokenizer-Nano-ONNX](https://huggingface.co/OpenMOSS-Team/MOSS-Audio-Tokenizer-Nano-ONNX/tree/ceff0d0749bfb3fa2d61149794ec6feef0d1e1ae)

需要连续朗读时，可在「本机声音复刻试听」点击「预热本机模型」。Owner 授权后在本机校验模型并加载 CPU 推理会话。预热只加载模型，生成次数按实际合成统计。空闲 30 秒自动释放。「刷新进程状态」直接读取驻留情况和最近一次合成耗时。「释放空闲模型」会等待进程退出，正在合成时提示稍后重试。

在设置打开「本机声音复刻试听」并检查引擎。选择有权用于本次操作的 1 至 12 秒 16 位 PCM WAV，文件最多 1 MB。输入短句并确认样本授权后生成试听。一次处理一个样本，75 秒超时。参考音频通过内存传入本机子进程。生成时按帧解码，接收方确认后继续输出。连续请求复用 ONNX 会话，空闲 30 秒后释放，取消时终止本次工作进程。试听面板在整段生成后播放。

```powershell
psyche-voice clone-status
psyche-voice clone .\text.txt .\reference.wav .\preview.wav --authorized-reference
```

## 声音档案

打开「设置 → 能力插件 → 声音档案」，读取档案后用 Windows 文件选择器指定本机 WAV。确认持续使用授权后保存。档案记录当前人格、Owner、原始文件引用及哈希，原文件由用户管理。每次试听重新校验内容。换文件、停用、撤权和删除后，旧档案版本无法继续试听。停用可恢复，撤权移除原文件引用。语音插件离线时仍可管理已保存档案。

模型安装后，可用 `voice-asr-development.mjs` 测试临时参考和档案试听的实际 ONNX 输出。桌宠按键录音与 QQ 语音接口见 V5 台账。 [V5 台账](../../docs/development/V5-MASTER-TASKS.md)

import { spawn } from 'node:child_process'
import { resolvePowerShellPath } from './qq-dir-picker.js'

const selections = {
  voice: { title: '选择声音档案的本机参考音频', filter: 'WAV 音频 (*.wav)|*.wav' },
  video: { title: '选择本机视频', filter: '视频 (*.mp4;*.mov;*.mkv;*.webm)|*.mp4;*.mov;*.mkv;*.webm' },
}

function pickerScript(kind: keyof typeof selections, multiple: boolean) {
  const { title, filter } = selections[kind]
  return String.raw`
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
Add-Type -AssemblyName System.Windows.Forms
$dialog = New-Object System.Windows.Forms.OpenFileDialog
$dialog.Title = '${title}'
$dialog.Filter = '${filter}'
$dialog.CheckFileExists = $true
$dialog.Multiselect = ${multiple ? '$true' : '$false'}
$dialog.RestoreDirectory = $true
$owner = New-Object System.Windows.Forms.Form
$owner.TopMost = $true
$owner.ShowInTaskbar = $false
$owner.WindowState = [System.Windows.Forms.FormWindowState]::Minimized
try {
  $owner.Show()
  if ($dialog.ShowDialog($owner) -ne [System.Windows.Forms.DialogResult]::OK) { return }
  if ($dialog.FileNames.Count -gt 8) { exit 4 }
  foreach ($file in $dialog.FileNames) {
    $path = [IO.Path]::GetFullPath($file)
    $drive = New-Object System.IO.DriveInfo ([IO.Path]::GetPathRoot($path))
    if ($drive.DriveType -notin @('Fixed', 'Removable')) { exit 4 }
    [Console]::WriteLine($path)
  }
} finally {
  $dialog.Dispose()
  $owner.Dispose()
}
`
}

export function pickVoiceReference(signal: AbortSignal): Promise<string | null> {
  return pickLocalMedia('voice', signal)
}

export function pickLocalMedia(kind: keyof typeof selections, signal: AbortSignal): Promise<string | null> {
  return selectMedia(kind, signal, false).then(paths => paths[0] ?? null)
}

export function pickVideoCandidates(signal: AbortSignal) {
  return selectMedia('video', signal, true)
}

function selectMedia(kind: keyof typeof selections, signal: AbortSignal, multiple: boolean): Promise<string[]> {
  const unavailable = () => new Error(kind === 'voice' ? 'ECOSYSTEM_VOICE_PICKER_UNAVAILABLE' : 'ECOSYSTEM_VIDEO_PICKER_UNAVAILABLE')
  if (process.platform !== 'win32') return Promise.reject(unavailable())
  if (signal.aborted) return Promise.resolve([])
  return new Promise((resolve, reject) => {
    const child = spawn(resolvePowerShellPath(),
      ['-NoProfile', '-NonInteractive', '-STA', '-EncodedCommand', Buffer.from(pickerScript(kind, multiple), 'utf16le').toString('base64')],
      { stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true })
    const cancel = () => { child.kill() }
    signal.addEventListener('abort', cancel, { once: true })
    let size = 0
    let failed = false
    const chunks: Buffer[] = []
    child.stdout.on('data', (chunk: Buffer) => {
      size += chunk.length
      if (size > 16_384) { failed = true; cancel() }
      else chunks.push(chunk)
    })
    child.once('error', () => { failed = true })
    child.once('close', (code) => {
      signal.removeEventListener('abort', cancel)
      if (signal.aborted) resolve([])
      else if (failed || code !== 0) reject(unavailable())
      else resolve(Buffer.concat(chunks).toString('utf8').split(/\r?\n/u).filter(Boolean))
    })
  })
}

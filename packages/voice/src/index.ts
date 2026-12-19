import { spawn } from 'node:child_process'
import { win32 } from 'node:path'
import { inspectPcmWave, prepareSpeechWave, MAX_WAVE_BYTES, type WaveFormat } from './wave.js'

export { inspectPcmWave, type WaveFormat } from './wave.js'

export interface VoiceInfo { name: string; culture: string }
export interface VoiceOutput { voice: VoiceInfo; wave: Buffer; format: WaveFormat }
export interface SpeechSegment { text: string; confidence: number; startMs: number; durationMs: number }
export interface SpeechRecognition { recognizer: VoiceInfo; text: string; segments: SpeechSegment[]; format: WaveFormat }
export const MAX_SPEECH_CHARACTERS = 320
export const MAX_TRANSCRIPTION_MS = 30_000

const SCRIPT = String.raw`
$ErrorActionPreference = 'Stop'
[Console]::InputEncoding = [Text.UTF8Encoding]::new($false)
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
$request = [Console]::In.ReadToEnd() | ConvertFrom-Json
Add-Type -AssemblyName System.Speech
if ($request.op -eq 'recognizers' -or $request.op -eq 'transcribe') {
  $installed = @([System.Speech.Recognition.SpeechRecognitionEngine]::InstalledRecognizers())
  if ($request.op -eq 'recognizers') {
    $rows = @($installed | ForEach-Object { @{ name = $_.Id; culture = $_.Culture.Name } })
    ConvertTo-Json -InputObject $rows -Compress
    return
  }
  $selected = $installed | Where-Object { $_.Id -ceq $request.recognizer } | Select-Object -First 1
  if (-not $selected) { exit 3 }
  $audio = [IO.MemoryStream]::new([Convert]::FromBase64String($request.wave), $false)
  $recognizer = [System.Speech.Recognition.SpeechRecognitionEngine]::new($selected)
  try {
    $recognizer.LoadGrammar([System.Speech.Recognition.DictationGrammar]::new())
    $recognizer.SetInputToWaveStream($audio)
    $segments = [Collections.Generic.List[object]]::new()
    [void](Register-ObjectEvent -InputObject $recognizer -EventName SpeechRecognized -SourceIdentifier 'psyche-speech')
    [void](Register-ObjectEvent -InputObject $recognizer -EventName RecognizeCompleted -SourceIdentifier 'psyche-completed')
    $recognizer.RecognizeAsync([System.Speech.Recognition.RecognizeMode]::Multiple)
    $clock = [Diagnostics.Stopwatch]::StartNew()
    while ($true) {
      $remaining = [Math]::Ceiling(16 - $clock.Elapsed.TotalSeconds)
      if ($remaining -le 0) { $recognizer.RecognizeAsyncCancel(); exit 5 }
      $notice = Wait-Event -Timeout ([int]$remaining)
      if (-not $notice) { $recognizer.RecognizeAsyncCancel(); exit 5 }
      Remove-Event -EventIdentifier $notice.EventIdentifier
      if ($notice.SourceIdentifier -eq 'psyche-completed') {
        if ($notice.SourceEventArgs.Error) { throw $notice.SourceEventArgs.Error }
        break
      }
      if ($notice.SourceIdentifier -eq 'psyche-speech' -and $segments.Count -lt 16) {
        $result = $notice.SourceEventArgs.Result
        if ($result -and $result.Audio) {
          $segments.Add(@{ text = $result.Text; confidence = $result.Confidence;
              startMs = [Math]::Round($result.Audio.AudioPosition.TotalMilliseconds);
              durationMs = [Math]::Round($result.Audio.Duration.TotalMilliseconds) })
        }
      }
    }
    @{ name = $selected.Id; culture = $selected.Culture.Name; segments = @($segments.ToArray()) } |
      ConvertTo-Json -Compress -Depth 4
  } finally {
    Unregister-Event -SourceIdentifier 'psyche-speech' -ErrorAction SilentlyContinue
    Unregister-Event -SourceIdentifier 'psyche-completed' -ErrorAction SilentlyContinue
    $recognizer.Dispose(); $audio.Dispose()
  }
  return
}
$speech = [System.Speech.Synthesis.SpeechSynthesizer]::new()
try {
  $voices = @($speech.GetInstalledVoices() | Where-Object Enabled)
  if ($request.op -eq 'list') {
    $rows = @($voices | ForEach-Object { @{ name = $_.VoiceInfo.Name; culture = $_.VoiceInfo.Culture.Name } })
    ConvertTo-Json -InputObject $rows -Compress
  } elseif ($request.op -eq 'synthesize') {
    if ($request.voice) {
      if (-not ($voices | Where-Object { $_.VoiceInfo.Name -ceq $request.voice })) { exit 3 }
      $speech.SelectVoice($request.voice)
    }
    $speech.Rate = [int]$request.rate
    $speech.Volume = [int]$request.volume
    $wave = [IO.MemoryStream]::new()
    try {
      $speech.SetOutputToWaveStream($wave)
      $speech.Speak([string]$request.text)
      $speech.SetOutputToNull()
      if ($wave.Length -gt 2000000) { exit 4 }
      @{ name = $speech.Voice.Name; culture = $speech.Voice.Culture.Name; wave = [Convert]::ToBase64String($wave.ToArray()) } |
        ConvertTo-Json -Compress
    } finally { $wave.Dispose() }
  } else { exit 2 }
} finally { $speech.Dispose() }
`
const ENCODED_SCRIPT = Buffer.from(SCRIPT, 'utf16le').toString('base64')
const MAX_RESPONSE_BYTES = Math.ceil(MAX_WAVE_BYTES / 3) * 4 + 4096

function waveRequest(executable: string, input: object, signal: AbortSignal): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const child = spawn(executable, ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', ENCODED_SCRIPT],
      { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'], signal })
    const chunks: Buffer[] = []
    let length = 0
    let outputExceeded = false
    let failedToSpawn = false
    child.stdout.on('data', (chunk: Buffer) => {
      if (outputExceeded) return
      length += chunk.byteLength
      if (length > MAX_RESPONSE_BYTES) {
        outputExceeded = true
        child.kill()
      } else chunks.push(chunk)
    })
    child.stderr.resume()
    child.stdin.on('error', () => {})
    child.once('error', () => { failedToSpawn = true })
    child.once('close', (code) => {
      if (signal.aborted) { reject(new Error('VOICE_CANCELLED')); return }
      if (outputExceeded || code === 4) { reject(new Error('VOICE_WAVE_TOO_LARGE')); return }
      if (code === 3) { reject(new Error('VOICE_NOT_INSTALLED')); return }
      if (code === 5) { reject(new Error('VOICE_TIMEOUT')); return }
      if (failedToSpawn || code !== 0) { reject(new Error('VOICE_ENGINE_UNAVAILABLE')); return }
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8').trim())) }
      catch { reject(new Error('VOICE_ENGINE_OUTPUT_INVALID')) }
    })
    child.stdin.end(JSON.stringify(input), 'utf8')
  })
}

function readVoice(input: unknown): VoiceInfo {
  if (!input || typeof input !== 'object') throw new Error('VOICE_ENGINE_OUTPUT_INVALID')
  const { name, culture } = input as Record<string, unknown>
  if (typeof name !== 'string' || !name || name.length > 200 || typeof culture !== 'string' || culture.length > 30) {
    throw new Error('VOICE_ENGINE_OUTPUT_INVALID')
  }
  return { name, culture }
}

/** Uses installed Windows voices. A child exists only while one request is executing. */
export function createWindowsVoiceProvider() {
  const stop = new AbortController()
  let running: Promise<unknown> | null = null
  async function run(input: object, signal?: AbortSignal) {
    if (stop.signal.aborted || signal?.aborted) throw new Error('VOICE_CANCELLED')
    if (running) throw new Error('VOICE_BUSY')
    const root = process.env.SystemRoot
    if (process.platform !== 'win32' || !root || !win32.isAbsolute(root)) throw new Error('VOICE_ENGINE_UNAVAILABLE')
    const executable = win32.join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
    const timeout = AbortSignal.timeout(20_000)
    const combined = AbortSignal.any([stop.signal, timeout, ...(signal ? [signal] : [])])
    const request = waveRequest(executable, input, combined)
    running = request
    try { return await request }
    catch (error) {
      if (timeout.aborted && !stop.signal.aborted && !signal?.aborted) throw new Error('VOICE_TIMEOUT')
      throw error
    } finally { running = null }
  }

  return {
    async list(signal?: AbortSignal): Promise<VoiceInfo[]> {
      const voices = await run({ op: 'list' }, signal)
      if (!Array.isArray(voices) || voices.length > 200) throw new Error('VOICE_ENGINE_OUTPUT_INVALID')
      return voices.map(readVoice)
    },
    async listRecognizers(signal?: AbortSignal): Promise<VoiceInfo[]> {
      const recognizers = await run({ op: 'recognizers' }, signal)
      if (!Array.isArray(recognizers) || recognizers.length > 64) throw new Error('VOICE_ENGINE_OUTPUT_INVALID')
      return recognizers.map(readVoice)
    },
    async transcribe(input: { wave: Uint8Array; recognizer: string }, signal?: AbortSignal): Promise<SpeechRecognition> {
      if (!(input.wave instanceof Uint8Array) || typeof input.recognizer !== 'string' || !input.recognizer.trim() ||
          input.recognizer.length > 200 || input.recognizer.includes('\0')) throw new Error('VOICE_INVALID_INPUT')
      const format = inspectPcmWave(input.wave)
      if (format.channels !== 1 || ![8, 16].includes(format.bitsPerSample) || format.durationMs > MAX_TRANSCRIPTION_MS) {
        throw new Error('VOICE_INVALID_PCM_WAVE')
      }
      const output = await run({ op: 'transcribe', recognizer: input.recognizer, wave: Buffer.from(input.wave).toString('base64') }, signal)
      const recognizer = readVoice(output)
      const raw = (output as { segments?: unknown }).segments
      if (recognizer.name !== input.recognizer || !Array.isArray(raw) || raw.length > 16) throw new Error('VOICE_ENGINE_OUTPUT_INVALID')
      const segments = raw.map((value): SpeechSegment => {
        if (!value || typeof value !== 'object') throw new Error('VOICE_ENGINE_OUTPUT_INVALID')
        const { text, confidence, startMs, durationMs } = value as Record<string, unknown>
        if (typeof text !== 'string' || !text.trim() || text.length > 400 || typeof confidence !== 'number' ||
            !Number.isFinite(confidence) || confidence < 0 || confidence > 1 || typeof startMs !== 'number' ||
            !Number.isSafeInteger(startMs) || startMs < 0 || startMs > format.durationMs || typeof durationMs !== 'number' ||
            !Number.isSafeInteger(durationMs) || durationMs < 1 || startMs + durationMs > format.durationMs + 100) {
          throw new Error('VOICE_ENGINE_OUTPUT_INVALID')
        }
        return { text: text.trim(), confidence, startMs, durationMs: Math.min(durationMs, format.durationMs - startMs) }
      })
      return { recognizer, text: segments.map(segment => segment.text).join(' '), segments, format }
    },
    async synthesize(input: { text: string; voice?: string; rate?: number; volume?: number }, signal?: AbortSignal): Promise<VoiceOutput> {
      const { voice, rate = 0, volume = 100 } = input
      if (!Number.isInteger(rate) || rate < -1 || rate > 1 ||
          !Number.isInteger(volume) || volume < 80 || volume > 100) throw new Error('VOICE_INVALID_INPUT')
      const text = typeof input.text === 'string' ? input.text.trim() : ''
      if (!text || [...text].length > MAX_SPEECH_CHARACTERS || text.includes('\0') ||
          (voice !== undefined && (typeof voice !== 'string' || !voice.trim() || voice.length > 200))) throw new Error('VOICE_INVALID_INPUT')
      const output = await run({ op: 'synthesize', text, voice, rate, volume }, signal)
      const selected = readVoice(output)
      const encoded = (output as { wave?: unknown }).wave
      if (typeof encoded !== 'string' || !/^[A-Za-z0-9+/]+={0,2}$/u.test(encoded) || encoded.length % 4 !== 0) {
        throw new Error('VOICE_ENGINE_OUTPUT_INVALID')
      }
      const wave = Buffer.from(encoded, 'base64')
      return { voice: selected, wave, format: prepareSpeechWave(wave).format }
    },
    async close(): Promise<void> {
      stop.abort()
      await running?.catch(() => undefined)
    },
  }
}

import { spawn } from 'node:child_process'
import { win32 } from 'node:path'
import { createInterface } from 'node:readline'

const CAPTURE_MS = 12_000
const MAX_WAVE = 384_044

const RECORD_SCRIPT = String.raw`
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
Add-Type -TypeDefinition @'
using System;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;

public sealed class PetMicrophone : IDisposable {
  private const int BytesPerSecond = 32000;
  private const int BufferSize = BytesPerSecond * 12;

  [StructLayout(LayoutKind.Sequential, Pack = 2)]
  private struct Format {
    public ushort Tag, Channels;
    public uint SamplesPerSecond, AvgBytes;
    public ushort BlockAlign, SampleBits, ExtraSize;
  }

  [StructLayout(LayoutKind.Sequential)]
  private struct Header {
    public IntPtr Data;
    public uint Length, BytesRecorded;
    public UIntPtr User;
    public uint Flags, Loops;
    public IntPtr Next;
    public UIntPtr Reserved;
  }

  [DllImport("winmm.dll")] private static extern uint waveInOpen(out IntPtr device, UIntPtr deviceId,
    ref Format format, IntPtr callback, IntPtr instance, uint flags);
  [DllImport("winmm.dll")] private static extern uint waveInPrepareHeader(IntPtr device, IntPtr header, uint size);
  [DllImport("winmm.dll")] private static extern uint waveInAddBuffer(IntPtr device, IntPtr header, uint size);
  [DllImport("winmm.dll")] private static extern uint waveInUnprepareHeader(IntPtr device, IntPtr header, uint size);
  [DllImport("winmm.dll")] private static extern uint waveInStart(IntPtr device);
  [DllImport("winmm.dll")] private static extern uint waveInReset(IntPtr device);
  [DllImport("winmm.dll")] private static extern uint waveInClose(IntPtr device);

  private static readonly uint HeaderSize = (uint)Marshal.SizeOf(typeof(Header));
  private IntPtr device, header, samples;
  private bool prepared;

  private static void Require(uint result) {
    if (result != 0) throw new InvalidOperationException("Windows microphone unavailable");
  }

  public PetMicrophone() {
    try {
      var format = new Format { Tag = 1, Channels = 1, SamplesPerSecond = 16000,
        AvgBytes = BytesPerSecond, BlockAlign = 2, SampleBits = 16 };
      Require(waveInOpen(out device, new UIntPtr(UInt32.MaxValue), ref format, IntPtr.Zero, IntPtr.Zero, 0));
      samples = Marshal.AllocHGlobal(BufferSize);
      header = Marshal.AllocHGlobal((int)HeaderSize);
      Marshal.StructureToPtr(new Header { Data = samples, Length = BufferSize }, header, false);
      Require(waveInPrepareHeader(device, header, HeaderSize));
      prepared = true;
      Require(waveInAddBuffer(device, header, HeaderSize));
      Require(waveInStart(device));
    } catch { Dispose(); throw; }
  }

  public byte[] Finish() {
    Require(waveInReset(device));
    var captured = (Header)Marshal.PtrToStructure(header, typeof(Header));
    int size = (int)captured.BytesRecorded;
    if (size < BytesPerSecond / 4 || size > BufferSize || size % 2 != 0) return null;
    var pcm = new byte[size];
    Marshal.Copy(samples, pcm, 0, size);
    return PackWave(pcm);
  }

  public static byte[] PackWave(byte[] pcm) {
    using (var stream = new MemoryStream(44 + pcm.Length))
    using (var writer = new BinaryWriter(stream)) {
      writer.Write(Encoding.ASCII.GetBytes("RIFF")); writer.Write(36 + pcm.Length);
      writer.Write(Encoding.ASCII.GetBytes("WAVEfmt ")); writer.Write(16);
      writer.Write((ushort)1); writer.Write((ushort)1); writer.Write(16000);
      writer.Write(BytesPerSecond); writer.Write((ushort)2); writer.Write((ushort)16);
      writer.Write(Encoding.ASCII.GetBytes("data")); writer.Write(pcm.Length); writer.Write(pcm);
      return stream.ToArray();
    }
  }

  public void Dispose() {
    if (device != IntPtr.Zero) {
      waveInReset(device);
      // The process owns the allocation until the driver returns the buffer.
      if (prepared && waveInUnprepareHeader(device, header, HeaderSize) != 0) return;
      waveInClose(device);
      device = IntPtr.Zero;
    }
    if (header != IntPtr.Zero) Marshal.FreeHGlobal(header);
    if (samples != IntPtr.Zero) Marshal.FreeHGlobal(samples);
    header = samples = IntPtr.Zero;
  }
}
'@
try {
  if ($probe) {
    [Console]::WriteLine('ready')
    if ([Console]::ReadLine() -eq 'finish') {
      [Console]::WriteLine('wave:' + [Convert]::ToBase64String([PetMicrophone]::PackWave([byte[]]::new(8000))))
    }
  } else {
    $mic = [PetMicrophone]::new()
    try {
      [Console]::WriteLine('ready')
      if ([Console]::ReadLine() -eq 'finish') {
        $wave = $mic.Finish()
        if ($null -eq $wave) { [Console]::WriteLine('empty') }
        else { [Console]::WriteLine('wave:' + [Convert]::ToBase64String($wave)) }
      }
    } finally { $mic.Dispose() }
  }
} catch { [Console]::WriteLine('failed') }
`

/** Explicit native capture using bounded, in-memory PCM. Probe exercises the same worker without a device. */
export function startPetMicrophone(signal: AbortSignal, probe = false) {
  const root = process.env.SystemRoot
  if (process.platform !== 'win32' || !root || !win32.isAbsolute(root)) throw new Error('PET_MICROPHONE_UNAVAILABLE')
  signal.throwIfAborted()
  const executable = win32.join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
  const encoded = Buffer.from(`$probe = $${probe ? 'true' : 'false'}\n${RECORD_SCRIPT}`, 'utf16le').toString('base64')
  const child = spawn(executable, ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', encoded],
    { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] })
  child.stderr.resume()
  child.stdin.on('error', () => {})
  let started!: () => void
  let startFailed!: (error: Error) => void
  const ready = new Promise<void>((resolve, reject) => { started = resolve; startFailed = reject })
  let captured!: (wave: Buffer) => void
  let captureFailed!: (error: Error) => void
  const recorded = new Promise<Buffer>((resolve, reject) => { captured = resolve; captureFailed = reject })
  const stop = () => child.kill()
  signal.addEventListener('abort', stop, { once: true })
  let timer: NodeJS.Timeout | undefined
  let finishSent = false
  const finish = () => {
    if (!finishSent && !signal.aborted) {
      child.stdin.end('finish\n')
      finishSent = true
      clearTimeout(timer)
      timer = setTimeout(stop, 4000)
      timer.unref()
    }
    return recorded
  }
  const fail = (code: string) => {
    const error = new Error(code)
    startFailed(error)
    captureFailed(error)
  }
  const startupTimeout = setTimeout(stop, 8000)
  startupTimeout.unref()
  const lines = createInterface({ input: child.stdout })
  lines.on('line', line => {
    if (signal.aborted) return
    if (line === 'ready') {
      clearTimeout(startupTimeout)
      started()
      if (!finishSent) {
        timer = setTimeout(() => { void finish().catch(() => {}) }, CAPTURE_MS)
        timer.unref()
      }
    } else if (line === 'empty') fail('PET_MICROPHONE_EMPTY')
    else if (line === 'failed') fail('PET_MICROPHONE_UNAVAILABLE')
    else if (line.startsWith('wave:') && finishSent) {
      const wave = Buffer.from(line.slice(5), 'base64')
      if (wave.length >= 8044 && wave.length <= MAX_WAVE) captured(wave)
      else fail('PET_MICROPHONE_INVALID')
    }
  })
  child.once('error', () => fail('PET_MICROPHONE_UNAVAILABLE'))
  const stopped = new Promise<void>(resolve => child.once('close', () => {
    clearTimeout(startupTimeout)
    clearTimeout(timer)
    signal.removeEventListener('abort', stop)
    lines.close()
    fail(signal.aborted ? 'PET_MICROPHONE_CANCELLED' : 'PET_MICROPHONE_UNAVAILABLE')
    resolve()
  }))
  return { ready, recorded, finish, stopped }
}

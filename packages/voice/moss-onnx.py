"""Persistent, single-request-at-a-time worker for the pinned CPU runtime."""

import base64
import hashlib
import io
import json
from importlib.metadata import version
import sys
import time
import types
import wave
from math import gcd
from pathlib import Path

import numpy as np
import sentencepiece as spm
from scipy.signal import resample_poly


RUNTIME_SHA256 = "99477efaff28c12c0c8e16a6b4aab4e880a70851693fa303d932415ba180cbd5"
MAX_FRAMES = 112
TTS = Path("MOSS-TTS-Nano-100M-ONNX")
CODEC = Path("MOSS-Audio-Tokenizer-Nano-ONNX")
FILES = {
    # OpenMOSS-Team/MOSS-TTS-Nano-100M-ONNX @ 1a901c370ea95b087bb36ed0b6e227c51c9801ef (Apache-2.0)
    TTS: {
        "browser_poc_manifest.json": (503_354, "097d80e993dc29f0bae427590b4f77084a161cb578b50d82c29f455d5faa9eee"),
        "moss_tts_decode_step.onnx": (291_483, "698cbc2fc1c2feca16e5895614ed52bbb32ded10f236c076f477b2e69abf32d8"),
        "moss_tts_global_shared.data": (440_813_568, "bce8312c3df6a44545302cae229b61054fe0672e0b252ba59cba47adeed831dc"),
        "moss_tts_local_cached_step.onnx": (53_685, "aa9035fefc1c138a951a8bcfc0374fb03a25f1ece67f7f7f53bce349b84a1dd5"),
        "moss_tts_local_decoder.onnx": (49_231, "51aa754301b38550a5f9adda0ad93bd3dc95819afb511e6dcabf4a90b345a454"),
        "moss_tts_local_fixed_sampled_frame.onnx": (471_262, "40cdb00efc171c450cf91468e01429caa41b0252222cd308e978f58fe354afa8"),
        "moss_tts_local_shared.data": (229_678_080, "bae7782032c0fb12490ab42afe009f87ae6c75a0f0596fc7b5c08e4d5ee93916"),
        "moss_tts_prefill.onnx": (283_305, "d56126dcd0574c2f15d98fc6b35eda68d0386b5bd9c5e38e28548d6f2ea8f3db"),
        "tokenizer.model": (470_897, "c353ee1479b536bf414c1b247f5542b6607fb8ae91320e5af1781fee200fddff"),
        "tts_browser_onnx_meta.json": (4_487, "3edf25232dcd0af3d061c837e9a968a39e2f8592e06777d740503c4f2244f95c"),
    },
    # OpenMOSS-Team/MOSS-Audio-Tokenizer-Nano-ONNX @ ceff0d0749bfb3fa2d61149794ec6feef0d1e1ae (Apache-2.0)
    CODEC: {
        "codec_browser_onnx_meta.json": (17_036, "3e291c883bb7d11ff2fe8e964e3e495519760358859f35c951254c7741592731"),
        "moss_audio_tokenizer_decode_full.onnx": (681_902, "0fbbafe3fd4afa2a019af5c5ced204af6e2d1db044fa40f021525d2aee95b4ac"),
        "moss_audio_tokenizer_decode_shared.data": (44_198_912, "e69d52e0f4e84ca27850557ee54face46632d3a5a16c89bd246c7c408466dcad"),
        "moss_audio_tokenizer_decode_step.onnx": (351_400, "9527c86a29e1837edec1f74db57d5eeaadb3a715af3382703566460afed25855"),
        "moss_audio_tokenizer_encode.data": (44_507_136, "aa751265b2bab2887eac224484546b194875aa7494b607115439b3dc6b228a2c"),
        "moss_audio_tokenizer_encode.onnx": (815_775, "eadea4a645abdcf98714c7aead122ee2ce7da6e080f9f80b977cd1ca8e19473a"),
    },
}


def load_runtime(engine):
    source = engine.read_bytes().replace(b"\r\n", b"\n")
    if hashlib.sha256(source).hexdigest() != RUNTIME_SHA256:
        raise ValueError("Unsupported MOSS runtime")
    module = types.ModuleType("ort_cpu_runtime")
    module.__file__ = str(engine)
    sys.modules[module.__name__] = module
    exec(compile(source, str(engine), "exec"), module.__dict__)
    return module.OrtCpuRuntime


def load_reference(encoded, target_rate, target_channels):
    clip = base64.b64decode(encoded, validate=True)
    if len(clip) > 1_000_000:
        raise ValueError("Reference exceeds size limit")
    with wave.open(io.BytesIO(clip), "rb") as source:
        channels, width, rate, frames, *_ = source.getparams()
        if channels not in (1, 2) or width != 2 or not 8_000 <= rate <= 48_000 or not rate <= frames <= 12 * rate:
            raise ValueError("Expected PCM16 WAV between 1 and 12 seconds")
        pcm = np.frombuffer(source.readframes(frames), dtype="<i2")
        if pcm.size != frames * channels:
            raise ValueError("Incomplete PCM samples")
    samples = pcm.reshape(-1, channels).T.astype(np.float32) / 32768
    if rate != target_rate:
        divisor = gcd(rate, target_rate)
        samples = resample_poly(samples, target_rate // divisor, rate // divisor, axis=1)
    if channels == 1 and target_channels == 2:
        samples = np.repeat(samples, 2, axis=0)
    if channels == 2 and target_channels == 1:
        samples = samples.mean(axis=0, keepdims=True)
    if float(np.max(np.abs(samples))) < 0.001:
        raise ValueError("Empty reference signal")
    return np.ascontiguousarray(samples[None, :, :], dtype=np.float32)


def emit(message):
    print(json.dumps(message, separators=(",", ":")), flush=True)


def token_groups(processor, text):
    if not 0 < len(text) <= 72:
        raise ValueError("Invalid text length")
    while text:
        end = len(text)
        while end and len(processor.encode(text[:end], out_type=int)) > 60:
            end -= 1
        if not end:
            raise ValueError("Text exceeds token limit")
        if end < len(text):
            for position in range(end, end // 2, -1):
                if text[position - 1] in "。！？；，、.!?;, ":
                    end = position
                    break
        segment, text = text[:end].strip(), text[end:].lstrip()
        tokens = processor.encode(segment, out_type=int)
        if not 0 < len(tokens) <= 60:
            raise ValueError("Invalid token group")
        yield tokens


def generate(runtime, processor, codec, request):
    groups = list(token_groups(processor, request["text"]))
    audio = load_reference(request["wave"], codec["sample_rate"], codec["channels"])
    encoder = runtime.sessions["codec_encode"]
    codes, counts = encoder.run(["audio_codes", "audio_code_lengths"], {
        "waveform": audio, "input_lengths": np.array([audio.shape[-1]], dtype=np.int32),
    })
    count = int(counts.reshape(-1)[0])
    if not 0 < count <= codes.shape[1]:
        raise ValueError("Reference encoding failed")
    prompt = codes[0, :count, :codec["num_quantizers"]].tolist()
    decoder = runtime.codec_streaming_session
    pending = []
    sequence = 0
    total_bytes = 0
    audible = False

    def decode():
        nonlocal sequence, total_bytes, audible
        if not pending:
            return
        decoded = decoder.run_frames(pending)
        pending.clear()
        if decoded is None or decoded[1] <= 0:
            return
        data, length = decoded
        if data.shape[:2] != (1, codec["channels"]) or length > data.shape[2]:
            raise ValueError("Invalid decoder output")
        samples = data[0, :, :length].T
        if not np.isfinite(samples).all():
            raise ValueError("Invalid sample")
        pcm = np.clip(samples * 32767, -32768, 32767).astype("<i2")
        audible = audible or bool(np.any(pcm))
        total_bytes += pcm.nbytes
        if total_bytes + 44 > 2_000_000:
            raise ValueError("Audio size limit")
        result = io.BytesIO()
        with wave.open(result, "wb") as output:
            output.setparams((codec["channels"], 2, codec["sample_rate"], 0, "NONE", "not compressed"))
            output.writeframes(pcm.tobytes())
        emit({"index": sequence, "wave": base64.b64encode(result.getvalue()).decode("ascii")})
        if sys.stdin.buffer.readline(16).strip() != b"next":
            raise ValueError("Stream cancelled")
        sequence += 1

    def on_frame(_frames, _step, frame):
        pending.append(list(frame))
        if len(pending) >= (2 if sequence == 0 else 6):
            decode()

    for tokens in groups:
        decoder.reset()
        try:
            rows = runtime.build_voice_clone_request_rows(prompt, tokens)
            frames = runtime.generate_audio_frames(rows, on_frame=on_frame)
            if not 0 < len(frames) < MAX_FRAMES:
                raise ValueError("Generation exceeded frame limit")
            decode()
        finally:
            decoder.reset()
    if not audible:
        raise ValueError("Empty audio")
    return sequence


def memory_sample():
    """Current worker only. Missing counters must never block synthesis."""
    try:
        if sys.platform == "win32":
            import ctypes as ct

            class Counters(ct.Structure):
                _fields_ = [("size", ct.c_uint32), ("faults", ct.c_uint32),
                            ("peak", ct.c_size_t), ("resident", ct.c_size_t),
                            ("remaining", ct.c_size_t * 6)]

            counters = Counters()
            counters.size = ct.sizeof(counters)
            kernel = ct.WinDLL("kernel32")
            kernel.GetCurrentProcess.restype = ct.c_void_p
            process = ct.c_void_p(kernel.GetCurrentProcess())
            if kernel.K32GetProcessMemoryInfo(process, ct.byref(counters), counters.size):
                return {"rssBytes": counters.resident, "peakRssBytes": counters.peak}
        if sys.platform == "linux":
            fields = {}
            for line in Path("/proc/self/status").read_text().splitlines():
                name, _, value = line.partition(":")
                if name in ("VmHWM", "VmRSS"):
                    fields[name] = int(value.split()[0]) * 1024
            return {"rssBytes": fields["VmRSS"], "peakRssBytes": fields["VmHWM"]}
    except (AttributeError, OSError, ValueError, KeyError, IndexError):
        pass
    return {}


def main():
    command, engine, models = sys.argv[1:]
    engine, models = Path(engine), Path(models)
    if not engine.is_absolute() or not models.is_absolute():
        raise ValueError("Expected absolute paths")
    requirements = {"sentencepiece": "0.2.1", "numpy": "2.2.6", "onnxruntime": "1.23.2", "scipy": "1.16.3"}
    if sys.version_info[:2] != (3, 11) or any(version(name) != pin for name, pin in requirements.items()):
        raise ValueError("Unsupported MOSS Python environment")
    root = models.resolve(strict=True)
    for directory, files in FILES.items():
        for name, (size, digest) in files.items():
            path = models / directory / name
            if path.resolve(strict=True) != root / directory / name or not path.is_file() or path.stat().st_size != size:
                raise FileNotFoundError("Pinned MOSS model file missing or incomplete")
            with path.open("rb") as handle:
                if hashlib.file_digest(handle, "sha256").hexdigest() != digest:
                    raise ValueError("MOSS model integrity check failed")
    manifest = {str(directory): files for directory, files in FILES.items()}
    digest = hashlib.sha256(json.dumps(manifest, sort_keys=True, separators=(",", ":")).encode()).hexdigest()
    runtime_class = load_runtime(engine)
    if command != "worker":
        raise ValueError("Expected worker mode")
    processor = spm.SentencePieceProcessor(model_file=str(models / TTS / "tokenizer.model"))
    codec = json.loads((models / CODEC / "codec_browser_onnx_meta.json").read_text(encoding="utf8"))["codec_config"]
    runtime = None
    while True:
        line = sys.stdin.buffer.readline(1_350_000)
        if not line:
            return
        if not line.endswith(b"\n"):
            raise ValueError("Incomplete request")
        if line.strip() == b"probe":
            emit({"ready": True, "model": digest, "runtime": RUNTIME_SHA256})
        else:
            request = json.loads(line)
            if request.get("model") != digest or request.get("runtime") != RUNTIME_SHA256:
                raise ValueError("Voice model binding changed")
            cpu_start = time.process_time_ns()
            load_ms = 0
            if runtime is None:
                start = time.monotonic_ns()
                runtime = runtime_class(models, thread_count=2, max_new_frames=MAX_FRAMES, execution_provider="cpu")
                load_ms = (time.monotonic_ns() - start) / 1_000_000
            if request.get("preload") is True:
                emit({"loaded": True, "model": digest, "runtime": RUNTIME_SHA256, "loadMs": load_ms})
                del request
                continue
            sequence = generate(runtime, processor, codec, request)
            cpu_ms = (time.process_time_ns() - cpu_start) / 1_000_000
            emit({"done": sequence, "cpuMs": cpu_ms, "loadMs": load_ms, **memory_sample()})
            del request
        del line


if __name__ == "__main__":
    main()

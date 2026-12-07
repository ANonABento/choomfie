# Voice Plugin

Discord voice channel support with swappable STT/TTS providers.

> Open voice work is listed in [roadmap.md](roadmap.md).

---

## Overview

The voice plugin lets Choomfie join Discord voice channels, listen to users speak, transcribe their speech, and respond with text-to-speech. It uses a provider architecture so STT and TTS backends can be swapped with a single config change.

### Providers

| Provider | Type | Cost | Install | Notes |
|----------|------|------|---------|-------|
| **whisper** | STT | Free (local) | `brew install whisper-cpp` | Apple Silicon optimized, ~0.5s |
| **groq** | STT | Free (API) | `GROQ_API_KEY` in .env | 30 req/min, 14,400 req/day |
| **elevenlabs** | STT/TTS | Paid | `ELEVENLABS_API_KEY` in .env | Highest quality, voice cloning |
| **kokoro** | TTS | Free (local) | `pip install kokoro-onnx soundfile` | High quality neural TTS, ~150ms |
| **edge-tts** | TTS | Free | `pip install edge-tts` | Microsoft voices, 300+ voices, no key |

## Switching voice pipelines

> Built and tested, not wired into voice calls yet. Read this section before setting any of these keys.

`plugins/voice/pipeline/` defines one event contract (transcripts, audio chunks, speaking, emotion, tool calls) with two implementations: **cascaded** (STT → brain → TTS, wrapping the providers below) and **realtime** (one speech-to-speech model; `providers/gemini/` is a Gemini Live provider). `pipeline/guard.ts` adds a daily request budget and a block on cloud audio in private chats. All of it is tested, and the Activity's avatar bus consumes it ([activity.md](activity.md)).

**None of it runs in a Discord voice call yet.** `manager.ts` and `listening.ts` still call the STT/TTS providers directly. The config keys `voice.pipeline`, `voice.realtime`, `voice.realtimeModel`, `voice.dailyLimits` and `voice.blockCloudInPrivate` are validated on load (an unknown pipeline or provider name fails at startup) and then read by nothing: setting `"pipeline": "realtime"` changes nothing today. Wiring the manager through `VoicePipeline` is on the [roadmap](roadmap.md).

### Auto-Detection

Set `"stt": "auto"` or `"tts": "auto"` (the default) and the factory picks the best available provider:

- **STT priority:** whisper (local) → groq (free API) → elevenlabs (paid)
- **TTS priority:** kokoro (local) → edge-tts (free) → elevenlabs (paid)

Each provider has a `detect()` method that checks for installed binaries, Python modules, or API keys.

---

## Setup

### 1. Install dependencies

```bash
cd ~/choomfie
bun add @discordjs/voice @discordjs/opus prism-media sodium-native
```

ffmpeg is also required:
```bash
brew install ffmpeg
```

### 2. Install a provider

**Free local setup (no API keys!):**
```bash
brew install whisper-cpp    # STT
pip install edge-tts        # TTS (easiest)
# or: pip install kokoro-onnx soundfile   # TTS (best quality, ~300MB model)
```

**Free API setup:**
- Get a free Groq key at [console.groq.com](https://console.groq.com)
- Add `GROQ_API_KEY=<key>` to `~/.claude/plugins/data/choomfie-inline/.env`

**Paid (highest quality):**
- Get an ElevenLabs key at [elevenlabs.io](https://elevenlabs.io)
- Add `ELEVENLABS_API_KEY=<key>` to `~/.claude/plugins/data/choomfie-inline/.env`

### 3. Enable the plugin

**From Discord (easiest):**
```
/plugins action:enable name:voice
```
Then restart.

**Or edit config.json manually:**

Edit `~/.claude/plugins/data/choomfie-inline/config.json`:

```json
{
  "plugins": ["voice"]
}
```

Providers auto-detect by default. To pin specific ones:

```json
{
  "plugins": ["voice"],
  "voice": {
    "stt": "whisper",
    "tts": "edge-tts"
  }
}
```

### 4. Restart the bot

Restart Choomfie (`choomfie` or `claude --plugin-dir /path/to/choomfie`).

---

## Usage

### Setup Wizard

Use `/voice` in Discord to open the interactive setup wizard:
1. Auto-detects all installed providers (shows ✅/❌)
2. Shows current STT/TTS config
3. Click buttons to pick providers — unavailable ones are grayed out
4. Config saved instantly, restart to apply

### From Discord

Tell the bot to join your voice channel:
> "join the voice channel" (bot needs channel ID + guild ID)

Or use the tool directly:
> "join voice channel 123456789 in server 987654321"

Once in VC:
- **Speaking** is automatic — talk and the bot transcribes + forwards to Claude
- **Responding** — Claude uses the `speak` tool to talk back
- **Leave** — "leave the voice channel"

### Tools

| Tool | Description | Args |
|------|-------------|------|
| `join_voice` | Join a voice channel | `channel_id`, `guild_id` |
| `leave_voice` | Leave voice channel | `guild_id` |
| `speak` | Speak text via TTS | `guild_id`, `text`, `language` (en/ja) |

---

## Audio Pipeline

```
User speaks in VC
  → Discord sends Opus packets (48kHz, stereo)
  → @discordjs/voice subscribes to user's audio stream
  → Silence detection (1s of silence = end of utterance)
  → ffmpeg converts Opus → WAV (16kHz, mono, PCM s16le)
  → STT provider transcribes WAV → text
  → Text forwarded to Claude via MCP notification
  → Claude processes and calls `speak` tool
  → TTS provider synthesizes text → PCM audio (48kHz)
  → @discordjs/voice plays audio in VC
```

---

## Provider Architecture

### Structure

```
plugins/voice/
  package.json                — @choomfie/voice workspace package
  index.ts                    — Plugin entry point
  tools.ts                    — MCP tools (join, leave, speak)
  manager.ts                  — Voice connections, provider selection, speak queue
  listening.ts                — Per-speaker receive pipelines, VAD, barge-in
  transcription.ts            — Opus decode, resample, STT, notification to the brain
  playback.ts                 — Sentence splitting + pipelined TTS playback
  fillers.ts                  — Persona filler audio
  vad.ts                      — Silero VAD integration
  pipeline/                   — VoicePipeline contract, cascaded + realtime, budget/privacy guard (not wired in yet)
  providers/
    types.ts                  — STTProvider + TTSProvider + ProviderStatus interfaces
    index.ts                  — Provider factory (auto-detect + config)
    detect.ts                 — Shared detection utils (checkBinary, checkPythonModule)
    audio.ts                  — Shared audio utils (toDiscordPcm, format constants)
    groq/                     — Groq Whisper STT (free API)
    elevenlabs/               — ElevenLabs STT + TTS (paid API)
    whisper/                  — whisper.cpp STT (free local)
    edge-tts/                 — Microsoft Edge TTS (free online)
    kokoro/                   — Kokoro neural TTS (free local)
    gemini/                   — Gemini Live realtime provider (used by pipeline/ only)
```

### Interfaces

```typescript
// providers/types.ts

interface ProviderStatus {
  available: boolean;
  reason: string;
  install?: string;
  type: "local" | "api" | "free";
}

interface STTProvider {
  name: string;
  transcribe(audio: Buffer, language?: string): Promise<string>;
  detect(): Promise<ProviderStatus>;
}

interface TTSProvider {
  name: string;
  synthesize(text: string, language?: string): Promise<Buffer>;
  detect(): Promise<ProviderStatus>;
}
```

**STTProvider.transcribe:**
- Input: WAV audio buffer (16kHz, mono, PCM s16le)
- Input: optional language code (ISO-639-1, e.g. `"en"`, `"ja"`)
- Output: transcribed text string

**TTSProvider.synthesize:**
- Input: text to speak
- Input: optional language code
- Output: PCM audio buffer (48kHz for Discord playback)

### Config

Provider selection in `config.json`:

```json
{
  "voice": {
    "stt": "auto",          // or "whisper", "groq", "elevenlabs"
    "tts": "auto"           // or "kokoro", "edge-tts", "elevenlabs"
  }
}
```

Default is `"auto"` — the factory runs `detect()` on each provider in priority order and picks the first available.

---

## Adding a New Provider

### Example: Adding a New TTS Provider

#### 1. Create the provider

```typescript
// plugins/voice/providers/my-tts/tts.ts
import type { TTSProvider } from "../types.ts";
import { checkBinary } from "../detect.ts";
import { toDiscordPcm } from "../audio.ts";

export const myTTS: TTSProvider = {
  name: "my-tts",

  async detect() {
    const has = await checkBinary("my-tts-cli");
    return {
      available: has,
      reason: has ? "my-tts-cli installed" : "my-tts-cli not found",
      install: has ? undefined : "pip install my-tts",
      type: "local" as const,
    };
  },

  async synthesize(text: string, language: string = "en"): Promise<Buffer> {
    if (!text?.trim()) throw new Error("Cannot synthesize empty text");
    // Generate audio to a temp file, then convert:
    // return await toDiscordPcm(tempFilePath);
  },
};
```

```typescript
// plugins/voice/providers/my-tts/index.ts
export { myTTS } from "./tts.ts";
```

#### 2. Register in the factory

Edit `plugins/voice/providers/index.ts`:

```typescript
import { myTTS } from "./my-tts/index.ts";

const ttsProviders = { ..., "my-tts": myTTS };
// Add to ttsPriority if it should be auto-detected
```

#### 3. Use it

```json
{ "voice": { "tts": "my-tts" } }
```

Or just install the dependency and let `"auto"` pick it up.

---

## Environment Variables

| Variable | Required | Default | Purpose |
|----------|----------|---------|---------|
| `GROQ_API_KEY` | If STT=groq | — | Groq API key for Whisper |
| `ELEVENLABS_API_KEY` | If using ElevenLabs | — | ElevenLabs API key |
| `ELEVENLABS_VOICE_EN` | No | `21m00Tcm4TlvDq8ikWAM` (Rachel) | English voice ID |
| `ELEVENLABS_VOICE_JA` | No | Same as EN | Japanese voice ID |
| `WHISPER_MODEL` | No | `ggml-base.en` | whisper.cpp model (use `ggml-small` for multilingual) |
| `EDGE_TTS_VOICE` | No | Per-language defaults | Override Edge TTS voice |
| `KOKORO_VOICE` | No | `af_heart` | Kokoro voice (af_heart, af_sky, am_adam, etc.) |

### Finding ElevenLabs Voice IDs

```bash
curl -s "https://api.elevenlabs.io/v2/voices" \
  -H "xi-api-key: YOUR_KEY" | jq '.voices[] | {name, voice_id}'
```

Or browse the [ElevenLabs Voice Library](https://elevenlabs.io/voice-library).

---

## ElevenLabs Capabilities (Beyond TTS)

ElevenLabs offers more than just text-to-speech. Future integration opportunities:

| Feature | API | Use Case |
|---------|-----|----------|
| **Voice Cloning** | `POST /v1/voices/add` | Clone persona voices (tonxu, olwl0, etc.) from 1-2 min audio |
| **Conversational AI** | WebSocket `/v1/convai/conversation` | Real-time voice agent (replace manual STT→LLM→TTS pipeline) |
| **Sound Effects** | `POST /v1/sound-generation/generate` | Generate sound effects from text descriptions |
| **Voice Isolation** | `POST /v1/audio/isolation` | Strip background noise from VC audio before STT |

---

## Potential Future Providers

### Voxtral TTS (Mistral AI)

Released March 26, 2026. Mistral's first TTS model — 4B parameter transformer.

| Detail | Info |
|--------|------|
| **Type** | TTS (API) |
| **Cost** | $0.016/1k chars (similar to OpenAI TTS) |
| **Quality** | Beats ElevenLabs Flash v2.5 in human naturalness evals |
| **Languages** | 9 (EN, FR, DE, ES, NL, PT, IT, HI, AR) |
| **Voices** | 20 presets + zero-shot cloning from 3s audio |
| **Latency** | 70ms model, ~0.7s streaming TTFA |
| **SDK** | `@mistralai/mistralai` (TypeScript) |
| **API** | `POST api.mistral.ai/v1/audio/speech` — model `voxtral-mini-tts-2603` |
| **Formats** | MP3, WAV, PCM, FLAC, Opus, AAC @ 24kHz |
| **Self-host** | Open weights (CC BY-NC 4.0, non-commercial only, 16GB+ GPU) |
| **Env var** | Would need `MISTRAL_API_KEY` |

**Why interesting:** Quality reportedly beats ElevenLabs at OpenAI pricing. Voice cloning from 3 seconds is a nice bonus. TypeScript SDK exists. Streaming support would work well for VC.

**Why not yet:** Brand new (released today), ecosystem untested. API-only for commercial use. Another API key to manage. Not a priority while current providers work well.

---

## Troubleshooting

**Bot joins but can't hear anyone:**
- Make sure `selfDeaf: false` is set (it is by default)
- Check that the bot has the "Connect" and "Speak" permissions in the voice channel
- Verify `@discordjs/voice@0.19.2+` is installed (DAVE E2EE fix)

**ffmpeg errors:**
- Install ffmpeg: `brew install ffmpeg`
- Check it's in PATH: `which ffmpeg`

**Groq rate limit:**
- Free tier: 30 req/min. If you're hitting it, you're talking a LOT
- Consider switching to `"stt": "elevenlabs"` (uses credits but no rate limit)

**No audio playback:**
- Check that `@discordjs/opus` and `sodium-native` are installed
- Try `bun add @discordjs/opus sodium-native` if missing

**Short utterances ignored:**
- By design: chunks < 10 opus frames or PCM < 4800 bytes are skipped
- This prevents noise/breathing from triggering STT


---

## Runtime Behaviour at a Glance

_Moved here from CLAUDE.md — the summary a developer wants before reading
the sections above in full._

Full-duplex voice conversations in Discord voice channels.

### Architecture

```
User speaks → Discord Opus → per-speaker SileroVAD (adaptive endpointing)
  → Opus decode (@discordjs/opus) → ffmpeg resample (48kHz stereo → 16kHz mono)
  → whisper-cpp STT (segmented every ~3s) → MCP notification → Claude
  → speak tool → sentence splitter → pipelined kokoro TTS
  → 48kHz stereo PCM → AudioPlayer → Discord
```

### Key Features

- **Streaming TTS**: Long responses split into sentences, each synthesized and played independently with one-ahead pipelining (next sentence synthesizes while current plays)
- **Silero VAD**: Neural voice activity detection replacing fixed silence timeout. Adaptive endpointing: `threshold = min(1200ms, 400ms + utteranceDuration * 0.3)`
- **Interruption handling**: User speech stops bot playback after 300ms barge-in threshold. Generation IDs invalidate stale speak() calls. Tracks what was actually spoken for context.
- **Streaming STT**: Audio flushed to whisper every ~3s of continuous speech (MAX_SEGMENT_CHUNKS=150). Segments transcribe in parallel, combined on speech end.
- **Multi-speaker**: Per-speaker VAD pipelines (independent SileroVAD + SpeechDetector). Max 4 concurrent speakers with LRU eviction. Idle cleanup every 30s.
- **Silence priming**: Plays 0.5s silence on join to prime Discord's voice receive pipeline (required for Discord to send audio packets)
- **Speak queue**: Serialized via promise chain with generation ID checks. Prevents race conditions between concurrent speak() calls.

### Providers

Swappable via config. Auto-detection picks the best available:

| Type | Provider | Local | Free | Notes |
|------|----------|-------|------|-------|
| STT | whisper-cpp | Yes | Yes | Default. `brew install whisper-cpp`, model at `~/.cache/whisper-cpp/` |
| STT | groq | No | Yes | Needs GROQ_API_KEY |
| STT | elevenlabs | No | No | Paid API |
| TTS | kokoro | Yes | Yes | Default. `pip install kokoro-onnx soundfile`, 53 voices |
| TTS | edge-tts | No | Yes | Free Microsoft API |
| TTS | elevenlabs | No | No | Paid API |
| VAD | silero | Yes | Yes | Always on. Bundled via @ricky0123/vad-node |

### Voice Config

```json
"voice": {
  "stt": "whisper",     // or "groq", "elevenlabs", "auto"
  "tts": "kokoro",      // or "edge-tts", "elevenlabs", "auto"
  "ttsSpeed": 1.0       // 0.5-2.0, applied via ffmpeg atempo
}
```

Voice model: set `KOKORO_VOICE=af_nova` env var (default: `af_heart`). 53 voices available across 8 languages.

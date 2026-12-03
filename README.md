# A.E.G.I.S. — Autonomous Executive Guardrail & Intelligence System

A native, hardware-accelerated Windows desktop HUD built with **Tauri v2 (Rust)**, **Vanilla TypeScript**, **Three.js (WebGL + UnrealBloomPass)**, and **pure CSS3**.

---

## Architecture Overview

A.E.G.I.S. pairs a 3D holographic command center with a zero-trust Rust backend:

1. **3D Holographic Core & Tactical HUD (`src/`)**
   - **5-Layer Gyroscopic Core** ([AegisHologram.ts](src/engine/AegisHologram.ts)): Custom GLSL audio-reactive `IcosahedronGeometry` sphere, multi-axis segmented shield arcs, 72-tick `InstancedMesh` degree dial, 720-particle additive cloud, mouse-driven parallax, and `UnrealBloomPass` post-processing.
   - **Acoustic Analyzer** ([AcousticAnalyzer.ts](src/audio/AcousticAnalyzer.ts)): Live Web Audio API FFT microphone input, Rust TTS amplitude stream sync, and procedural harmonic fallback.
   - **Chamfered HUD** ([index.html](index.html), [hud.css](src/styles/hud.css), [main.ts](src/main.ts)): Pointer-pass-through grid with 45-degree `clip-path` panels, live CPU/RAM/process telemetry, `[ LOCAL CORE ]` ↔ `[ CLOUD UPLINK ]` routing, voice/vision toggles, and a 600ms staggered boot sequence.

2. **Zero-Trust OS Executor & Allowlist (`src-tauri/src/guardrail/`, `src-tauri/src/executor/`)**
   - **Strict Allowlist** ([allowlist.rs](src-tauri/src/guardrail/allowlist.rs)): Auto-generates `aegis_allowlist.json` in the app config directory (`allowed_apps`, `allowed_urls`, `system_controls_enabled`, `blocked_keywords`, `macros`, `vision_enabled`, `vision_blocked_titles`).
   - **Native Windows Executor** ([windows_os.rs](src-tauri/src/executor/windows_os.rs)): Strongly typed `AegisAction` variants (`LaunchApp`, `OpenApprovedUrl`, `SetSystemVolume`, `MuteSystemAudio`, `LockWorkstation`, `SystemDiagnostics`) executed via Win32 APIs and detached `Command` spawning—never passing raw input to `cmd.exe` or `powershell`.
   - **Multi-Step Workflow Macros** ([macros.rs](src-tauri/src/executor/macros.rs)): Sequential macro runner (`work mode`, `focus mode`, `system lockdown`) with per-step allowlist validation and live `"aegis-macro-progress"` HUD events.

3. **Hybrid Brain Router & Persistent SQLite Memory (`src-tauri/src/brain/`, `src-tauri/src/storage/`)**
   - **Hybrid Routing** ([router.rs](src-tauri/src/brain/router.rs)): Resolves local OS commands and macros offline (`LOCAL_CORE` / Cyan) and escalates analytical or multimodal queries to OpenRouter (`CLOUD_UPLINK` / Amber).
   - **SQLite Memory & Audit Store** ([db.rs](src-tauri/src/storage/db.rs)): Persists `audit_logs` and `conversation_history` in `aegis_memory.db` (injecting the last 6 conversation turns into Cloud Uplink requests).

4. **Hands-Free Acoustic Loop (`src-tauri/src/audio/`)**
   - **VAD & Wake-Word Listener** ([listener.rs](src-tauri/src/audio/listener.rs)): Background `cpal` 16kHz mono capture with energy/ZCR VAD, `900ms` silence hangover, half-duplex echo guard, `Alt+Space` global shortcut, and optional `whisper-rs` offline STT (`--features local-whisper`).
   - **Neural TTS** ([synthesizer.rs](src-tauri/src/audio/synthesizer.rs)): Local `piper.exe` synthesis via `rodio` (with Web Speech API fallback) and 30Hz `"aegis-tts-amplitude"` streaming to animate the 3D core.

5. **On-Demand Zero-Trust Screen Vision (`src-tauri/src/vision/`)**
   - **In-Memory Capture** ([screen_capture.rs](src-tauri/src/vision/screen_capture.rs)): Inspects the foreground window via Win32 `GetForegroundWindow` / `GetWindowTextW` against `vision_blocked_titles`, captures via `xcap` strictly in RAM (`Cursor<Vec<u8>>`), downscales to max `1600px` width, and sends JPEG Base64 payloads to multimodal OpenRouter models.

6. **Windows System-Tray Daemon ([main.rs](src-tauri/src/main.rs))**
   - Tray menu with **Summon HUD**, **Toggle Wake Word**, **Panic Lock Guardrails**, and **Quit**; closing the window minimizes to the tray.

---

## Getting Started

### Prerequisites
- **Node.js** (v20+) & **npm**
- **Rust** (`rustup`, `cargo`, `rustc`) & **Visual Studio C++ Build Tools** (for Windows native compilation)
- **WebView2** (pre-installed on Windows 10/11)

### Setup
1. Install frontend dependencies:
   ```powershell
   npm install
   ```
2. Configure environment variables for Cloud Uplink / Vision (optional):
   ```powershell
   Copy-Item .env.example .env
   ```
   Set `OPENROUTER_API_KEY` (and optionally `AEGIS_CLOUD_MODEL`, default `google/gemini-2.5-flash`) in `.env`.
3. Optional offline voice models:
   - **Whisper STT:** Place `ggml-tiny.en.bin` (or `ggml-base.en.bin`) in `models/` and build with `--features local-whisper`.
   - **Piper TTS:** Place `piper.exe` and an `.onnx` voice model in `bin/piper/`.

### Running & Building
- **Frontend-only browser preview:**
  ```powershell
  npm run dev
  ```
- **Production frontend bundle:**
  ```powershell
  npm run build
  ```
- **Full Tauri v2 desktop app:**
  ```powershell
  npm run tauri dev
  ```
  Or for a release installer:
  ```powershell
  npm run tauri build
  ```

---

## Controls & Directives
- **Shortcuts:** `Alt+Space` (listen / interrupt TTS), `F11` (toggle fullscreen), click the 3D core (trigger listen / interrupt).
- **Local Commands:** `status`, `open vscode`, `open terminal`, `open github`, `volume 40`, `mute`, `unmute`, `lock`.
- **Macros:** `work mode`, `focus mode`, `system lockdown`.
- **Vision:** `analyze my screen` or click `[ ANALYZE SCREEN ]`.
- **Audit & Memory:** `audit`, `clear memory`.

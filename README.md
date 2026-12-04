# A.E.G.I.S. — Autonomous Executive Guardrail & Intelligence System

A cloud-first executive AI assistant and 3D holographic command center built with **TypeScript**, **Three.js (WebGL + UnrealBloomPass)**, **Node.js**, **Supabase**, and optional **Tauri v2 (Rust)** desktop integration.

---

## Architecture Overview

A.E.G.I.S. can run either as a **zero-installation browser-based cloud application** (via `server/index.ts` + Supabase) or as a **native Windows desktop HUD** (via Tauri v2):

1. **3D Holographic Core & Tactical HUD (`src/engine/`, `src/styles/`, `src/main.ts`)**
   - **5-Layer Gyroscopic Core** ([AegisHologram.ts](src/engine/AegisHologram.ts)): Custom GLSL audio-reactive `IcosahedronGeometry` sphere, multi-axis segmented shield arcs, 72-tick `InstancedMesh` degree dial, 720-particle additive cloud, mouse-driven parallax, and `UnrealBloomPass` post-processing.
   - **Acoustic Analyzer** ([AcousticAnalyzer.ts](src/audio/AcousticAnalyzer.ts)): Live Web Audio API FFT microphone input, TTS amplitude sync, and procedural harmonic fallback.
   - **Chamfered HUD** ([index.html](index.html), [hud.css](src/styles/hud.css), [main.ts](src/main.ts)): Pointer-pass-through grid with 45-degree `clip-path` panels, `[ LOCAL CORE ]` ↔ `[ CLOUD UPLINK ]` routing, voice/vision toggles, and a 600ms staggered boot sequence.

2. **Intelligence Core & Executive Command Center (`src/intelligence/`, `src/ui/`)**
   - **Identity, Memory & Reasoning** ([AegisIntelligenceCore.ts](src/intelligence/AegisIntelligenceCore.ts), [AegisIdentityCore.ts](src/intelligence/AegisIdentityCore.ts), [OwnerProfileService.ts](src/intelligence/OwnerProfileService.ts)): Structured owner profile, intent classification, context retrieval, conflict detection, and guardrail policy enforcement ([GuardrailPolicy.ts](src/intelligence/GuardrailPolicy.ts)).
   - **Executive Services**: Dedicated services for projects ([ExecutiveProjectService.ts](src/intelligence/ExecutiveProjectService.ts)), tasks ([ExecutiveTaskService.ts](src/intelligence/ExecutiveTaskService.ts)), goals ([ExecutiveGoalService.ts](src/intelligence/ExecutiveGoalService.ts)), decisions ([ExecutiveDecisionService.ts](src/intelligence/ExecutiveDecisionService.ts)), blockers ([ExecutiveBlockerService.ts](src/intelligence/ExecutiveBlockerService.ts)), priority recommendations ([PriorityRecommendationService.ts](src/intelligence/PriorityRecommendationService.ts)), and daily briefings ([ExecutiveBriefingService.ts](src/intelligence/ExecutiveBriefingService.ts)).
   - **Executive Dashboard** ([ExecutiveDashboard.ts](src/ui/ExecutiveDashboard.ts)): In-HUD command center for managing active projects, tasks, goals, decisions, blockers, and briefings.
   - **Multi-Backend Memory Persistence** ([AegisMemoryService.ts](src/intelligence/AegisMemoryService.ts)): `CloudApiMemoryAdapter` (authenticated cloud sync across devices), `IndexedDbMemoryAdapter` (browser offline cache), and `TauriSqliteMemoryAdapter` (desktop SQLite).

3. **Real-Time Voice, Gemini Live & Barge-In (`src/audio/`, `src/brain/`)**
   - **Voice Orchestration & Latency Diagnostics** ([VoiceOrchestrator.ts](src/audio/VoiceOrchestrator.ts), [VoiceLatencyTracker.ts](src/audio/VoiceLatencyTracker.ts)): State-managed listening/speaking transitions and stage-by-stage interruption latency tracking without logging secrets.
   - **Gemini Multimodal Live** ([GeminiLiveClient.ts](src/brain/GeminiLiveClient.ts), [GeminiLiveAudioEngine.ts](src/audio/GeminiLiveAudioEngine.ts)): Ephemeral-token WebSocket streaming, 3-of-4 sliding-window barge-in detection, stale-audio suppression, and non-interrupting `inputTranscription` context updates.
   - **Free Talkback Fallback** ([FreeTalkbackEngine.ts](src/audio/FreeTalkbackEngine.ts), [HuggingFaceBrain.ts](src/brain/HuggingFaceBrain.ts)): Cloud STT/TTS (`/api/stt`, `/api/tts`) with Web Speech API (`speechSynthesis`) fallback and optional on-demand `kokoro-js` local TTS (`"kokoro_local"` mode).

4. **Cloud-First Backend, Auth & Managed Storage (`server/`)**
   - **HTTP API & Static Server** ([server/index.ts](server/index.ts), [server/app.ts](server/app.ts)): Serves `dist/` and `/api/*` routes (`/api/health`, `/api/auth/*`, `/api/gemini-token`, `/api/brain`, `/api/memory`, `/api/memory/import`, `/api/audit`, `/api/research`, `/api/stt`, `/api/tts`).
   - **Authentication & CSRF Protection** ([server/auth.ts](server/auth.ts)): `HttpOnly; SameSite=Lax` HMAC-SHA256 session cookies (`Secure` in production/HTTPS), Supabase Auth token verification (`/auth/v1/user`), CORS origin enforcement, and `Sec-Fetch-Site: cross-site` rejection.
   - **Supabase Postgres + RLS** ([server/storage.ts](server/storage.ts), [server/schema.sql](server/schema.sql)): User-isolated `executive_memory` (`PRIMARY KEY (user_id, id)`) and `audit_logs` tables with Row-Level Security (`auth.uid() = user_id`), plus fail-closed production guards (`PRODUCTION_DB_UNCONFIGURED` / `PRODUCTION_AUTH_UNCONFIGURED`).
   - **Verified Web Research**: Optional `/api/research` via Tavily or Brave Search; snippets are sanitized and wrapped in `<untrusted_web_results>` with prompt-injection guard instructions.

5. **Optional Tauri v2 Desktop & Zero-Trust Windows Executor (`src-tauri/`)**
   - **Strict Allowlist & Native Executor** ([allowlist.rs](src-tauri/src/guardrail/allowlist.rs), [windows_os.rs](src-tauri/src/executor/windows_os.rs), [macros.rs](src-tauri/src/executor/macros.rs)): Typed `AegisAction` variants and sequential macros (`work mode`, `focus mode`, `system lockdown`).
   - **Hybrid Brain Router & SQLite** ([router.rs](src-tauri/src/brain/router.rs), [db.rs](src-tauri/src/storage/db.rs)): Local OS command routing and SQLite persistence.
   - **On-Demand Screen Vision & Tray Daemon** ([screen_capture.rs](src-tauri/src/vision/screen_capture.rs), [listener.rs](src-tauri/src/audio/listener.rs), [main.rs](src-tauri/src/main.rs)): `xcap` in-memory capture, `cpal` wake-word listener, and Windows system-tray menu.

---

## Getting Started

### Prerequisites
- **Node.js** (v22+ recommended for native TypeScript stripping on `server/index.ts` and `npm test`) & **npm**
- **Optional (Desktop Tauri build only):** **Rust** (`rustup`, `cargo`), **Visual Studio C++ Build Tools**, and **WebView2**

### Setup
1. Install dependencies:
   ```powershell
   npm install
   ```
2. Configure environment variables:
   ```powershell
   Copy-Item .env.example .env
   ```
   Fill in your server-side provider keys in `.env` (never prefix secrets with `VITE_`):
   - **LLM / Voice:** `GEMINI_API_KEY`, `GEMINI_LIVE_MODEL`, `GROQ_API_KEY`, `GROQ_CHAT_MODEL`, `OPENROUTER_API_KEY`, `HF_TOKEN`
   - **Cloud Auth & Supabase (required in production):** `AEGIS_REQUIRE_AUTH`, `AEGIS_AUTH_SECRET`, `AEGIS_ALLOWED_ORIGIN`, `SUPABASE_URL`, `SUPABASE_ANON_KEY`, `SUPABASE_SERVICE_ROLE_KEY`
   - **Optional Web Research:** `TAVILY_API_KEY` or `BRAVE_SEARCH_API_KEY`
3. For hosted **Supabase** persistence, run [server/schema.sql](server/schema.sql) in the Supabase SQL Editor.

### Running, Testing & Building
- **Development server (Vite + `/api/*` middleware):**
  ```powershell
  npm run dev
  ```
- **Run automated test suite (Executive, Intelligence, Barge-In, Cloud):**
  ```powershell
  npm test
  ```
- **Typecheck server (`tsconfig.server.json`):**
  ```powershell
  npm run typecheck:server
  ```
- **Production frontend build (`dist/`):**
  ```powershell
  npm run build
  ```
- **Start standalone production server (serves `dist/` + `/api/*`):**
  ```powershell
  npm start
  ```
- **Optional Tauri v2 desktop app:**
  ```powershell
  npm run tauri dev
  npm run tauri build
  ```

---

## Controls & Directives
- **Shortcuts:** `Alt+Space` (listen / interrupt TTS), `F11` (toggle fullscreen), click the 3D core (trigger listen / interrupt).
- **Local Commands (Desktop):** `status`, `open vscode`, `open terminal`, `open github`, `volume 40`, `mute`, `unmute`, `lock`.
- **Macros (Desktop):** `work mode`, `focus mode`, `system lockdown`.
- **Vision (Desktop):** `analyze my screen` or click `[ ANALYZE SCREEN ]`.
- **Audit & Memory:** `audit`, `clear memory`.

use crate::audio::synthesizer::play_ack_chime;
use crate::audio::{emit_voice_state, AcousticEngineState};
use crate::brain::router::process_directive;
use crate::guardrail::allowlist::AllowlistConfig;
use crate::storage::db::AegisDb;
use cpal::traits::{DeviceTrait, HostTrait, StreamTrait};
use serde::Serialize;
use std::collections::VecDeque;
use std::path::Path;
use std::sync::atomic::Ordering;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tauri::{AppHandle, Emitter, Manager};

const TARGET_SAMPLE_RATE: usize = 16_000;
const STANDBY_WINDOW_SAMPLES: usize = TARGET_SAMPLE_RATE * 3 / 2; // 1.5s
const MAX_CAPTURE_SAMPLES: usize = TARGET_SAMPLE_RATE * 10; // 10s cap
const SILENCE_HANGOVER_MS: u64 = 900;
const VAD_RMS_THRESHOLD: f32 = 0.018;

#[derive(Clone, Serialize)]
pub struct VoiceTranscriptEvent {
    pub text: String,
}

#[derive(Clone, Serialize)]
pub struct AudioSetupStatusEvent {
    pub message: String,
}

pub trait SpeechTranscriber: Send + Sync {
    fn transcribe(&self, pcm_16khz: &[f32]) -> Result<String, String>;
    fn is_ready(&self) -> bool;
    fn supports_wake_polling(&self) -> bool {
        false
    }
}

struct FallbackTranscriber;

impl SpeechTranscriber for FallbackTranscriber {
    fn transcribe(&self, _pcm_16khz: &[f32]) -> Result<String, String> {
        Ok(String::new())
    }

    fn is_ready(&self) -> bool {
        false
    }
}

#[cfg(feature = "local-whisper")]
struct WhisperTranscriber {
    ctx: whisper_rs::WhisperContext,
}

#[cfg(feature = "local-whisper")]
impl WhisperTranscriber {
    fn load(model_path: &Path) -> Result<Self, String> {
        let params = whisper_rs::WhisperContextParameters::default();
        let ctx = whisper_rs::WhisperContext::new_with_params(
            model_path.to_str().unwrap_or_default(),
            params,
        )
        .map_err(|e| format!("Failed to load Whisper model: {:?}", e))?;
        Ok(Self { ctx })
    }
}

#[cfg(feature = "local-whisper")]
impl SpeechTranscriber for WhisperTranscriber {
    fn transcribe(&self, pcm_16khz: &[f32]) -> Result<String, String> {
        let mut state = self
            .ctx
            .create_state()
            .map_err(|e| format!("Whisper state error: {:?}", e))?;
        let mut params = whisper_rs::FullParams::new(whisper_rs::SamplingStrategy::Greedy {
            best_of: 1,
        });
        params.set_language(Some("en"));
        params.set_print_special(false);
        params.set_print_progress(false);
        params.set_print_realtime(false);
        params.set_print_timestamps(false);

        state
            .full(params, pcm_16khz)
            .map_err(|e| format!("Whisper inference failed: {:?}", e))?;

        let num_segments = state.full_n_segments().unwrap_or(0);
        let mut out = String::new();
        for i in 0..num_segments {
            if let Ok(seg) = state.full_get_segment_text(i) {
                out.push_str(&seg);
                out.push(' ');
            }
        }
        Ok(out.trim().to_string())
    }

    fn is_ready(&self) -> bool {
        true
    }

    fn supports_wake_polling(&self) -> bool {
        true
    }
}

struct GroqWhisperTranscriber {
    api_key: String,
}

fn encode_pcm16_wav(pcm_16khz: &[f32]) -> Vec<u8> {
    let data_len = (pcm_16khz.len() * 2) as u32;
    let file_len = 36 + data_len;
    let mut wav = Vec::with_capacity(44 + data_len as usize);
    wav.extend_from_slice(b"RIFF");
    wav.extend_from_slice(&file_len.to_le_bytes());
    wav.extend_from_slice(b"WAVE");
    wav.extend_from_slice(b"fmt ");
    wav.extend_from_slice(&16u32.to_le_bytes()); // PCM chunk size
    wav.extend_from_slice(&1u16.to_le_bytes()); // PCM format
    wav.extend_from_slice(&1u16.to_le_bytes()); // Mono
    wav.extend_from_slice(&(TARGET_SAMPLE_RATE as u32).to_le_bytes());
    wav.extend_from_slice(&((TARGET_SAMPLE_RATE * 2) as u32).to_le_bytes());
    wav.extend_from_slice(&2u16.to_le_bytes()); // Block align
    wav.extend_from_slice(&16u16.to_le_bytes()); // Bits per sample
    wav.extend_from_slice(b"data");
    wav.extend_from_slice(&data_len.to_le_bytes());
    for &sample in pcm_16khz {
        let clamped = sample.clamp(-1.0, 1.0);
        let i16_sample = (clamped * i16::MAX as f32) as i16;
        wav.extend_from_slice(&i16_sample.to_le_bytes());
    }
    wav
}

impl SpeechTranscriber for GroqWhisperTranscriber {
    fn transcribe(&self, pcm_16khz: &[f32]) -> Result<String, String> {
        let wav_bytes = encode_pcm16_wav(pcm_16khz);
        let boundary = "----AegisGroqWhisperBoundary7f9a";
        let mut body = Vec::with_capacity(wav_bytes.len() + 512);

        body.extend_from_slice(format!("--{}\r\n", boundary).as_bytes());
        body.extend_from_slice(
            b"Content-Disposition: form-data; name=\"model\"\r\n\r\nwhisper-large-v3-turbo\r\n",
        );
        body.extend_from_slice(format!("--{}\r\n", boundary).as_bytes());
        body.extend_from_slice(
            b"Content-Disposition: form-data; name=\"response_format\"\r\n\r\njson\r\n",
        );
        body.extend_from_slice(format!("--{}\r\n", boundary).as_bytes());
        body.extend_from_slice(
            b"Content-Disposition: form-data; name=\"file\"; filename=\"speech.wav\"\r\nContent-Type: audio/wav\r\n\r\n",
        );
        body.extend_from_slice(&wav_bytes);
        body.extend_from_slice(format!("\r\n--{}--\r\n", boundary).as_bytes());

        let api_key = self.api_key.clone();
        let content_type = format!("multipart/form-data; boundary={}", boundary);

        tauri::async_runtime::block_on(async move {
            let client = reqwest::Client::builder()
                .timeout(Duration::from_secs(15))
                .build()
                .map_err(|e| format!("STT HTTP client error: {}", e))?;

            let resp = client
                .post("https://api.groq.com/openai/v1/audio/transcriptions")
                .bearer_auth(api_key.trim())
                .header("Content-Type", content_type)
                .body(body)
                .send()
                .await
                .map_err(|e| format!("Groq STT request failed: {}", e))?;

            if !resp.status().is_success() {
                let status = resp.status();
                let err_text = resp.text().await.unwrap_or_default();
                return Err(format!("Groq STT error ({}): {}", status, err_text));
            }

            let json: serde_json::Value = resp
                .json()
                .await
                .map_err(|e| format!("Groq STT JSON error: {}", e))?;
            Ok(json
                .get("text")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .trim()
                .to_string())
        })
    }

    fn is_ready(&self) -> bool {
        true
    }
}

pub fn create_transcriber() -> (Box<dyn SpeechTranscriber>, String) {
    let candidates = ["models/ggml-tiny.en.bin", "models/ggml-base.en.bin"];
    let found = candidates.iter().map(Path::new).find(|p| p.exists());

    #[cfg(feature = "local-whisper")]
    {
        if let Some(model_path) = found {
            match WhisperTranscriber::load(model_path) {
                Ok(w) => {
                    return (
                        Box::new(w),
                        format!(
                            "VOICE.STT ONLINE // LOADED LOCAL WHISPER WEIGHTS ({}).",
                            model_path.display()
                        ),
                    );
                }
                Err(err) => {
                    return (
                        Box::new(FallbackTranscriber),
                        format!("VOICE.STT FALLBACK // {} — USE ALT+SPACE OR TEXT CONSOLE.", err),
                    );
                }
            }
        }
        return (
            Box::new(FallbackTranscriber),
            "VOICE.STT STANDBY // MODELS/GGML-TINY.EN.BIN NOT FOUND — FALLBACK MODE ACTIVE.".to_string(),
        );
    }

    #[cfg(not(feature = "local-whisper"))]
    {
        if let Ok(groq_key) = std::env::var("GROQ_API_KEY") {
            if !groq_key.trim().is_empty() {
                return (
                    Box::new(GroqWhisperTranscriber {
                        api_key: groq_key,
                    }),
                    "VOICE.STT ONLINE // GROQ WHISPER-LARGE-V3-TURBO FALLBACK ACTIVE (ALT+SPACE OR CORE CLICK).".to_string(),
                );
            }
        }
        let note = if let Some(p) = found {
            format!(
                "VOICE.STT STANDBY // WEIGHTS FOUND AT {} (BUILD WITH --FEATURES LOCAL-WHISPER OR SET GROQ_API_KEY).",
                p.display()
            )
        } else {
            "VOICE.STT STANDBY // SET GROQ_API_KEY IN .ENV OR BUILD WITH --FEATURES LOCAL-WHISPER.".to_string()
        };
        (Box::new(FallbackTranscriber), note)
    }
}

fn emit_transcript(app: &AppHandle, text: &str) {
    let payload = VoiceTranscriptEvent {
        text: text.to_string(),
    };
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.emit("aegis-transcript", &payload);
    } else {
        let _ = app.emit("aegis-transcript", &payload);
    }
}

fn emit_setup_status(app: &AppHandle, message: &str) {
    let payload = AudioSetupStatusEvent {
        message: message.to_string(),
    };
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.emit("aegis-audio-status", &payload);
    } else {
        let _ = app.emit("aegis-audio-status", &payload);
    }
}

fn compute_rms_and_zcr(samples: &[f32]) -> (f32, f32) {
    if samples.is_empty() {
        return (0.0, 0.0);
    }
    let mut sum_sq = 0.0f32;
    let mut zero_crossings = 0usize;
    let mut prev = samples[0];

    for &s in samples {
        sum_sq += s * s;
        if (s >= 0.0 && prev < 0.0) || (s < 0.0 && prev >= 0.0) {
            zero_crossings += 1;
        }
        prev = s;
    }

    let rms = (sum_sq / samples.len() as f32).sqrt();
    let zcr = zero_crossings as f32 / samples.len() as f32;
    (rms, zcr)
}

fn matches_wake_word(transcript: &str) -> Option<String> {
    let lower = transcript.to_lowercase();
    let wake_variants = ["hey aegis", "aegis", "ages", "eyegis"];
    for w in wake_variants {
        if let Some(idx) = lower.find(w) {
            let remainder = lower[idx + w.len()..]
                .trim_matches(|c: char| !c.is_alphanumeric() && !c.is_whitespace())
                .trim()
                .to_string();
            return Some(remainder);
        }
    }
    None
}

/// Starts the background cpal 16kHz VAD & wake-word listener thread.
pub fn start_voice_listener(
    app: AppHandle,
    acoustic_state: Arc<AcousticEngineState>,
    brain_mode: Arc<Mutex<String>>,
    allowlist: Arc<Mutex<AllowlistConfig>>,
    db: AegisDb,
) {
    std::thread::spawn(move || {
        let (transcriber, status_msg) = create_transcriber();
        emit_setup_status(&app, &status_msg);

        let host = cpal::default_host();
        let Some(device) = host.default_input_device() else {
            emit_setup_status(
                &app,
                "VOICE.MIC UNAVAILABLE // NO DEFAULT INPUT DEVICE DETECTED.",
            );
            return;
        };

        let Ok(supported_cfg) = device.default_input_config() else {
            emit_setup_status(
                &app,
                "VOICE.MIC UNAVAILABLE // FAILED TO QUERY INPUT STREAM CONFIG.",
            );
            return;
        };

        let hw_rate = supported_cfg.sample_rate().0 as usize;
        let hw_channels = supported_cfg.channels() as usize;
        let ring = Arc::new(Mutex::new(VecDeque::<f32>::with_capacity(
            TARGET_SAMPLE_RATE * 12,
        )));
        let ring_writer = Arc::clone(&ring);

        let stream_res = device.build_input_stream(
            &supported_cfg.into(),
            move |data: &[f32], _| {
                if hw_channels == 0 || hw_rate == 0 {
                    return;
                }
                let step = (hw_rate as f32 / TARGET_SAMPLE_RATE as f32).max(1.0);
                let mut mono_resampled = Vec::with_capacity(data.len() / hw_channels + 1);
                let mut pos = 0.0f32;
                let frame_count = data.len() / hw_channels;

                while (pos as usize) < frame_count {
                    let frame_idx = pos as usize;
                    let mut sum = 0.0f32;
                    for ch in 0..hw_channels {
                        sum += data[frame_idx * hw_channels + ch];
                    }
                    mono_resampled.push(sum / hw_channels as f32);
                    pos += step;
                }

                if let Ok(mut buf) = ring_writer.lock() {
                    for s in mono_resampled {
                        if buf.len() >= TARGET_SAMPLE_RATE * 12 {
                            buf.pop_front();
                        }
                        buf.push_back(s);
                    }
                }
            },
            |_| {},
            None,
        );

        let Ok(stream) = stream_res else {
            emit_setup_status(&app, "VOICE.MIC STREAM FAILED TO INITIALIZE.");
            return;
        };

        if stream.play().is_err() {
            emit_setup_status(&app, "VOICE.MIC STREAM FAILED TO START.");
            return;
        }

        let mut last_wake_check = Instant::now();

        loop {
            std::thread::sleep(Duration::from_millis(60));

            // Half-duplex guard: never listen while A.E.G.I.S. is speaking or mic is disarmed
            if !acoustic_state.is_mic_armed() || acoustic_state.is_speaking() {
                if let Ok(mut buf) = ring.lock() {
                    buf.clear();
                }
                continue;
            }

            let manual = acoustic_state.manual_trigger.swap(false, Ordering::Relaxed);

            // Stage A: Standby wake-word check every 450ms when speech energy is detected
            let mut enter_capture = manual;
            if !enter_capture && transcriber.supports_wake_polling() && last_wake_check.elapsed() >= Duration::from_millis(450) {
                last_wake_check = Instant::now();
                let window: Vec<f32> = ring
                    .lock()
                    .map(|buf| {
                        let start = buf.len().saturating_sub(STANDBY_WINDOW_SAMPLES);
                        buf.iter().skip(start).copied().collect()
                    })
                    .unwrap_or_default();

                let (rms, zcr) = compute_rms_and_zcr(&window);
                if rms > VAD_RMS_THRESHOLD && zcr > 0.02 && zcr < 0.45 {
                    if let Ok(text) = transcriber.transcribe(&window) {
                        if let Some(inline_cmd) = matches_wake_word(&text) {
                            if !inline_cmd.is_empty() && inline_cmd.split_whitespace().count() >= 2 {
                                play_ack_chime();
                                emit_transcript(&app, &inline_cmd);
                                dispatch_voice_command(&inline_cmd, &app, &acoustic_state, &brain_mode, &allowlist, &db);
                                continue;
                            }
                            enter_capture = true;
                        }
                    }
                }
            }

            if !enter_capture {
                continue;
            }

            if !transcriber.is_ready() {
                emit_setup_status(
                    &app,
                    "NATIVE WHISPER DISABLED // USE TALKBACK IN HUD OR REBUILD WITH --features local-whisper.",
                );
                let mode_now = brain_mode
                    .lock()
                    .map(|g| g.clone())
                    .unwrap_or_else(|_| "LOCAL_CORE".to_string());
                acoustic_state.set_state("IDLE");
                emit_voice_state(&app, "IDLE", &mode_now);
                continue;
            }

            // Stage B: Command Capture with 900ms silence hangover (10s max cap)
            let mode_now = brain_mode
                .lock()
                .map(|g| g.clone())
                .unwrap_or_else(|_| "LOCAL_CORE".to_string());

            acoustic_state.set_state("LISTENING");
            emit_voice_state(&app, "LISTENING", &mode_now);
            play_ack_chime();

            if let Ok(mut buf) = ring.lock() {
                buf.clear();
            }

            let mut captured = Vec::<f32>::with_capacity(MAX_CAPTURE_SAMPLES);
            let capture_start = Instant::now();
            let mut last_voice = Instant::now();

            while capture_start.elapsed() < Duration::from_secs(10) {
                std::thread::sleep(Duration::from_millis(80));
                if acoustic_state.is_speaking() || !acoustic_state.is_mic_armed() {
                    break;
                }

                let chunk: Vec<f32> = ring
                    .lock()
                    .map(|mut buf| buf.drain(..).collect())
                    .unwrap_or_default();

                if !chunk.is_empty() {
                    let (rms, _) = compute_rms_and_zcr(&chunk);
                    if rms > VAD_RMS_THRESHOLD {
                        last_voice = Instant::now();
                    }
                    let remaining = MAX_CAPTURE_SAMPLES.saturating_sub(captured.len());
                    captured.extend(chunk.into_iter().take(remaining));
                }

                if captured.len() >= MAX_CAPTURE_SAMPLES {
                    break;
                }
                if capture_start.elapsed() > Duration::from_millis(900)
                    && last_voice.elapsed() >= Duration::from_millis(SILENCE_HANGOVER_MS)
                {
                    break;
                }
            }

            acoustic_state.set_state("IDLE");
            emit_voice_state(&app, "IDLE", &mode_now);

            if transcriber.is_ready() && captured.len() > TARGET_SAMPLE_RATE / 3 {
                if let Ok(text) = transcriber.transcribe(&captured) {
                    let cleaned = text.trim();
                    if !cleaned.is_empty() {
                        emit_transcript(&app, cleaned);
                        dispatch_voice_command(cleaned, &app, &acoustic_state, &brain_mode, &allowlist, &db);
                    }
                }
            }
        }
    });
}

fn dispatch_voice_command(
    directive: &str,
    app: &AppHandle,
    acoustic_state: &Arc<AcousticEngineState>,
    brain_mode: &Arc<Mutex<String>>,
    allowlist: &Arc<Mutex<AllowlistConfig>>,
    db: &AegisDb,
) {
    let app_clone = app.clone();
    let state_clone = Arc::clone(acoustic_state);
    let db_clone = db.clone();
    let mode_now = brain_mode
        .lock()
        .map(|g| g.clone())
        .unwrap_or_else(|_| "LOCAL_CORE".to_string());
    let allowlist_now = allowlist
        .lock()
        .map(|g| g.clone())
        .unwrap_or_default();
    let cmd = directive.to_string();

    tauri::async_runtime::spawn(async move {
        let _ = process_directive(cmd, &app_clone, &mode_now, &allowlist_now, &state_clone, &db_clone, false).await;
    });
}

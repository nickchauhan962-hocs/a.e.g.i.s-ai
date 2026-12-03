use crate::audio::{emit_voice_state, AcousticEngineState};
use rodio::source::{SineWave, Source};
use rodio::{Decoder, OutputStream, Sink};
use serde::Serialize;
use std::fs::{self, File};
use std::io::{BufReader, Write};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::atomic::Ordering;
use std::sync::Arc;
use std::time::{Duration, Instant};
use tauri::{AppHandle, Emitter, Manager};

#[cfg(windows)]
use std::os::windows::process::CommandExt;

#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

#[derive(Clone, Serialize)]
pub struct TtsAmplitudeEvent {
    pub amplitude: f32,
}

#[derive(Clone, Serialize)]
pub struct TtsFallbackEvent {
    pub text: String,
}

/// Strip markdown symbols and tactical bracket tags so spoken responses sound natural.
pub fn clean_spoken_text(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len());
    let mut in_brackets = false;

    for ch in raw.chars() {
        if ch == '[' {
            in_brackets = true;
            continue;
        }
        if ch == ']' {
            in_brackets = false;
            continue;
        }
        if in_brackets {
            continue;
        }
        if matches!(ch, '*' | '#' | '`') {
            continue;
        }
        out.push(ch);
    }

    out.replace("//", ",")
        .replace(">>", "")
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
}

/// Play a subtle dual-tone sci-fi confirmation chime via rodio.
pub fn play_ack_chime() {
    std::thread::spawn(|| {
        let Ok((_stream, handle)) = OutputStream::try_default() else {
            return;
        };
        let Ok(sink) = Sink::try_new(&handle) else {
            return;
        };
        let tone1 = SineWave::new(880.0)
            .take_duration(Duration::from_millis(75))
            .amplify(0.14);
        let tone2 = SineWave::new(1318.5)
            .take_duration(Duration::from_millis(110))
            .amplify(0.16);
        sink.append(tone1);
        sink.append(tone2);
        sink.sleep_until_end();
    });
}

fn find_piper_binary_and_model() -> Option<(PathBuf, PathBuf)> {
    let piper_exe = Path::new("bin/piper/piper.exe");
    if !piper_exe.exists() {
        return None;
    }
    let dir = Path::new("bin/piper");
    let entries = fs::read_dir(dir).ok()?;
    for entry in entries.flatten() {
        let path = entry.path();
        if path.extension().and_then(|e| e.to_str()) == Some("onnx") {
            return Some((piper_exe.to_path_buf(), path));
        }
    }
    None
}

fn synthesize_with_piper(
    piper_exe: &Path,
    model_path: &Path,
    text: &str,
    wav_out: &Path,
) -> Result<(), String> {
    let mut cmd = Command::new(piper_exe);
    cmd.arg("--model")
        .arg(model_path)
        .arg("--output_file")
        .arg(wav_out)
        .stdin(Stdio::piped())
        .stdout(Stdio::null())
        .stderr(Stdio::null());

    #[cfg(windows)]
    cmd.creation_flags(CREATE_NO_WINDOW);

    let mut child = cmd
        .spawn()
        .map_err(|e| format!("Failed to spawn piper.exe: {}", e))?;

    if let Some(mut stdin) = child.stdin.take() {
        let _ = stdin.write_all(text.as_bytes());
    }

    let status = child
        .wait()
        .map_err(|e| format!("piper.exe wait failed: {}", e))?;
    if !status.success() {
        return Err("piper.exe exited with non-zero status".to_string());
    }
    Ok(())
}

fn emit_amplitude(app: &AppHandle, amplitude: f32) {
    let payload = TtsAmplitudeEvent {
        amplitude: amplitude.clamp(0.0, 1.0),
    };
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.emit("aegis-tts-amplitude", &payload);
    } else {
        let _ = app.emit("aegis-tts-amplitude", &payload);
    }
}

/// Speak a response asynchronously on a background thread with half-duplex guard and 30Hz amplitude streaming.
pub fn speak_response(
    raw_text: String,
    app: AppHandle,
    acoustic_state: Arc<AcousticEngineState>,
    brain_mode: String,
) {
    if !acoustic_state.is_voice_enabled() {
        return;
    }

    let cleaned = clean_spoken_text(&raw_text);
    if cleaned.is_empty() {
        return;
    }

    std::thread::spawn(move || {
        acoustic_state.interrupt_tts.store(false, Ordering::Relaxed);
        acoustic_state.set_state("SPEAKING");
        emit_voice_state(&app, "SPEAKING", &brain_mode);

        if let Some((piper_exe, model_path)) = find_piper_binary_and_model() {
            let wav_path = std::env::temp_dir().join("aegis_tts_out.wav");
            if synthesize_with_piper(&piper_exe, &model_path, &cleaned, &wav_path).is_ok() {
                play_wav_with_amplitude(&wav_path, &app, &acoustic_state);
                let _ = fs::remove_file(&wav_path);
                acoustic_state.set_state("IDLE");
                emit_amplitude(&app, 0.0);
                emit_voice_state(&app, "IDLE", &brain_mode);
                return;
            }
        }

        // Graceful fallback: emit text to Web Speech API in WebView2 and stream 30Hz speech envelope
        let fallback_payload = TtsFallbackEvent {
            text: cleaned.clone(),
        };
        if let Some(window) = app.get_webview_window("main") {
            let _ = window.emit("aegis-tts-fallback", &fallback_payload);
        } else {
            let _ = app.emit("aegis-tts-fallback", &fallback_payload);
        }

        let word_count = cleaned.split_whitespace().count().max(1);
        let est_ms = ((word_count as u64) * 340).clamp(1100, 9000);
        let start = Instant::now();

        while start.elapsed() < Duration::from_millis(est_ms) {
            if acoustic_state.interrupt_tts.load(Ordering::Relaxed) {
                break;
            }
            let t = start.elapsed().as_secs_f32();
            let env = (0.45 + 0.35 * (t * 11.0).sin().abs() + 0.15 * (t * 23.0).cos()).clamp(0.1, 0.95);
            emit_amplitude(&app, env);
            std::thread::sleep(Duration::from_millis(33)); // ~30Hz
        }

        emit_amplitude(&app, 0.0);
        acoustic_state.set_state("IDLE");
        emit_voice_state(&app, "IDLE", &brain_mode);
    });
}

fn play_wav_with_amplitude(
    wav_path: &Path,
    app: &AppHandle,
    acoustic_state: &Arc<AcousticEngineState>,
) {
    let Ok(file) = File::open(wav_path) else {
        return;
    };
    let Ok(source) = Decoder::new(BufReader::new(file)) else {
        return;
    };
    let Ok((_stream, handle)) = OutputStream::try_default() else {
        return;
    };
    let Ok(sink) = Sink::try_new(&handle) else {
        return;
    };

    sink.append(source);

    let start = Instant::now();
    while !sink.empty() {
        if acoustic_state.interrupt_tts.load(Ordering::Relaxed) {
            sink.stop();
            break;
        }
        let t = start.elapsed().as_secs_f32();
        let amp = (0.42 + 0.42 * (t * 13.0).sin().abs()).clamp(0.1, 0.95);
        emit_amplitude(app, amp);
        std::thread::sleep(Duration::from_millis(33)); // ~30Hz
    }
}

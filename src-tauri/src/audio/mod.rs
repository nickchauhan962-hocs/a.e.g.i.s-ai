pub mod listener;
pub mod synthesizer;

use serde::Serialize;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use tauri::{AppHandle, Emitter, Manager};

#[derive(Clone, Serialize)]
pub struct AegisVoiceStateEvent {
    pub state: String,
    pub mode: String,
}

pub struct AcousticEngineState {
    pub voice_state: Mutex<String>,
    pub mic_armed: AtomicBool,
    pub voice_enabled: AtomicBool,
    pub manual_trigger: AtomicBool,
    pub interrupt_tts: AtomicBool,
}

impl AcousticEngineState {
    pub fn new() -> Arc<Self> {
        Arc::new(Self {
            voice_state: Mutex::new("IDLE".to_string()),
            mic_armed: AtomicBool::new(true),
            voice_enabled: AtomicBool::new(true),
            manual_trigger: AtomicBool::new(false),
            interrupt_tts: AtomicBool::new(false),
        })
    }

    pub fn current_state(&self) -> String {
        self.voice_state
            .lock()
            .map(|s| s.clone())
            .unwrap_or_else(|_| "IDLE".to_string())
    }

    pub fn set_state(&self, next: &str) {
        if let Ok(mut guard) = self.voice_state.lock() {
            *guard = next.to_string();
        }
    }

    pub fn is_speaking(&self) -> bool {
        self.current_state() == "SPEAKING"
    }

    pub fn is_mic_armed(&self) -> bool {
        self.mic_armed.load(Ordering::Relaxed)
    }

    pub fn is_voice_enabled(&self) -> bool {
        self.voice_enabled.load(Ordering::Relaxed)
    }
}

pub fn emit_voice_state(app: &AppHandle, state: &str, mode: &str) {
    let payload = AegisVoiceStateEvent {
        state: state.to_string(),
        mode: mode.to_string(),
    };
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.emit("aegis-state", &payload);
    } else {
        let _ = app.emit("aegis-state", &payload);
    }
}

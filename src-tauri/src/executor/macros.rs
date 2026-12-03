use crate::audio::synthesizer::speak_response;
use crate::audio::AcousticEngineState;
use crate::executor::windows_os::{execute_action, AegisAction};
use crate::guardrail::allowlist::{AllowlistConfig, MacroDefinition, MacroStep};
use serde::Serialize;
use std::sync::Arc;
use std::time::Duration;
use tauri::{AppHandle, Emitter, Manager};

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MacroProgressEvent {
    pub macro_name: String,
    pub current_step: usize,
    pub total_steps: usize,
    pub step_label: String,
}

fn emit_macro_progress(
    app: &AppHandle,
    macro_name: &str,
    current_step: usize,
    total_steps: usize,
    step_label: &str,
) {
    let payload = MacroProgressEvent {
        macro_name: macro_name.to_string(),
        current_step,
        total_steps,
        step_label: step_label.to_string(),
    };
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.emit("aegis-macro-progress", &payload);
    } else {
        let _ = app.emit("aegis-macro-progress", &payload);
    }
}

/// Validate a single macro step against AllowlistConfig BEFORE execution.
pub fn validate_macro_step(step: &MacroStep, allowlist: &AllowlistConfig) -> Result<(), String> {
    match step {
        MacroStep::LaunchApp { alias } => {
            if allowlist.resolve_app(alias).is_none() {
                return Err(format!(
                    "MACRO_ABORTED_BY_GUARDRAIL: Unapproved app alias '{}'.",
                    alias
                ));
            }
        }
        MacroStep::OpenApprovedUrl { alias } => {
            let Some(url) = allowlist.resolve_url(alias) else {
                return Err(format!(
                    "MACRO_ABORTED_BY_GUARDRAIL: Unapproved URL alias '{}'.",
                    alias
                ));
            };
            if !url.starts_with("https://") && !url.starts_with("http://") {
                return Err(format!(
                    "MACRO_ABORTED_BY_GUARDRAIL: Unsafe URL scheme for '{}'.",
                    alias
                ));
            }
        }
        MacroStep::SetSystemVolume { .. } | MacroStep::ToggleMute { .. } => {
            if !allowlist.system_controls_enabled.media_volume {
                return Err(
                    "MACRO_ABORTED_BY_GUARDRAIL: media_volume control is disabled.".to_string(),
                );
            }
        }
        MacroStep::LockWorkstation => {
            if !allowlist.system_controls_enabled.lock_workstation {
                return Err(
                    "MACRO_ABORTED_BY_GUARDRAIL: lock_workstation control is disabled.".to_string(),
                );
            }
        }
        MacroStep::DelayMs { ms } => {
            if *ms > 15_000 {
                return Err(
                    "MACRO_ABORTED_BY_GUARDRAIL: DelayMs exceeds 15000ms safety cap.".to_string(),
                );
            }
        }
        MacroStep::SpeakStatus { text } => {
            if let Some(kw) = allowlist.check_blocked_keyword(text) {
                return Err(format!(
                    "MACRO_ABORTED_BY_GUARDRAIL: Blocked keyword '{}' in SpeakStatus.",
                    kw
                ));
            }
        }
    }
    Ok(())
}

fn describe_step(step: &MacroStep) -> String {
    match step {
        MacroStep::LaunchApp { alias } => format!("LAUNCH {}", alias.to_uppercase()),
        MacroStep::OpenApprovedUrl { alias } => format!("OPEN URL {}", alias.to_uppercase()),
        MacroStep::SetSystemVolume { level_percent } => format!("VOLUME {}%", level_percent),
        MacroStep::ToggleMute { mute } => {
            if *mute {
                "MUTE AUDIO".to_string()
            } else {
                "UNMUTE AUDIO".to_string()
            }
        }
        MacroStep::LockWorkstation => "LOCK WORKSTATION".to_string(),
        MacroStep::DelayMs { ms } => format!("DELAY {}MS", ms),
        MacroStep::SpeakStatus { .. } => "SPEAK STATUS".to_string(),
    }
}

/// Execute a validated multi-step macro sequentially, enforcing per-step allowlist checks.
pub async fn execute_macro(
    macro_def: &MacroDefinition,
    allowlist: &AllowlistConfig,
    app: &AppHandle,
    acoustic_state: &Arc<AcousticEngineState>,
    current_mode: &str,
) -> Result<String, String> {
    let total = macro_def.steps.len();

    // Pre-validate every step before executing any step
    for step in &macro_def.steps {
        validate_macro_step(step, allowlist)?;
    }

    let mut last_spoken: Option<String> = None;

    for (idx, step) in macro_def.steps.iter().enumerate() {
        validate_macro_step(step, allowlist)?;
        let step_num = idx + 1;
        let label = describe_step(step);
        emit_macro_progress(app, &macro_def.name, step_num, total, &label);

        match step {
            MacroStep::LaunchApp { alias } => {
                let action = AegisAction::LaunchApp {
                    alias: alias.clone(),
                };
                let cfg = allowlist.clone();
                tokio::task::spawn_blocking(move || execute_action(&action, &cfg))
                    .await
                    .map_err(|e| format!("Macro step task panicked: {}", e))??;
            }
            MacroStep::OpenApprovedUrl { alias } => {
                let action = AegisAction::OpenApprovedUrl {
                    alias: alias.clone(),
                };
                let cfg = allowlist.clone();
                tokio::task::spawn_blocking(move || execute_action(&action, &cfg))
                    .await
                    .map_err(|e| format!("Macro step task panicked: {}", e))??;
            }
            MacroStep::SetSystemVolume { level_percent } => {
                let action = AegisAction::SetSystemVolume {
                    level_percent: *level_percent,
                };
                let cfg = allowlist.clone();
                tokio::task::spawn_blocking(move || execute_action(&action, &cfg))
                    .await
                    .map_err(|e| format!("Macro step task panicked: {}", e))??;
            }
            MacroStep::ToggleMute { mute } => {
                let action = AegisAction::MuteSystemAudio { muted: *mute };
                let cfg = allowlist.clone();
                tokio::task::spawn_blocking(move || execute_action(&action, &cfg))
                    .await
                    .map_err(|e| format!("Macro step task panicked: {}", e))??;
            }
            MacroStep::LockWorkstation => {
                let action = AegisAction::LockWorkstation;
                let cfg = allowlist.clone();
                tokio::task::spawn_blocking(move || execute_action(&action, &cfg))
                    .await
                    .map_err(|e| format!("Macro step task panicked: {}", e))??;
            }
            MacroStep::DelayMs { ms } => {
                tokio::time::sleep(Duration::from_millis(*ms)).await;
            }
            MacroStep::SpeakStatus { text } => {
                last_spoken = Some(text.clone());
                speak_response(
                    text.clone(),
                    app.clone(),
                    Arc::clone(acoustic_state),
                    current_mode.to_string(),
                );
            }
        }
    }

    Ok(last_spoken.unwrap_or_else(|| {
        format!(
            "MACRO '{}' COMPLETED ({} STEPS VERIFIED).",
            macro_def.name.to_uppercase(),
            total
        )
    }))
}

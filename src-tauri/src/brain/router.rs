use crate::audio::synthesizer::{play_ack_chime, speak_response};
use crate::audio::{emit_voice_state, AcousticEngineState};
use crate::executor::macros::execute_macro;
use crate::executor::windows_os::{execute_action, AegisAction};
use crate::guardrail::allowlist::{AllowlistConfig, MacroDefinition};
use crate::storage::db::{AegisDb, ConversationTurn};
use crate::vision::screen_capture::{
    capture_screen_guarded, get_foreground_window_title, CaptureMode, VisionError,
};
use reqwest::Client;
use serde::{Deserialize, Serialize};
use std::env;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use tauri::{AppHandle, Emitter, Manager};

#[derive(Clone, Serialize)]
pub struct AegisExecutionEvent {
    pub stage: String,
    pub mode: String,
    pub action: String,
    pub message: String,
    pub timestamp_ms: u64,
}

#[derive(Clone, Serialize)]
pub struct DirectiveResult {
    pub allowed: bool,
    pub mode: String,
    pub action: String,
    pub message: String,
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

pub fn emit_execution(app: &AppHandle, stage: &str, mode: &str, action: &str, message: &str) {
    let payload = AegisExecutionEvent {
        stage: stage.to_string(),
        mode: mode.to_string(),
        action: action.to_string(),
        message: message.to_string(),
        timestamp_ms: now_ms(),
    };
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.emit("aegis-execution", &payload);
    } else {
        let _ = app.emit("aegis-execution", &payload);
    }
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct VisionScanEvent {
    pub window_title: String,
}

fn emit_vision_scan(app: &AppHandle, window_title: &str) {
    let payload = VisionScanEvent {
        window_title: window_title.to_string(),
    };
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.emit("aegis-vision-scan", &payload);
    } else {
        let _ = app.emit("aegis-vision-scan", &payload);
    }
}

fn is_vision_intent(input: &str) -> bool {
    let lower = input.to_lowercase();
    let triggers = [
        "analyze my screen",
        "look at my screen",
        "read my screen",
        "what's on my screen",
        "whats on my screen",
        "inspect window",
        "debug this screen",
        "summarize this window",
        "analyze screen",
    ];
    triggers.iter().any(|t| lower.contains(t))
}

pub async fn process_directive(
    directive: String,
    app: &AppHandle,
    current_mode: &str,
    allowlist_snapshot: &AllowlistConfig,
    acoustic_state: &Arc<AcousticEngineState>,
    db: &AegisDb,
    include_screen: bool,
) -> Result<DirectiveResult, String> {
    emit_execution(
        app,
        "STARTED",
        current_mode,
        "ROUTING",
        &format!("EVALUATING DIRECTIVE: {}", directive.trim()),
    );

    let mut spoke_already = false;

    let (result, route_tier, audit_status) =
        match route_directive(&directive, current_mode, allowlist_snapshot, include_screen) {
            RouteDecision::Blocked { keyword } => {
                let msg = format!(
                    "ALLOWLIST_VIOLATION: BLOCKED KEYWORD '{}' DETECTED. EXECUTION DENIED.",
                    keyword.to_uppercase()
                );
                emit_execution(app, "BLOCKED", current_mode, "ALLOWLIST_VIOLATION", &msg);
                (
                    DirectiveResult {
                        allowed: false,
                        mode: current_mode.to_string(),
                        action: "ALLOWLIST_VIOLATION".to_string(),
                        message: msg,
                    },
                    "GUARDRAIL_BLOCK",
                    "BLOCKED",
                )
            }

            RouteDecision::Macro(macro_def) => {
                let macro_name = macro_def.name.clone();
                match execute_macro(&macro_def, allowlist_snapshot, app, acoustic_state, current_mode)
                    .await
                {
                    Ok(summary) => {
                        spoke_already = true;
                        emit_execution(
                            app,
                            "COMPLETED",
                            current_mode,
                            &format!("MACRO:{}", macro_name.to_uppercase()),
                            &summary,
                        );
                        (
                            DirectiveResult {
                                allowed: true,
                                mode: current_mode.to_string(),
                                action: format!("MACRO:{}", macro_name.to_uppercase()),
                                message: summary,
                            },
                            "MACRO_ENGINE",
                            "SUCCESS",
                        )
                    }
                    Err(err) => {
                        emit_execution(app, "BLOCKED", current_mode, "MACRO_ABORTED", &err);
                        (
                            DirectiveResult {
                                allowed: false,
                                mode: current_mode.to_string(),
                                action: "MACRO_ABORTED_BY_GUARDRAIL".to_string(),
                                message: err,
                            },
                            "GUARDRAIL_BLOCK",
                            "BLOCKED",
                        )
                    }
                }
            }

            RouteDecision::LocalAction(action) => {
                let action_label = format!("{:?}", action);
                let allowlist_clone = allowlist_snapshot.clone();
                let outcome = tokio::task::spawn_blocking(move || {
                    execute_action(&action, &allowlist_clone)
                })
                .await
                .map_err(|e| format!("Executor task panicked: {}", e))?;

                match outcome {
                    Ok(res) => {
                        emit_execution(
                            app,
                            "COMPLETED",
                            current_mode,
                            &res.action_name,
                            &res.summary,
                        );
                        (
                            DirectiveResult {
                                allowed: true,
                                mode: current_mode.to_string(),
                                action: res.action_name,
                                message: res.summary,
                            },
                            "LOCAL_CORE",
                            "SUCCESS",
                        )
                    }
                    Err(err) => {
                        emit_execution(app, "BLOCKED", current_mode, &action_label, &err);
                        (
                            DirectiveResult {
                                allowed: false,
                                mode: current_mode.to_string(),
                                action: "ALLOWLIST_VIOLATION".to_string(),
                                message: err,
                            },
                            "GUARDRAIL_BLOCK",
                            "BLOCKED",
                        )
                    }
                }
            }

            RouteDecision::VisionQuery { prompt } => {
                let fg_title = get_foreground_window_title();
                emit_voice_state(app, "VISION_SCAN", "OPTICAL_UPLINK");
                emit_vision_scan(app, &fg_title);
                play_ack_chime();

                let cfg_clone = allowlist_snapshot.clone();
                let capture_res = tokio::task::spawn_blocking(move || {
                    capture_screen_guarded(CaptureMode::PrimaryMonitor, &cfg_clone)
                })
                .await
                .map_err(|e| format!("Vision capture task panicked: {}", e))?;

                match capture_res {
                    Err(VisionError::BlockedSensitiveWindow(title)) => {
                        let msg = format!(
                            "VISION_BLOCKED_SENSITIVE_WINDOW: Optical capture aborted. Sensitive window '{}' detected.",
                            title
                        );
                        emit_execution(app, "BLOCKED", "OPTICAL_UPLINK", "VISION_GUARDRAIL", &msg);
                        emit_voice_state(app, "IDLE", current_mode);
                        spoke_already = true;
                        speak_response(
                            "Optical capture aborted. Sensitive window detected.".to_string(),
                            app.clone(),
                            Arc::clone(acoustic_state),
                            current_mode.to_string(),
                        );
                        (
                            DirectiveResult {
                                allowed: false,
                                mode: "OPTICAL_UPLINK".to_string(),
                                action: "VISION_BLOCKED_SENSITIVE_WINDOW".to_string(),
                                message: msg,
                            },
                            "GUARDRAIL_BLOCK",
                            "BLOCKED",
                        )
                    }
                    Err(VisionError::DisabledByPolicy) => {
                        let msg = "VISION_DISABLED_BY_POLICY: Optical capture is locked by user guardrail.".to_string();
                        emit_execution(app, "BLOCKED", "OPTICAL_UPLINK", "VISION_LOCKED", &msg);
                        emit_voice_state(app, "IDLE", current_mode);
                        (
                            DirectiveResult {
                                allowed: false,
                                mode: "OPTICAL_UPLINK".to_string(),
                                action: "VISION_DISABLED_BY_POLICY".to_string(),
                                message: msg,
                            },
                            "GUARDRAIL_BLOCK",
                            "BLOCKED",
                        )
                    }
                    Err(VisionError::CaptureFailed(reason)) => {
                        let msg = format!("VISION_CAPTURE_FAILED: {}", reason);
                        emit_execution(app, "BLOCKED", "OPTICAL_UPLINK", "VISION_ERROR", &msg);
                        emit_voice_state(app, "IDLE", current_mode);
                        (
                            DirectiveResult {
                                allowed: false,
                                mode: "OPTICAL_UPLINK".to_string(),
                                action: "VISION_CAPTURE_FAILED".to_string(),
                                message: msg,
                            },
                            "OPTICAL_UPLINK",
                            "ERROR",
                        )
                    }
                    Ok(frame) => {
                        emit_execution(
                            app,
                            "UPLINK",
                            "OPTICAL_UPLINK",
                            "MULTIMODAL_SCAN",
                            &format!(
                                "OPTICAL TARGET: {} ({}x{}) -> UPLINKING FRAME...",
                                frame.window_title, frame.width, frame.height
                            ),
                        );

                        let db_ctx = db.clone();
                        let history = tokio::task::spawn_blocking(move || db_ctx.get_recent_context(6))
                            .await
                            .ok()
                            .and_then(|r| r.ok())
                            .unwrap_or_default();

                        match query_cloud_vision(&prompt, &frame.base64_jpeg, &frame.window_title, &history).await {
                            Ok(reply) => {
                                let db_save = db.clone();
                                let user_msg = format!("[SCREEN: {}] {}", frame.window_title, prompt);
                                let assistant_msg = reply.clone();
                                let _ = tokio::task::spawn_blocking(move || {
                                    let _ = db_save.append_message("user", &user_msg);
                                    let _ = db_save.append_message("assistant", &assistant_msg);
                                })
                                .await;

                                emit_execution(
                                    app,
                                    "COMPLETED",
                                    "OPTICAL_UPLINK",
                                    "VISION_ANALYSIS",
                                    &reply,
                                );
                                emit_voice_state(app, "IDLE", current_mode);
                                (
                                    DirectiveResult {
                                        allowed: true,
                                        mode: "OPTICAL_UPLINK".to_string(),
                                        action: "VISION_ANALYSIS".to_string(),
                                        message: reply,
                                    },
                                    "OPTICAL_UPLINK",
                                    "SUCCESS",
                                )
                            }
                            Err(notice) => {
                                emit_execution(app, "BLOCKED", "OPTICAL_UPLINK", "UPLINK_GUARDRAIL", &notice);
                                emit_voice_state(app, "IDLE", current_mode);
                                (
                                    DirectiveResult {
                                        allowed: false,
                                        mode: "OPTICAL_UPLINK".to_string(),
                                        action: "UPLINK_GUARDRAIL".to_string(),
                                        message: notice,
                                    },
                                    "OPTICAL_UPLINK",
                                    "ERROR",
                                )
                            }
                        }
                    }
                }
            }

            RouteDecision::CloudQuery { prompt } => {
                emit_execution(
                    app,
                    "UPLINK",
                    "CLOUD_UPLINK",
                    "LLM_QUERY",
                    "TRANSMITTING QUERY TO CLOUD UPLINK...",
                );

                // Retrieve last 6 conversation turns without blocking UI thread
                let db_ctx = db.clone();
                let history = tokio::task::spawn_blocking(move || db_ctx.get_recent_context(6))
                    .await
                    .ok()
                    .and_then(|r| r.ok())
                    .unwrap_or_default();

                match query_cloud_uplink(&prompt, &history).await {
                    Ok(reply) => {
                        let db_save = db.clone();
                        let user_msg = prompt.clone();
                        let assistant_msg = reply.clone();
                        let _ = tokio::task::spawn_blocking(move || {
                            let _ = db_save.append_message("user", &user_msg);
                            let _ = db_save.append_message("assistant", &assistant_msg);
                        })
                        .await;

                        emit_execution(
                            app,
                            "COMPLETED",
                            "CLOUD_UPLINK",
                            "CLOUD_RESPONSE",
                            &reply,
                        );
                        (
                            DirectiveResult {
                                allowed: true,
                                mode: "CLOUD_UPLINK".to_string(),
                                action: "CLOUD_RESPONSE".to_string(),
                                message: reply,
                            },
                            "CLOUD_UPLINK",
                            "SUCCESS",
                        )
                    }
                    Err(notice) => {
                        emit_execution(app, "BLOCKED", "CLOUD_UPLINK", "UPLINK_GUARDRAIL", &notice);
                        (
                            DirectiveResult {
                                allowed: false,
                                mode: "CLOUD_UPLINK".to_string(),
                                action: "UPLINK_GUARDRAIL".to_string(),
                                message: notice,
                            },
                            "CLOUD_UPLINK",
                            "ERROR",
                        )
                    }
                }
            }

            RouteDecision::UnknownLocal { message } => {
                emit_execution(app, "COMPLETED", current_mode, "LOCAL_HELP", &message);
                (
                    DirectiveResult {
                        allowed: true,
                        mode: current_mode.to_string(),
                        action: "LOCAL_HELP".to_string(),
                        message,
                    },
                    "LOCAL_CORE",
                    "SUCCESS",
                )
            }
        };

    // Persist audit log asynchronously
    let db_audit = db.clone();
    let dir_log = directive.clone();
    let action_log = result.action.clone();
    let tier_owned = route_tier.to_string();
    let status_owned = audit_status.to_string();
    tokio::task::spawn_blocking(move || {
        let _ = db_audit.log_audit(&dir_log, &tier_owned, &action_log, &status_owned);
    });

    if !spoke_already {
        speak_response(
            result.message.clone(),
            app.clone(),
            Arc::clone(acoustic_state),
            current_mode.to_string(),
        );
    }

    Ok(result)
}

#[derive(Debug, Clone)]
pub enum RouteDecision {
    Macro(MacroDefinition),
    LocalAction(AegisAction),
    VisionQuery { prompt: String },
    Blocked { keyword: String },
    CloudQuery { prompt: String },
    UnknownLocal { message: String },
}

#[derive(Serialize)]
struct ChatMessage {
    role: String,
    content: String,
}

#[derive(Serialize)]
struct OpenRouterRequest {
    model: String,
    messages: Vec<ChatMessage>,
    max_tokens: u32,
    temperature: f32,
}

#[derive(Deserialize)]
struct OpenRouterChoiceMessage {
    content: Option<String>,
}

#[derive(Deserialize)]
struct OpenRouterChoice {
    message: OpenRouterChoiceMessage,
}

#[derive(Deserialize)]
struct OpenRouterResponse {
    choices: Vec<OpenRouterChoice>,
}

/// Deterministic zero-trust router:
/// 1. Hard-deny blocked keywords immediately.
/// 2. Match known local OS directives against AllowlistConfig.
/// 3. Escalate to Cloud Uplink if in CLOUD_UPLINK mode; otherwise return local guardrail help.
pub fn route_directive(
    raw_input: &str,
    brain_mode: &str,
    allowlist: &AllowlistConfig,
    include_screen: bool,
) -> RouteDecision {
    let trimmed = raw_input.trim();
    if trimmed.is_empty() && !include_screen {
        return RouteDecision::LocalAction(AegisAction::SystemDiagnostics);
    }

    // 1. Guardrail Pre-Scan
    if let Some(keyword) = allowlist.check_blocked_keyword(trimmed) {
        return RouteDecision::Blocked { keyword };
    }

    // 2. On-Demand Zero-Trust Vision Intent
    if include_screen || is_vision_intent(trimmed) {
        let prompt = if trimmed.is_empty() {
            "Analyze what is currently visible on my screen and highlight any key status or errors."
                .to_string()
        } else {
            trimmed.to_string()
        };
        return RouteDecision::VisionQuery { prompt };
    }

    // 3. Allowlisted Multi-Step Macro Matcher
    if let Some(macro_def) = match_macro(trimmed, allowlist) {
        return RouteDecision::Macro(macro_def);
    }

    // 3. Single-Command Local Matcher
    if let Some(action) = parse_local_action(trimmed, allowlist) {
        return RouteDecision::LocalAction(action);
    }

    // 4. Cloud Escalation
    if brain_mode == "CLOUD_UPLINK" {
        return RouteDecision::CloudQuery {
            prompt: trimmed.to_string(),
        };
    }

    let apps: Vec<&str> = allowlist.allowed_apps.keys().map(String::as_str).collect();
    let urls: Vec<&str> = allowlist.allowed_urls.keys().map(String::as_str).collect();
    let macros: Vec<&str> = allowlist.macros.keys().map(String::as_str).collect();

    RouteDecision::UnknownLocal {
        message: format!(
            "LOCAL_CORE: UNRECOGNIZED DIRECTIVE. MACROS [{}] | APPS [{}] | URLS [{}] | CONTROLS [VOLUME <0-100>, MUTE, UNMUTE, LOCK, STATUS].",
            macros.join(", ").to_uppercase(),
            apps.join(", ").to_uppercase(),
            urls.join(", ").to_uppercase()
        ),
    }
}

fn match_macro(input: &str, allowlist: &AllowlistConfig) -> Option<MacroDefinition> {
    let lower = input.to_lowercase();
    let stripped = lower
        .trim_start_matches("initiate ")
        .trim_start_matches("activate ")
        .trim_start_matches("execute ")
        .trim_start_matches("engage ")
        .trim_start_matches("start ")
        .trim_start_matches("run ")
        .trim();

    if let Some(m) = allowlist.macros.get(stripped) {
        return Some(m.clone());
    }
    for (key, def) in &allowlist.macros {
        if lower.contains(&key.to_lowercase()) {
            return Some(def.clone());
        }
    }
    None
}

fn parse_local_action(input: &str, allowlist: &AllowlistConfig) -> Option<AegisAction> {
    let lower = input.to_lowercase();
    let tokens: Vec<&str> = lower.split_whitespace().collect();
    if tokens.is_empty() {
        return None;
    }

    // Diagnostics / Status
    if matches!(
        lower.as_str(),
        "status" | "diagnostics" | "diag" | "scan" | "scan perimeter" | "core diagnostic pulse"
    ) || lower.contains("diagnostic")
    {
        return Some(AegisAction::SystemDiagnostics);
    }

    // Workstation lock
    if matches!(
        lower.as_str(),
        "lock" | "lock workstation" | "lock pc" | "lock screen"
    ) {
        return Some(AegisAction::LockWorkstation);
    }

    // Mute / Unmute
    if lower == "mute" || lower == "mute audio" || lower == "silence" {
        return Some(AegisAction::MuteSystemAudio { muted: true });
    }
    if lower == "unmute" || lower == "unmute audio" {
        return Some(AegisAction::MuteSystemAudio { muted: false });
    }

    // Volume <0-100>
    if tokens[0] == "volume" || tokens[0] == "vol" || (tokens.len() >= 3 && tokens[0] == "set" && tokens[1] == "volume") {
        let num_str = tokens.last()?.trim_end_matches('%');
        if let Ok(level) = num_str.parse::<u8>() {
            return Some(AegisAction::SetSystemVolume {
                level_percent: level.min(100),
            });
        }
    }

    // Open / Launch / Start <alias>
    if matches!(tokens[0], "open" | "launch" | "start" | "run" | "goto" | "browse") && tokens.len() >= 2 {
        let alias = tokens[1];
        if allowlist.resolve_app(alias).is_some() {
            return Some(AegisAction::LaunchApp {
                alias: alias.to_string(),
            });
        }
        if allowlist.resolve_url(alias).is_some() {
            return Some(AegisAction::OpenApprovedUrl {
                alias: alias.to_string(),
            });
        }
        // Still return LaunchApp so the executor emits a crisp ALLOWLIST_VIOLATION
        return Some(AegisAction::LaunchApp {
            alias: alias.to_string(),
        });
    }

    None
}

/// Async non-blocking Cloud Uplink query via OpenRouter / OpenAI-compatible endpoint.
pub async fn query_cloud_uplink(
    prompt: &str,
    history: &[ConversationTurn],
) -> Result<String, String> {
    let api_key = env::var("OPENROUTER_API_KEY").unwrap_or_default();
    if api_key.trim().is_empty() {
        return Err(
            "GUARDRAIL_NOTICE: OPENROUTER_API_KEY NOT CONFIGURED. ADD IT TO .ENV TO ENABLE CLOUD_UPLINK."
                .to_string(),
        );
    }

    let model = env::var("AEGIS_CLOUD_MODEL")
        .ok()
        .filter(|s| !s.trim().is_empty())
        .unwrap_or_else(|| "google/gemini-2.5-flash".to_string());

    let endpoint = env::var("AEGIS_LLM_ENDPOINT")
        .ok()
        .filter(|s| !s.trim().is_empty())
        .unwrap_or_else(|| "https://openrouter.ai/api/v1/chat/completions".to_string());

    let client = Client::builder()
        .timeout(Duration::from_secs(25))
        .build()
        .map_err(|e| format!("HTTP client init failed: {}", e))?;

    let mut messages = vec![ChatMessage {
        role: "system".to_string(),
        content: "You are A.E.G.I.S. (Autonomous Executive Guardrail & Intelligence System). Respond concisely in a crisp tactical HUD style (max 3 short sentences).".to_string(),
    }];

    for turn in history {
        messages.push(ChatMessage {
            role: turn.role.clone(),
            content: turn.content.clone(),
        });
    }

    messages.push(ChatMessage {
        role: "user".to_string(),
        content: prompt.to_string(),
    });

    let body = OpenRouterRequest {
        model,
        messages,
        max_tokens: 220,
        temperature: 0.35,
    };

    let resp = client
        .post(&endpoint)
        .bearer_auth(api_key.trim())
        .header("HTTP-Referer", "https://aegis.local")
        .header("X-Title", "A.E.G.I.S. Desktop HUD")
        .json(&body)
        .send()
        .await
        .map_err(|e| format!("CLOUD_UPLINK_ERROR: Request failed ({})", e))?;

    if !resp.status().is_success() {
        let status = resp.status();
        let err_text = resp.text().await.unwrap_or_default();
        return Err(format!("CLOUD_UPLINK_ERROR ({}): {}", status, err_text));
    }

    let parsed: OpenRouterResponse = resp
        .json()
        .await
        .map_err(|e| format!("CLOUD_UPLINK_ERROR: Invalid JSON response ({})", e))?;

    let reply = parsed
        .choices
        .into_iter()
        .next()
        .and_then(|c| c.message.content)
        .unwrap_or_else(|| "NO RESPONSE PAYLOAD RETURNED.".to_string());

    Ok(reply.trim().to_string())
}

#[derive(Clone, Deserialize)]
pub struct BrainStreamMessage {
    pub role: String,
    pub content: String,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BrainTokenEvent {
    pub request_id: u64,
    pub token: String,
    pub done: bool,
}

fn emit_brain_token(app: &AppHandle, request_id: u64, token: &str, done: bool) {
    let payload = BrainTokenEvent {
        request_id,
        token: token.to_string(),
        done,
    };
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.emit("aegis-brain-token", &payload);
    } else {
        let _ = app.emit("aegis-brain-token", &payload);
    }
}

pub async fn stream_brain_reply_tauri(
    messages: Vec<BrainStreamMessage>,
    system_context: Option<String>,
    app: &AppHandle,
    db: &AegisDb,
    request_id: u64,
    active_request_id: Arc<AtomicU64>,
) -> Result<String, String> {
    if messages.is_empty() || messages.len() > 50 {
        return Err("Invalid messages payload".to_string());
    }
    let openrouter_key = env::var("OPENROUTER_API_KEY").unwrap_or_default();
    let groq_key = env::var("GROQ_API_KEY").unwrap_or_default();
    let hf_token = env::var("HF_TOKEN").unwrap_or_default();

    let (endpoint, api_key, model, extra_headers): (&str, String, String, bool) =
        if !openrouter_key.trim().is_empty() {
            (
                "https://openrouter.ai/api/v1/chat/completions",
                openrouter_key.trim().to_string(),
                env::var("OPENROUTER_FREE_MODEL")
                    .ok()
                    .filter(|s| !s.trim().is_empty())
                    .unwrap_or_else(|| "openrouter/free".to_string()),
                true,
            )
        } else if !groq_key.trim().is_empty() {
            (
                "https://api.groq.com/openai/v1/chat/completions",
                groq_key.trim().to_string(),
                env::var("GROQ_CHAT_MODEL")
                    .ok()
                    .filter(|s| !s.trim().is_empty())
                    .unwrap_or_else(|| "openai/gpt-oss-20b".to_string()),
                false,
            )
        } else if !hf_token.trim().is_empty() {
            (
                "https://router.huggingface.co/v1/chat/completions",
                hf_token.trim().to_string(),
                env::var("HF_CHAT_MODEL")
                    .ok()
                    .filter(|s| !s.trim().is_empty())
                    .unwrap_or_else(|| "meta-llama/Llama-3.1-8B-Instruct".to_string()),
                false,
            )
        } else {
            return Err("HF_TOKEN_MISSING".to_string());
        };

    let base_prompt = "You are A.E.G.I.S. (Autonomous Executive Guardrail & Intelligence System), speaking aloud in real time. Speak like a sharp, composed executive assistant using natural contractions. Keep replies concise (1 to 3 spoken sentences) unless the owner explicitly asks for detail. Never output markdown, bullet points, numbered lists, asterisks, hashtags, backticks, emojis, or URLs.";
    let system_prompt = match system_context {
        Some(ctx) if !ctx.trim().is_empty() => {
            let capped: String = ctx.trim().chars().take(4000).collect();
            format!("{}\n\n{}", base_prompt, capped)
        }
        _ => base_prompt.to_string(),
    };

    let mut api_messages = vec![serde_json::json!({
        "role": "system",
        "content": system_prompt,
    })];
    let recent: Vec<&BrainStreamMessage> = messages
        .iter()
        .filter(|m| m.role != "system")
        .rev()
        .take(20)
        .collect::<Vec<_>>()
        .into_iter()
        .rev()
        .collect();
    for m in &recent {
        api_messages.push(serde_json::json!({
            "role": m.role,
            "content": m.content,
        }));
    }

    let mut body = serde_json::json!({
        "model": model,
        "messages": api_messages,
        "stream": true,
        "max_tokens": 180,
        "temperature": 0.7,
    });
    if model.contains("gpt-oss") {
        body["reasoning_effort"] = serde_json::json!("low");
    }

    let client = Client::builder()
        .timeout(Duration::from_secs(30))
        .build()
        .map_err(|e| format!("HTTP client error: {}", e))?;

    let mut req = client.post(endpoint).bearer_auth(&api_key).json(&body);
    if extra_headers {
        req = req
            .header("HTTP-Referer", "https://aegis.local")
            .header("X-Title", "A.E.G.I.S. Desktop HUD");
    }

    let mut resp = req
        .send()
        .await
        .map_err(|e| format!("Brain stream request failed: {}", e))?;

    if !resp.status().is_success() {
        let status = resp.status();
        let err_text = resp.text().await.unwrap_or_default();
        return Err(format!("Brain error ({}): {}", status, err_text));
    }

    let mut sse_buffer = String::new();
    let mut full_reply = String::new();

    while let Some(chunk) = resp
        .chunk()
        .await
        .map_err(|e| format!("Stream read error: {}", e))?
    {
        if active_request_id.load(Ordering::Relaxed) != request_id {
            break;
        }
        sse_buffer.push_str(&String::from_utf8_lossy(&chunk));

        while let Some(pos) = sse_buffer.find('\n') {
            if active_request_id.load(Ordering::Relaxed) != request_id {
                break;
            }
            let line = sse_buffer[..pos].trim().to_string();
            sse_buffer = sse_buffer[pos + 1..].to_string();
            if !line.starts_with("data:") {
                continue;
            }
            let payload = line[5..].trim();
            if payload.is_empty() || payload == "[DONE]" {
                continue;
            }
            if let Ok(json) = serde_json::from_str::<serde_json::Value>(payload) {
                if let Some(delta) = json
                    .pointer("/choices/0/delta/content")
                    .and_then(|v| v.as_str())
                {
                    if !delta.is_empty() {
                        full_reply.push_str(delta);
                        emit_brain_token(app, request_id, delta, false);
                    }
                }
            }
        }
    }

    if active_request_id.load(Ordering::Relaxed) == request_id {
        emit_brain_token(app, request_id, "", true);
        if !full_reply.trim().is_empty() {
            if let Some(last_user) = recent.iter().rev().find(|m| m.role == "user") {
                let db_save = db.clone();
                let user_text = last_user.content.clone();
                let assistant_text = full_reply.clone();
                let _ = tokio::task::spawn_blocking(move || {
                    let _ = db_save.append_message("user", &user_text);
                    let _ = db_save.append_message("assistant", &assistant_text);
                })
                .await;
            }
        }
    }

    Ok(full_reply)
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GeminiEphemeralToken {
    pub token: String,
    pub model: String,
}

pub async fn create_gemini_ephemeral_token_tauri() -> Result<GeminiEphemeralToken, String> {
    let api_key = env::var("GEMINI_API_KEY")
        .ok()
        .filter(|s| !s.trim().is_empty())
        .ok_or_else(|| "GEMINI_API_KEY is not configured in .env".to_string())?;

    let now = chrono::Utc::now();
    let expire_time = (now + chrono::Duration::minutes(30)).to_rfc3339();
    let new_session_expire_time = (now + chrono::Duration::seconds(60)).to_rfc3339();

    let client = Client::builder()
        .timeout(Duration::from_secs(15))
        .build()
        .map_err(|e| format!("HTTP client error: {}", e))?;

    let resp = client
        .post("https://generativelanguage.googleapis.com/v1alpha/auth_tokens")
        .header("x-goog-api-key", api_key.trim())
        .json(&serde_json::json!({
            "uses": 1,
            "expireTime": expire_time,
            "newSessionExpireTime": new_session_expire_time,
        }))
        .send()
        .await
        .map_err(|e| format!("Failed to mint Gemini ephemeral token: {}", e))?;

    if !resp.status().is_success() {
        let status = resp.status();
        let err_text = resp.text().await.unwrap_or_default();
        return Err(format!("Gemini auth_tokens error ({}): {}", status, err_text));
    }

    let json: serde_json::Value = resp
        .json()
        .await
        .map_err(|e| format!("Invalid auth_tokens JSON: {}", e))?;
    let token = json
        .get("name")
        .and_then(|v| v.as_str())
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .ok_or_else(|| "No ephemeral token returned by Gemini API".to_string())?;

    let model = env::var("GEMINI_LIVE_MODEL")
        .ok()
        .filter(|s| !s.trim().is_empty())
        .unwrap_or_else(|| "gemini-3.8-live".to_string());

    Ok(GeminiEphemeralToken { token, model })
}

/// Async multimodal OpenRouter vision request with in-memory Base64 JPEG payload.
pub async fn query_cloud_vision(
    prompt: &str,
    base64_jpeg: &str,
    window_title: &str,
    history: &[ConversationTurn],
) -> Result<String, String> {
    let api_key = env::var("OPENROUTER_API_KEY").unwrap_or_default();
    if api_key.trim().is_empty() {
        return Err(
            "GUARDRAIL_NOTICE: OPENROUTER_API_KEY NOT CONFIGURED. ADD IT TO .ENV TO ENABLE OPTICAL_UPLINK."
                .to_string(),
        );
    }

    let model = env::var("AEGIS_CLOUD_MODEL")
        .ok()
        .filter(|s| !s.trim().is_empty())
        .unwrap_or_else(|| "google/gemini-2.5-flash".to_string());

    let endpoint = env::var("AEGIS_LLM_ENDPOINT")
        .ok()
        .filter(|s| !s.trim().is_empty())
        .unwrap_or_else(|| "https://openrouter.ai/api/v1/chat/completions".to_string());

    let client = Client::builder()
        .timeout(Duration::from_secs(30))
        .build()
        .map_err(|e| format!("HTTP client init failed: {}", e))?;

    let mut messages = vec![serde_json::json!({
        "role": "system",
        "content": "You are A.E.G.I.S. (Autonomous Executive Guardrail & Intelligence System). Analyze the user's active screen concisely in a crisp tactical HUD style (max 3 short sentences)."
    })];

    for turn in history {
        messages.push(serde_json::json!({
            "role": turn.role,
            "content": turn.content
        }));
    }

    let data_uri = format!("data:image/jpeg;base64,{}", base64_jpeg);
    messages.push(serde_json::json!({
        "role": "user",
        "content": [
            {
                "type": "text",
                "text": format!("Foreground Window: '{}'. Directive: {}", window_title, prompt)
            },
            {
                "type": "image_url",
                "image_url": {
                    "url": data_uri
                }
            }
        ]
    }));

    let body = serde_json::json!({
        "model": model,
        "messages": messages,
        "max_tokens": 260,
        "temperature": 0.25
    });

    let resp = client
        .post(&endpoint)
        .bearer_auth(api_key.trim())
        .header("HTTP-Referer", "https://aegis.local")
        .header("X-Title", "A.E.G.I.S. Desktop HUD")
        .json(&body)
        .send()
        .await
        .map_err(|e| format!("OPTICAL_UPLINK_ERROR: Request failed ({})", e))?;

    if !resp.status().is_success() {
        let status = resp.status();
        let err_text = resp.text().await.unwrap_or_default();
        return Err(format!("OPTICAL_UPLINK_ERROR ({}): {}", status, err_text));
    }

    let parsed: OpenRouterResponse = resp
        .json()
        .await
        .map_err(|e| format!("OPTICAL_UPLINK_ERROR: Invalid JSON response ({})", e))?;

    let reply = parsed
        .choices
        .into_iter()
        .next()
        .and_then(|c| c.message.content)
        .unwrap_or_else(|| "NO OPTICAL ANALYSIS PAYLOAD RETURNED.".to_string());

    Ok(reply.trim().to_string())
}

#[derive(Clone, Deserialize)]
pub struct BrainStreamMessage {
    pub role: String,
    pub content: String,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BrainTokenEvent {
    pub request_id: u64,
    pub token: String,
    pub done: bool,
}

fn emit_brain_token(app: &AppHandle, request_id: u64, token: &str, done: bool) {
    let payload = BrainTokenEvent {
        request_id,
        token: token.to_string(),
        done,
    };
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.emit("aegis-brain-token", &payload);
    } else {
        let _ = app.emit("aegis-brain-token", &payload);
    }
}

pub async fn stream_brain_reply_tauri(
    messages: Vec<BrainStreamMessage>,
    system_context: Option<String>,
    app: &AppHandle,
    db: &AegisDb,
    request_id: u64,
    active_request_id: Arc<AtomicU64>,
) -> Result<String, String> {
    if messages.is_empty() || messages.len() > 50 {
        return Err("Invalid messages payload".to_string());
    }
    let openrouter_key = env::var("OPENROUTER_API_KEY").unwrap_or_default();
    let groq_key = env::var("GROQ_API_KEY").unwrap_or_default();
    let hf_token = env::var("HF_TOKEN").unwrap_or_default();

    let (endpoint, api_key, model, extra_headers): (&str, String, String, bool) =
        if !openrouter_key.trim().is_empty() {
            (
                "https://openrouter.ai/api/v1/chat/completions",
                openrouter_key.trim().to_string(),
                env::var("OPENROUTER_FREE_MODEL")
                    .ok()
                    .filter(|s| !s.trim().is_empty())
                    .unwrap_or_else(|| "openrouter/free".to_string()),
                true,
            )
        } else if !groq_key.trim().is_empty() {
            (
                "https://api.groq.com/openai/v1/chat/completions",
                groq_key.trim().to_string(),
                env::var("GROQ_CHAT_MODEL")
                    .ok()
                    .filter(|s| !s.trim().is_empty())
                    .unwrap_or_else(|| "openai/gpt-oss-20b".to_string()),
                false,
            )
        } else if !hf_token.trim().is_empty() {
            (
                "https://router.huggingface.co/v1/chat/completions",
                hf_token.trim().to_string(),
                env::var("HF_CHAT_MODEL")
                    .ok()
                    .filter(|s| !s.trim().is_empty())
                    .unwrap_or_else(|| "meta-llama/Llama-3.1-8B-Instruct".to_string()),
                false,
            )
        } else {
            return Err("HF_TOKEN_MISSING".to_string());
        };

    let base_prompt = "You are A.E.G.I.S. (Autonomous Executive Guardrail & Intelligence System), speaking aloud in real time. Speak like a sharp, composed executive assistant using natural contractions. Keep replies concise (1 to 3 spoken sentences) unless the owner explicitly asks for detail. Never output markdown, bullet points, numbered lists, asterisks, hashtags, backticks, emojis, or URLs.";
    let system_prompt = match system_context {
        Some(ctx) if !ctx.trim().is_empty() => {
            let capped: String = ctx.trim().chars().take(4000).collect();
            format!("{}\n\n{}", base_prompt, capped)
        }
        _ => base_prompt.to_string(),
    };

    let mut api_messages = vec![serde_json::json!({
        "role": "system",
        "content": system_prompt,
    })];
    let recent: Vec<&BrainStreamMessage> = messages
        .iter()
        .filter(|m| m.role != "system")
        .rev()
        .take(20)
        .collect::<Vec<_>>()
        .into_iter()
        .rev()
        .collect();
    for m in &recent {
        api_messages.push(serde_json::json!({
            "role": m.role,
            "content": m.content,
        }));
    }

    let mut body = serde_json::json!({
        "model": model,
        "messages": api_messages,
        "stream": true,
        "max_tokens": 180,
        "temperature": 0.7,
    });
    if model.contains("gpt-oss") {
        body["reasoning_effort"] = serde_json::json!("low");
    }

    let client = Client::builder()
        .timeout(Duration::from_secs(30))
        .build()
        .map_err(|e| format!("HTTP client error: {}", e))?;

    let mut req = client.post(endpoint).bearer_auth(&api_key).json(&body);
    if extra_headers {
        req = req
            .header("HTTP-Referer", "https://aegis.local")
            .header("X-Title", "A.E.G.I.S. Desktop HUD");
    }

    let mut resp = req
        .send()
        .await
        .map_err(|e| format!("Brain stream request failed: {}", e))?;

    if !resp.status().is_success() {
        let status = resp.status();
        let err_text = resp.text().await.unwrap_or_default();
        return Err(format!("Brain error ({}): {}", status, err_text));
    }

    let mut sse_buffer = String::new();
    let mut full_reply = String::new();

    while let Some(chunk) = resp
        .chunk()
        .await
        .map_err(|e| format!("Stream read error: {}", e))?
    {
        if active_request_id.load(Ordering::Relaxed) != request_id {
            break;
        }
        sse_buffer.push_str(&String::from_utf8_lossy(&chunk));

        while let Some(pos) = sse_buffer.find('\n') {
            if active_request_id.load(Ordering::Relaxed) != request_id {
                break;
            }
            let line = sse_buffer[..pos].trim().to_string();
            sse_buffer = sse_buffer[pos + 1..].to_string();
            if !line.starts_with("data:") {
                continue;
            }
            let payload = line[5..].trim();
            if payload.is_empty() || payload == "[DONE]" {
                continue;
            }
            if let Ok(json) = serde_json::from_str::<serde_json::Value>(payload) {
                if let Some(delta) = json
                    .pointer("/choices/0/delta/content")
                    .and_then(|v| v.as_str())
                {
                    if !delta.is_empty() {
                        full_reply.push_str(delta);
                        emit_brain_token(app, request_id, delta, false);
                    }
                }
            }
        }
    }

    if active_request_id.load(Ordering::Relaxed) == request_id {
        emit_brain_token(app, request_id, "", true);
        if !full_reply.trim().is_empty() {
            if let Some(last_user) = recent.iter().rev().find(|m| m.role == "user") {
                let db_save = db.clone();
                let user_text = last_user.content.clone();
                let assistant_text = full_reply.clone();
                let _ = tokio::task::spawn_blocking(move || {
                    let _ = db_save.append_message("user", &user_text);
                    let _ = db_save.append_message("assistant", &assistant_text);
                })
                .await;
            }
        }
    }

    Ok(full_reply)
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GeminiEphemeralToken {
    pub token: String,
    pub model: String,
}

pub async fn create_gemini_ephemeral_token_tauri() -> Result<GeminiEphemeralToken, String> {
    let api_key = env::var("GEMINI_API_KEY")
        .ok()
        .filter(|s| !s.trim().is_empty())
        .ok_or_else(|| "GEMINI_API_KEY is not configured in .env".to_string())?;

    let now = chrono::Utc::now();
    let expire_time = (now + chrono::Duration::minutes(30)).to_rfc3339();
    let new_session_expire_time = (now + chrono::Duration::seconds(60)).to_rfc3339();

    let client = Client::builder()
        .timeout(Duration::from_secs(15))
        .build()
        .map_err(|e| format!("HTTP client error: {}", e))?;

    let resp = client
        .post("https://generativelanguage.googleapis.com/v1alpha/auth_tokens")
        .header("x-goog-api-key", api_key.trim())
        .json(&serde_json::json!({
            "uses": 1,
            "expireTime": expire_time,
            "newSessionExpireTime": new_session_expire_time,
        }))
        .send()
        .await
        .map_err(|e| format!("Failed to mint Gemini ephemeral token: {}", e))?;

    if !resp.status().is_success() {
        let status = resp.status();
        let err_text = resp.text().await.unwrap_or_default();
        return Err(format!("Gemini auth_tokens error ({}): {}", status, err_text));
    }

    let json: serde_json::Value = resp
        .json()
        .await
        .map_err(|e| format!("Invalid auth_tokens JSON: {}", e))?;
    let token = json
        .get("name")
        .and_then(|v| v.as_str())
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .ok_or_else(|| "No ephemeral token returned by Gemini API".to_string())?;

    let model = env::var("GEMINI_LIVE_MODEL")
        .ok()
        .filter(|s| !s.trim().is_empty())
        .unwrap_or_else(|| "gemini-3.8-live".to_string());

    Ok(GeminiEphemeralToken { token, model })
}

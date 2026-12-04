#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod audio;
mod brain;
mod executor;
mod guardrail;
mod storage;
mod vision;

use audio::listener::start_voice_listener;
use audio::{emit_voice_state, AcousticEngineState};
use brain::router::{
    create_gemini_ephemeral_token_tauri, emit_execution, process_directive,
    stream_brain_reply_tauri, BrainStreamMessage, DirectiveResult, GeminiEphemeralToken,
};
use guardrail::allowlist::AllowlistConfig;
use serde::Serialize;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use storage::db::{AegisDb, AuditLogEntry, ExecutiveMemoryRecord};
use sysinfo::{ProcessesToUpdate, System};
use tauri::menu::{Menu, MenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{AppHandle, Emitter, Manager, State, WindowEvent};
use tauri_plugin_global_shortcut::{Code, GlobalShortcutExt, Modifiers, Shortcut, ShortcutState};

#[derive(Clone, Serialize)]
pub struct AegisTelemetry {
    pub cpu_usage_percent: f32,
    pub ram_used_gb: f32,
    pub ram_total_gb: f32,
    pub active_processes: usize,
    pub guardrail_status: String,
    pub brain_mode: String,
}

struct AegisState {
    brain_mode: Arc<Mutex<String>>,
    guardrail_status: Arc<Mutex<String>>,
    panic_locked: Arc<AtomicBool>,
    allowlist: Arc<Mutex<AllowlistConfig>>,
    allowlist_path: PathBuf,
    acoustic_state: Arc<AcousticEngineState>,
    active_brain_request_id: Arc<AtomicU64>,
    db: AegisDb,
}

#[tauri::command]
fn set_brain_mode(mode: String, state: State<'_, AegisState>) -> Result<String, String> {
    if state.panic_locked.load(Ordering::Relaxed) && mode == "CLOUD_UPLINK" {
        return Err("PANIC_LOCKDOWN ACTIVE: CLOUD_UPLINK IS LOCKED.".to_string());
    }

    let normalized = match mode.as_str() {
        "LOCAL_CORE" | "CLOUD_UPLINK" => mode,
        _ => return Err(format!("Unsupported brain mode: {}", mode)),
    };

    let mut brain = state
        .brain_mode
        .lock()
        .map_err(|_| "Failed to lock brain_mode".to_string())?;
    *brain = normalized.clone();

    let mut guardrail = state
        .guardrail_status
        .lock()
        .map_err(|_| "Failed to lock guardrail_status".to_string())?;
    *guardrail = if normalized == "CLOUD_UPLINK" {
        "ALLOWLIST_OVERRIDE_READY".to_string()
    } else {
        "ALLOWLIST_ENFORCED".to_string()
    };

    Ok(normalized)
}

#[tauri::command]
fn set_guardrail_status(status: String, state: State<'_, AegisState>) -> Result<String, String> {
    let mut guardrail = state
        .guardrail_status
        .lock()
        .map_err(|_| "Failed to lock guardrail_status".to_string())?;
    *guardrail = status.clone();
    Ok(status)
}

#[tauri::command]
fn get_allowlist_path(state: State<'_, AegisState>) -> String {
    state.allowlist_path.to_string_lossy().to_string()
}

#[tauri::command]
fn set_mic_armed(armed: bool, state: State<'_, AegisState>) -> bool {
    state.acoustic_state.mic_armed.store(armed, Ordering::Relaxed);
    armed
}

#[tauri::command]
fn set_voice_enabled(enabled: bool, state: State<'_, AegisState>) -> bool {
    state
        .acoustic_state
        .voice_enabled
        .store(enabled, Ordering::Relaxed);
    if !enabled {
        state
            .acoustic_state
            .interrupt_tts
            .store(true, Ordering::Relaxed);
    }
    enabled
}

#[tauri::command]
fn set_vision_enabled(enabled: bool, state: State<'_, AegisState>) -> Result<bool, String> {
    let mut cfg = state
        .allowlist
        .lock()
        .map_err(|_| "Failed to lock allowlist".to_string())?;
    cfg.vision_enabled = enabled;
    Ok(enabled)
}

#[tauri::command]
fn trigger_voice_listen(app: AppHandle, state: State<'_, AegisState>) -> String {
    handle_manual_trigger(&app, &state.acoustic_state, &state.brain_mode)
}

#[tauri::command]
async fn get_recent_audits(
    limit: Option<usize>,
    state: State<'_, AegisState>,
) -> Result<Vec<AuditLogEntry>, String> {
    let db = state.db.clone();
    let count = limit.unwrap_or(15).min(100);
    tokio::task::spawn_blocking(move || db.get_recent_audits(count))
        .await
        .map_err(|e| format!("Audit query task failed: {}", e))?
}

#[tauri::command]
async fn clear_conversation_history(state: State<'_, AegisState>) -> Result<(), String> {
    let db = state.db.clone();
    tokio::task::spawn_blocking(move || db.clear_conversation_history())
        .await
        .map_err(|e| format!("Clear memory task failed: {}", e))?
}

fn handle_manual_trigger(
    app: &AppHandle,
    acoustic_state: &Arc<AcousticEngineState>,
    brain_mode: &Arc<Mutex<String>>,
) -> String {
    let mode_now = brain_mode
        .lock()
        .map(|g| g.clone())
        .unwrap_or_else(|_| "LOCAL_CORE".to_string());

    if acoustic_state.is_speaking() {
        acoustic_state.interrupt_tts.store(true, Ordering::Relaxed);
        acoustic_state.set_state("IDLE");
        emit_voice_state(app, "IDLE", &mode_now);
        return "INTERRUPTED".to_string();
    }

    acoustic_state.manual_trigger.store(true, Ordering::Relaxed);
    emit_voice_state(app, "LISTENING", &mode_now);
    "LISTENING".to_string()
}

fn summon_main_window(app: &AppHandle) {
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.show();
        let _ = window.unminimize();
        let _ = window.set_focus();
    }
}

fn toggle_main_window(app: &AppHandle) {
    if let Some(window) = app.get_webview_window("main") {
        if window.is_visible().unwrap_or(true) {
            let _ = window.hide();
        } else {
            let _ = window.show();
            let _ = window.unminimize();
            let _ = window.set_focus();
        }
    }
}

#[tauri::command]
async fn execute_directive(
    directive: String,
    include_screen: Option<bool>,
    app: AppHandle,
    state: State<'_, AegisState>,
) -> Result<DirectiveResult, String> {
    let current_mode = if state.panic_locked.load(Ordering::Relaxed) {
        "LOCAL_CORE".to_string()
    } else {
        state
            .brain_mode
            .lock()
            .map(|g| g.clone())
            .unwrap_or_else(|_| "LOCAL_CORE".to_string())
    };

    let allowlist_snapshot = state
        .allowlist
        .lock()
        .map(|g| g.clone())
        .map_err(|_| "Failed to lock allowlist".to_string())?;

    process_directive(
        directive,
        &app,
        &current_mode,
        &allowlist_snapshot,
        &state.acoustic_state,
        &state.db,
        include_screen.unwrap_or(false),
    )
    .await
}

#[tauri::command]
async fn stream_brain_reply(
    messages: Vec<BrainStreamMessage>,
    request_id: u64,
    system_context: Option<String>,
    app: AppHandle,
    state: State<'_, AegisState>,
) -> Result<String, String> {
    if request_id == 0 {
        return Err("Invalid request_id".to_string());
    }
    state
        .active_brain_request_id
        .store(request_id, Ordering::Relaxed);
    stream_brain_reply_tauri(
        messages,
        system_context,
        &app,
        &state.db,
        request_id,
        Arc::clone(&state.active_brain_request_id),
    )
    .await
}

#[tauri::command]
async fn memory_list(state: State<'_, AegisState>) -> Result<Vec<ExecutiveMemoryRecord>, String> {
    let db = state.db.clone();
    tokio::task::spawn_blocking(move || db.list_executive_memory())
        .await
        .map_err(|e| format!("memory_list task failed: {}", e))?
}

#[tauri::command]
async fn memory_upsert(
    record: ExecutiveMemoryRecord,
    state: State<'_, AegisState>,
) -> Result<(), String> {
    if record.id.trim().is_empty() || record.category.trim().is_empty() {
        return Err("Invalid memory record".to_string());
    }
    let db = state.db.clone();
    tokio::task::spawn_blocking(move || db.upsert_executive_memory(&record))
        .await
        .map_err(|e| format!("memory_upsert task failed: {}", e))?
}

#[tauri::command]
async fn memory_delete(id: String, state: State<'_, AegisState>) -> Result<bool, String> {
    if id.trim().is_empty() {
        return Err("Invalid memory id".to_string());
    }
    let db = state.db.clone();
    tokio::task::spawn_blocking(move || db.delete_executive_memory(&id))
        .await
        .map_err(|e| format!("memory_delete task failed: {}", e))?
}

#[tauri::command]
fn cancel_brain_stream(state: State<'_, AegisState>) -> bool {
    state.active_brain_request_id.store(0, Ordering::Relaxed);
    true
}

#[tauri::command]
async fn create_gemini_ephemeral_token() -> Result<GeminiEphemeralToken, String> {
    create_gemini_ephemeral_token_tauri().await
}

#[tauri::command]
async fn toggle_fullscreen(window: tauri::WebviewWindow) -> Result<bool, String> {
    let is_full = window.is_fullscreen().map_err(|e| e.to_string())?;
    let next = !is_full;
    window.set_fullscreen(next).map_err(|e| e.to_string())?;
    Ok(next)
}

fn bytes_to_gb(bytes: u64) -> f32 {
    (bytes as f64 / (1024.0 * 1024.0 * 1024.0)) as f32
}

fn main() {
    let _ = dotenvy::dotenv();

    let brain_mode = Arc::new(Mutex::new("LOCAL_CORE".to_string()));
    let guardrail_status = Arc::new(Mutex::new("ALLOWLIST_ENFORCED".to_string()));
    let panic_locked = Arc::new(AtomicBool::new(false));
    let acoustic_state = AcousticEngineState::new();

    let brain_mode_loop = Arc::clone(&brain_mode);
    let guardrail_loop = Arc::clone(&guardrail_status);
    let brain_mode_shortcut = Arc::clone(&brain_mode);
    let acoustic_shortcut = Arc::clone(&acoustic_state);

    let alt_space = Shortcut::new(Some(Modifiers::ALT), Code::Space);

    tauri::Builder::default()
        .plugin(
            tauri_plugin_global_shortcut::Builder::new()
                .with_handler(move |app, shortcut, event| {
                    if shortcut == &alt_space && event.state() == ShortcutState::Pressed {
                        summon_main_window(app);
                        let _ = handle_manual_trigger(app, &acoustic_shortcut, &brain_mode_shortcut);
                    }
                })
                .build(),
        )
        .on_window_event(|window, event| {
            if let WindowEvent::CloseRequested { api, .. } = event {
                // Minimize to Windows System Tray instead of terminating
                let _ = window.hide();
                api.prevent_close();
            }
        })
        .setup(move |app| {
            let _ = app.global_shortcut().register(alt_space);

            let config_dir = app
                .path()
                .app_config_dir()
                .unwrap_or_else(|_| PathBuf::from("."));

            let data_dir = app
                .path()
                .app_data_dir()
                .unwrap_or_else(|_| PathBuf::from("."));

            let (allowlist_cfg, allowlist_path) = AllowlistConfig::load_or_create(&config_dir)
                .unwrap_or_else(|_| {
                    (
                        AllowlistConfig::default(),
                        config_dir.join("aegis_allowlist.json"),
                    )
                });

            let db = AegisDb::open_or_init(&data_dir)
                .expect("Failed to initialize A.E.G.I.S. SQLite memory store");

            let allowlist_arc = Arc::new(Mutex::new(allowlist_cfg));

            app.manage(AegisState {
                brain_mode: Arc::clone(&brain_mode),
                guardrail_status: Arc::clone(&guardrail_status),
                panic_locked: Arc::clone(&panic_locked),
                allowlist: Arc::clone(&allowlist_arc),
                allowlist_path,
                acoustic_state: Arc::clone(&acoustic_state),
                active_brain_request_id: Arc::new(AtomicU64::new(0)),
                db: db.clone(),
            });

            // Build Windows System-Tray Daemon
            let summon_item = MenuItem::with_id(app, "summon_hud", "Summon HUD", true, None::<&str>)?;
            let wake_item =
                MenuItem::with_id(app, "toggle_wake", "Toggle Wake Word", true, None::<&str>)?;
            let panic_item = MenuItem::with_id(
                app,
                "panic_lock",
                "Panic Lock Guardrails",
                true,
                None::<&str>,
            )?;
            let quit_item = MenuItem::with_id(app, "quit_aegis", "Quit", true, None::<&str>)?;

            let tray_menu =
                Menu::with_items(app, &[&summon_item, &wake_item, &panic_item, &quit_item])?;

            let acoustic_tray = Arc::clone(&acoustic_state);
            let brain_tray = Arc::clone(&brain_mode);
            let guardrail_tray = Arc::clone(&guardrail_status);
            let panic_tray = Arc::clone(&panic_locked);
            let db_tray = db.clone();

            let mut tray_builder = TrayIconBuilder::with_id("aegis-tray")
                .menu(&tray_menu)
                .tooltip("A.E.G.I.S. // Autonomous Executive Guardrail")
                .on_menu_event(move |app, event| match event.id.as_ref() {
                    "summon_hud" => summon_main_window(app),
                    "toggle_wake" => {
                        let prev = acoustic_tray.mic_armed.load(Ordering::Relaxed);
                        let next = !prev;
                        acoustic_tray.mic_armed.store(next, Ordering::Relaxed);
                        let _ = app.emit(
                            "aegis-audio-status",
                            serde_json::json!({
                                "message": if next {
                                    "TRAY: WAKE-WORD LISTENER ARMED."
                                } else {
                                    "TRAY: WAKE-WORD LISTENER MUTED."
                                }
                            }),
                        );
                    }
                    "panic_lock" => {
                        let next_panic = !panic_tray.load(Ordering::Relaxed);
                        panic_tray.store(next_panic, Ordering::Relaxed);
                        if next_panic {
                            if let Ok(mut b) = brain_tray.lock() {
                                *b = "LOCAL_CORE".to_string();
                            }
                            if let Ok(mut g) = guardrail_tray.lock() {
                                *g = "PANIC_LOCKDOWN".to_string();
                            }
                            let _ = db_tray.log_audit(
                                "TRAY_PANIC_LOCK",
                                "GUARDRAIL_BLOCK",
                                "PANIC_LOCKDOWN",
                                "SUCCESS",
                            );
                            emit_execution(
                                app,
                                "BLOCKED",
                                "LOCAL_CORE",
                                "PANIC_LOCKDOWN",
                                "PANIC LOCK ENGAGED: CLOUD UPLINK DISABLED. STRICT LOCAL ALLOWLIST ENFORCED.",
                            );
                        } else {
                            if let Ok(mut g) = guardrail_tray.lock() {
                                *g = "ALLOWLIST_ENFORCED".to_string();
                            }
                            emit_execution(
                                app,
                                "COMPLETED",
                                "LOCAL_CORE",
                                "PANIC_CLEARED",
                                "PANIC LOCK RELEASED: STANDARD ALLOWLIST GUARDRAILS ACTIVE.",
                            );
                        }
                    }
                    "quit_aegis" => {
                        app.exit(0);
                    }
                    _ => {}
                })
                .on_tray_icon_event(|tray, event| {
                    if let TrayIconEvent::Click {
                        button: MouseButton::Left,
                        button_state: MouseButtonState::Up,
                        ..
                    } = event
                    {
                        toggle_main_window(tray.app_handle());
                    }
                });

            if let Some(icon) = app.default_window_icon() {
                tray_builder = tray_builder.icon(icon.clone());
            }
            let _ = tray_builder.build(app)?;

            // Start Phase 3 hands-free VAD + wake-word listener
            start_voice_listener(
                app.handle().clone(),
                Arc::clone(&acoustic_state),
                Arc::clone(&brain_mode),
                Arc::clone(&allowlist_arc),
                db,
            );

            // Start sysinfo telemetry emitter
            let app_handle = app.handle().clone();
            tauri::async_runtime::spawn_blocking(move || {
                let mut sys = System::new_all();
                sys.refresh_cpu_usage();
                std::thread::sleep(Duration::from_millis(200));

                loop {
                    sys.refresh_cpu_usage();
                    sys.refresh_memory();
                    sys.refresh_processes(ProcessesToUpdate::All, true);

                    let cpu_usage_percent = sys.global_cpu_usage();
                    let ram_used_gb = bytes_to_gb(sys.used_memory());
                    let ram_total_gb = bytes_to_gb(sys.total_memory());
                    let active_processes = sys.processes().len();

                    let current_brain = brain_mode_loop
                        .lock()
                        .map(|g| g.clone())
                        .unwrap_or_else(|_| "LOCAL_CORE".to_string());

                    let current_guardrail = guardrail_loop
                        .lock()
                        .map(|g| g.clone())
                        .unwrap_or_else(|_| "ALLOWLIST_ENFORCED".to_string());

                    let payload = AegisTelemetry {
                        cpu_usage_percent,
                        ram_used_gb,
                        ram_total_gb,
                        active_processes,
                        guardrail_status: current_guardrail,
                        brain_mode: current_brain,
                    };

                    if let Some(window) = app_handle.get_webview_window("main") {
                        let _ = window.emit("aegis-telemetry", &payload);
                    } else {
                        let _ = app_handle.emit("aegis-telemetry", &payload);
                    }

                    std::thread::sleep(Duration::from_millis(1000));
                }
            });

            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            set_brain_mode,
            set_guardrail_status,
            get_allowlist_path,
            set_mic_armed,
            set_voice_enabled,
            set_vision_enabled,
            trigger_voice_listen,
            get_recent_audits,
            clear_conversation_history,
            execute_directive,
            stream_brain_reply,
            cancel_brain_stream,
            create_gemini_ephemeral_token,
            memory_list,
            memory_upsert,
            memory_delete,
            toggle_fullscreen
        ])
        .run(tauri::generate_context!())
        .expect("error while running A.E.G.I.S. Tauri application");
}

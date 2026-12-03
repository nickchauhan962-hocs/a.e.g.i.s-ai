use crate::guardrail::allowlist::AllowlistConfig;
use serde::{Deserialize, Serialize};
use std::process::{Command, Stdio};
use sysinfo::{ProcessesToUpdate, System};

#[cfg(windows)]
use std::os::windows::process::CommandExt;

#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "SCREAMING_SNAKE_CASE")]
pub enum AegisAction {
    LaunchApp { alias: String },
    OpenApprovedUrl { alias: String },
    SetSystemVolume { level_percent: u8 },
    MuteSystemAudio { muted: bool },
    LockWorkstation,
    SystemDiagnostics,
}

#[derive(Debug, Clone, Serialize)]
pub struct ExecutionOutcome {
    pub action_name: String,
    pub summary: String,
}

pub fn execute_action(
    action: &AegisAction,
    allowlist: &AllowlistConfig,
) -> Result<ExecutionOutcome, String> {
    match action {
        AegisAction::LaunchApp { alias } => {
            let target = allowlist.resolve_app(alias).ok_or_else(|| {
                format!(
                    "ALLOWLIST_VIOLATION: App alias '{}' is not in allowed_apps.",
                    alias
                )
            })?;

            spawn_detached_app(target)?;
            Ok(ExecutionOutcome {
                action_name: "LAUNCH_APP".to_string(),
                summary: format!("LAUNCHED APPROVED APP '{}' ({}).", alias.to_uppercase(), target),
            })
        }

        AegisAction::OpenApprovedUrl { alias } => {
            let url = allowlist.resolve_url(alias).ok_or_else(|| {
                format!(
                    "ALLOWLIST_VIOLATION: URL alias '{}' is not in allowed_urls.",
                    alias
                )
            })?;

            if !url.starts_with("https://") && !url.starts_with("http://") {
                return Err(format!(
                    "ALLOWLIST_VIOLATION: Unsafe URL scheme for '{}'.",
                    alias
                ));
            }

            open_url_native(url)?;
            Ok(ExecutionOutcome {
                action_name: "OPEN_APPROVED_URL".to_string(),
                summary: format!("OPENED APPROVED WORKSPACE '{}' -> {}.", alias.to_uppercase(), url),
            })
        }

        AegisAction::SetSystemVolume { level_percent } => {
            if !allowlist.system_controls_enabled.media_volume {
                return Err("ALLOWLIST_VIOLATION: media_volume control is disabled.".to_string());
            }
            let clamped = (*level_percent).min(100);
            set_master_volume_percent(clamped)?;
            Ok(ExecutionOutcome {
                action_name: "SET_SYSTEM_VOLUME".to_string(),
                summary: format!("MASTER AUDIO VOLUME SET TO {}%.", clamped),
            })
        }

        AegisAction::MuteSystemAudio { muted } => {
            if !allowlist.system_controls_enabled.media_volume {
                return Err("ALLOWLIST_VIOLATION: media_volume control is disabled.".to_string());
            }
            set_master_mute(*muted)?;
            Ok(ExecutionOutcome {
                action_name: "MUTE_SYSTEM_AUDIO".to_string(),
                summary: if *muted {
                    "MASTER AUDIO MUTED.".to_string()
                } else {
                    "MASTER AUDIO UNMUTED.".to_string()
                },
            })
        }

        AegisAction::LockWorkstation => {
            if !allowlist.system_controls_enabled.lock_workstation {
                return Err("ALLOWLIST_VIOLATION: lock_workstation control is disabled.".to_string());
            }
            lock_windows_workstation()?;
            Ok(ExecutionOutcome {
                action_name: "LOCK_WORKSTATION".to_string(),
                summary: "WORKSTATION LOCKED VIA WIN32 API.".to_string(),
            })
        }

        AegisAction::SystemDiagnostics => {
            if !allowlist.system_controls_enabled.system_diagnostics {
                return Err("ALLOWLIST_VIOLATION: system_diagnostics is disabled.".to_string());
            }
            let mut sys = System::new_all();
            sys.refresh_cpu_usage();
            sys.refresh_memory();
            sys.refresh_processes(ProcessesToUpdate::All, true);

            let cpu = sys.global_cpu_usage();
            let ram_used = sys.used_memory() as f64 / (1024.0 * 1024.0 * 1024.0);
            let ram_total = sys.total_memory() as f64 / (1024.0 * 1024.0 * 1024.0);
            let procs = sys.processes().len();

            Ok(ExecutionOutcome {
                action_name: "SYSTEM_DIAGNOSTICS".to_string(),
                summary: format!(
                    "DIAGNOSTICS OK // CPU {:.1}% | RAM {:.1}/{:.1} GB | PROCS {} | APPS {} | URLS {}.",
                    cpu,
                    ram_used,
                    ram_total,
                    procs,
                    allowlist.allowed_apps.len(),
                    allowlist.allowed_urls.len()
                ),
            })
        }
    }
}

fn spawn_detached_app(executable: &str) -> Result<(), String> {
    let mut cmd = Command::new(executable);
    cmd.stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());

    #[cfg(windows)]
    {
        cmd.creation_flags(CREATE_NO_WINDOW);
    }

    cmd.spawn()
        .map_err(|e| format!("Failed to launch '{}': {}", executable, e))?;
    Ok(())
}

fn open_url_native(url: &str) -> Result<(), String> {
    #[cfg(windows)]
    {
        Command::new("rundll32.exe")
            .args(["url.dll,FileProtocolHandler", url])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .creation_flags(CREATE_NO_WINDOW)
            .spawn()
            .map_err(|e| format!("Failed to open URL '{}': {}", url, e))?;
        return Ok(());
    }

    #[cfg(not(windows))]
    {
        let _ = url;
        Err("URL opening is only supported on Windows in this build.".to_string())
    }
}

#[cfg(windows)]
fn lock_windows_workstation() -> Result<(), String> {
    use windows::Win32::System::Shutdown::LockWorkStation;
    unsafe {
        LockWorkStation().map_err(|e| format!("LockWorkStation failed: {}", e))?;
    }
    Ok(())
}

#[cfg(not(windows))]
fn lock_windows_workstation() -> Result<(), String> {
    Err("LockWorkStation is only available on Windows.".to_string())
}

#[cfg(windows)]
fn with_audio_endpoint<F, T>(f: F) -> Result<T, String>
where
    F: FnOnce(&windows::Win32::Media::Audio::Endpoints::IAudioEndpointVolume) -> Result<T, String>,
{
    use windows::Win32::Media::Audio::Endpoints::IAudioEndpointVolume;
    use windows::Win32::Media::Audio::{eMultimedia, eRender, IMMDeviceEnumerator, MMDeviceEnumerator};
    use windows::Win32::System::Com::{
        CoCreateInstance, CoInitializeEx, CLSCTX_ALL, COINIT_APARTMENTTHREADED,
    };

    unsafe {
        let _ = CoInitializeEx(None, COINIT_APARTMENTTHREADED);
        let enumerator: IMMDeviceEnumerator =
            CoCreateInstance(&MMDeviceEnumerator, None, CLSCTX_ALL)
                .map_err(|e| format!("COM MMDeviceEnumerator failed: {}", e))?;
        let device = enumerator
            .GetDefaultAudioEndpoint(eRender, eMultimedia)
            .map_err(|e| format!("GetDefaultAudioEndpoint failed: {}", e))?;
        let endpoint: IAudioEndpointVolume = device
            .Activate(CLSCTX_ALL, None)
            .map_err(|e| format!("Activate IAudioEndpointVolume failed: {}", e))?;
        f(&endpoint)
    }
}

#[cfg(windows)]
fn set_master_volume_percent(level_percent: u8) -> Result<(), String> {
    let scalar = (level_percent as f32 / 100.0).clamp(0.0, 1.0);
    with_audio_endpoint(|endpoint| unsafe {
        endpoint
            .SetMasterVolumeLevelScalar(scalar, std::ptr::null())
            .map_err(|e| format!("SetMasterVolumeLevelScalar failed: {}", e))
    })
}

#[cfg(windows)]
fn set_master_mute(muted: bool) -> Result<(), String> {
    with_audio_endpoint(|endpoint| unsafe {
        endpoint
            .SetMute(muted, std::ptr::null())
            .map_err(|e| format!("SetMute failed: {}", e))
    })
}

#[cfg(not(windows))]
fn set_master_volume_percent(_level_percent: u8) -> Result<(), String> {
    Err("Master volume control is only available on Windows.".to_string())
}

#[cfg(not(windows))]
fn set_master_mute(_muted: bool) -> Result<(), String> {
    Err("Master mute control is only available on Windows.".to_string())
}

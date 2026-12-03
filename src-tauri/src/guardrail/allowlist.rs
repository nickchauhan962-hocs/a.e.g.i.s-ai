use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SystemControlsConfig {
    pub lock_workstation: bool,
    pub media_volume: bool,
    pub system_diagnostics: bool,
}

impl Default for SystemControlsConfig {
    fn default() -> Self {
        Self {
            lock_workstation: true,
            media_volume: true,
            system_diagnostics: true,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "type")]
pub enum MacroStep {
    LaunchApp { alias: String },
    OpenApprovedUrl { alias: String },
    SetSystemVolume { level_percent: u8 },
    ToggleMute { mute: bool },
    LockWorkstation,
    DelayMs { ms: u64 },
    SpeakStatus { text: String },
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct MacroDefinition {
    pub name: String,
    pub description: String,
    pub steps: Vec<MacroStep>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AllowlistConfig {
    pub allowed_apps: HashMap<String, String>,
    pub allowed_urls: HashMap<String, String>,
    pub system_controls_enabled: SystemControlsConfig,
    pub blocked_keywords: Vec<String>,
    #[serde(default = "default_macros")]
    pub macros: HashMap<String, MacroDefinition>,
    #[serde(default = "default_vision_enabled")]
    pub vision_enabled: bool,
    #[serde(default = "default_vision_blocked_titles")]
    pub vision_blocked_titles: Vec<String>,
}

fn default_vision_enabled() -> bool {
    true
}

fn default_vision_blocked_titles() -> Vec<String> {
    vec![
        "1password".to_string(),
        "bitwarden".to_string(),
        "keepass".to_string(),
        "bank".to_string(),
        "incognito".to_string(),
        "inprivate".to_string(),
        "credential".to_string(),
        ".env".to_string(),
    ]
}

pub fn default_macros() -> HashMap<String, MacroDefinition> {
    let mut macros = HashMap::new();

    macros.insert(
        "work mode".to_string(),
        MacroDefinition {
            name: "work mode".to_string(),
            description: "Set 25% volume, launch VS Code & Terminal, open GitHub.".to_string(),
            steps: vec![
                MacroStep::SetSystemVolume { level_percent: 25 },
                MacroStep::LaunchApp {
                    alias: "vscode".to_string(),
                },
                MacroStep::DelayMs { ms: 600 },
                MacroStep::LaunchApp {
                    alias: "terminal".to_string(),
                },
                MacroStep::OpenApprovedUrl {
                    alias: "github".to_string(),
                },
                MacroStep::SpeakStatus {
                    text: "Work mode initialized. Development environment and repositories online."
                        .to_string(),
                },
            ],
        },
    );

    macros.insert(
        "focus mode".to_string(),
        MacroDefinition {
            name: "focus mode".to_string(),
            description: "Mute audio and engage focus guardrails.".to_string(),
            steps: vec![
                MacroStep::ToggleMute { mute: true },
                MacroStep::SpeakStatus {
                    text: "Audio muted. Focus guardrails engaged.".to_string(),
                },
            ],
        },
    );

    macros.insert(
        "system lockdown".to_string(),
        MacroDefinition {
            name: "system lockdown".to_string(),
            description: "Announce and lock Windows workstation.".to_string(),
            steps: vec![
                MacroStep::SpeakStatus {
                    text: "Engaging workstation lockdown.".to_string(),
                },
                MacroStep::DelayMs { ms: 800 },
                MacroStep::LockWorkstation,
            ],
        },
    );

    macros
}

impl Default for AllowlistConfig {
    fn default() -> Self {
        let mut allowed_apps = HashMap::new();
        allowed_apps.insert("vscode".to_string(), "code".to_string());
        allowed_apps.insert("chrome".to_string(), "chrome.exe".to_string());
        allowed_apps.insert("terminal".to_string(), "wt.exe".to_string());
        allowed_apps.insert("notepad".to_string(), "notepad.exe".to_string());
        allowed_apps.insert("calculator".to_string(), "calc.exe".to_string());

        let mut allowed_urls = HashMap::new();
        allowed_urls.insert("github".to_string(), "https://github.com".to_string());
        allowed_urls.insert(
            "analytics".to_string(),
            "https://analytics.google.com".to_string(),
        );

        let blocked_keywords = vec![
            "format".to_string(),
            "regedit".to_string(),
            "rm -rf".to_string(),
            "shutdown /s".to_string(),
            "powershell".to_string(),
            "cmd.exe".to_string(),
            "del /f".to_string(),
            "taskkill".to_string(),
        ];

        Self {
            allowed_apps,
            allowed_urls,
            system_controls_enabled: SystemControlsConfig::default(),
            blocked_keywords,
            macros: default_macros(),
            vision_enabled: default_vision_enabled(),
            vision_blocked_titles: default_vision_blocked_titles(),
        }
    }
}

impl AllowlistConfig {
    /// Load `aegis_allowlist.json` from the given directory, or auto-generate safe defaults.
    pub fn load_or_create(config_dir: &Path) -> Result<(Self, PathBuf), String> {
        fs::create_dir_all(config_dir)
            .map_err(|e| format!("Failed to create config directory: {}", e))?;

        let file_path = config_dir.join("aegis_allowlist.json");
        if file_path.exists() {
            let raw = fs::read_to_string(&file_path)
                .map_err(|e| format!("Failed to read allowlist file: {}", e))?;
            let parsed: AllowlistConfig = serde_json::from_str(&raw)
                .map_err(|e| format!("Invalid aegis_allowlist.json schema: {}", e))?;
            return Ok((parsed, file_path));
        }

        let default_cfg = Self::default();
        let serialized = serde_json::to_string_pretty(&default_cfg)
            .map_err(|e| format!("Failed to serialize default allowlist: {}", e))?;
        fs::write(&file_path, serialized)
            .map_err(|e| format!("Failed to write default aegis_allowlist.json: {}", e))?;

        Ok((default_cfg, file_path))
    }

    /// Returns the matching blocked keyword if the input violates the hard-deny list.
    pub fn check_blocked_keyword(&self, input: &str) -> Option<String> {
        let lower = input.to_lowercase();
        for kw in &self.blocked_keywords {
            let kw_lower = kw.trim().to_lowercase();
            if !kw_lower.is_empty() && lower.contains(&kw_lower) {
                return Some(kw.clone());
            }
        }
        None
    }

    pub fn resolve_app(&self, alias: &str) -> Option<&str> {
        let key = alias.trim().to_lowercase();
        self.allowed_apps.get(&key).map(String::as_str)
    }

    pub fn resolve_url(&self, alias: &str) -> Option<&str> {
        let key = alias.trim().to_lowercase();
        self.allowed_urls.get(&key).map(String::as_str)
    }
}

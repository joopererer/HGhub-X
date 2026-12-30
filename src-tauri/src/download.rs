//! 下载引擎：直链（MP4/MKV）与 HLS（m3u8 + AES-128 + FFmpeg 无损合并）。
//!
//! 职责边界：
//! - 通过 `PluginHost` / `hghub-hpp` 的 `prepare_media` 解析剧集播放会话；
//!   回环代理自动附带插件声明的 `Referer`、`Origin`、`User-Agent`、Cookie 与代理策略。
//! - 每个任务在遇到 403 时最多自动重新解析 1 次流地址，防止死循环请求。
//! - 状态与配置落盘至应用数据目录（`downloads.json`、`download_settings.json`），
//!   重启后未完成任务统一恢复为 `paused`。

use crate::plugins::PluginHost;
use aes::cipher::{block_padding::Pkcs7, BlockDecryptMut, KeyIvInit};
use futures_util::StreamExt;
use once_cell::sync::Lazy;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::{
    atomic::{AtomicBool, AtomicU64, Ordering},
    Arc, Mutex, RwLock,
};
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use tauri::{AppHandle, Emitter, Manager};
use tokio::io::AsyncWriteExt;
use tokio::sync::Semaphore;
use tokio_util::sync::CancellationToken;
use url::Url;

type Aes128CbcDec = cbc::Decryptor<aes::Aes128>;

const TASK_CONCURRENCY_MIN: usize = 1;
const TASK_CONCURRENCY_MAX: usize = 5;
const TASK_CONCURRENCY_DEFAULT: usize = 3;
const HLS_CONCURRENCY_MIN: usize = 1;
const HLS_CONCURRENCY_MAX: usize = 8;
const HLS_CONCURRENCY_DEFAULT: usize = 6;
const MIN_VALID_VIDEO_BYTES: u64 = 1024;
const SEG_TIMEOUT: Duration = Duration::from_secs(45);
const PLAYLIST_TIMEOUT: Duration = Duration::from_secs(25);
const EMIT_INTERVAL_MS: u64 = 250;
const CANCELED_ERR: &str = "__dl_canceled__";
const REFRESH_403_ERR: &str = "__dl_refresh_403__";

fn now_ts() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

fn clamp_concurrency(value: usize) -> usize {
    value.clamp(TASK_CONCURRENCY_MIN, TASK_CONCURRENCY_MAX)
}

fn clamp_hls_concurrency(value: usize) -> usize {
    value.clamp(HLS_CONCURRENCY_MIN, HLS_CONCURRENCY_MAX)
}

/* ───────────────────────── 数据模型 ───────────────────────── */

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct DownloadSettings {
    #[serde(default)]
    pub download_dir: String,
    #[serde(default)]
    pub ffmpeg_path: String,
    #[serde(default = "default_concurrency")]
    pub concurrency: usize,
    #[serde(default = "default_hls_concurrency")]
    pub hls_concurrency: usize,
}

fn default_concurrency() -> usize {
    TASK_CONCURRENCY_DEFAULT
}

fn default_hls_concurrency() -> usize {
    HLS_CONCURRENCY_DEFAULT
}

impl Default for DownloadSettings {
    fn default() -> Self {
        Self {
            download_dir: String::new(),
            ffmpeg_path: String::new(),
            concurrency: TASK_CONCURRENCY_DEFAULT,
            hls_concurrency: HLS_CONCURRENCY_DEFAULT,
        }
    }
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct EpisodeDownload {
    pub episode_id: String,
    #[serde(default)]
    pub playlist_id: Option<String>,
    #[serde(default)]
    pub label: String,
    #[serde(default)]
    pub index: u32,
    /// queued | downloading | paused | merging | done | error | canceled
    #[serde(default)]
    pub status: String,
    #[serde(default)]
    pub segments_done: u32,
    #[serde(default)]
    pub segments_total: u32,
    #[serde(default)]
    pub bytes: u64,
    #[serde(default)]
    pub total_bytes: u64,
    #[serde(default)]
    pub file_path: String,
    #[serde(default)]
    pub error: String,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct DownloadTask {
    pub id: u64,
    pub plugin_id: String,
    #[serde(default)]
    pub source_name: String,
    pub media_id: String,
    #[serde(default)]
    pub title: String,
    #[serde(default)]
    pub cover: String,
    #[serde(default)]
    pub cover_ref: Option<Value>,
    #[serde(default)]
    pub folder: String,
    /// queued | downloading | paused | merging | done | error | canceled
    #[serde(default)]
    pub status: String,
    #[serde(default)]
    pub episodes: Vec<EpisodeDownload>,
    #[serde(default)]
    pub current_ep_id: String,
    #[serde(default)]
    pub segment: u32,
    #[serde(default)]
    pub segment_total: u32,
    #[serde(default)]
    pub speed: u64,
    #[serde(default)]
    pub error: String,
    #[serde(default)]
    pub created_at: u64,
    #[serde(default)]
    pub updated_at: u64,
    #[serde(default)]
    pub stream_index: usize,
    #[serde(default)]
    pub resolver_id: Option<String>,
    #[serde(skip)]
    sample_bytes: u64,
    #[serde(skip)]
    sample_at: u64,
}

#[derive(Clone, Debug, Deserialize)]
pub struct EnqueueEpisode {
    pub episode_id: String,
    #[serde(default)]
    pub playlist_id: Option<String>,
    #[serde(default)]
    pub label: String,
    #[serde(default)]
    pub index: u32,
}

#[derive(Clone, Debug, Deserialize)]
pub struct DownloadEnqueueInput {
    pub plugin_id: String,
    #[serde(default)]
    pub source_name: String,
    pub media_id: String,
    pub title: String,
    #[serde(default)]
    pub cover: String,
    #[serde(default)]
    pub cover_ref: Option<Value>,
    pub episodes: Vec<EnqueueEpisode>,
    #[serde(default)]
    pub stream_index: Option<usize>,
    #[serde(default)]
    pub resolver_id: Option<String>,
}

#[derive(Clone, Debug, Serialize)]
pub struct FfmpegStatus {
    pub found: bool,
    pub path: String,
}

/* ───────────────────────── 全局状态 ───────────────────────── */

struct DownloadQueue {
    tasks: Vec<DownloadTask>,
    next_id: u64,
    settings: DownloadSettings,
    running: HashSet<u64>,
    tokens: HashMap<u64, CancellationToken>,
    canceled_ids: HashSet<u64>,
    workers: usize,
}

static MANAGER: Lazy<Mutex<DownloadQueue>> = Lazy::new(|| {
    Mutex::new(DownloadQueue {
        tasks: Vec::new(),
        next_id: 1,
        settings: DownloadSettings::default(),
        running: HashSet::new(),
        tokens: HashMap::new(),
        canceled_ids: HashSet::new(),
        workers: 0,
    })
});

static STATE_FILE: Lazy<RwLock<Option<PathBuf>>> = Lazy::new(|| RwLock::new(None));
static SETTINGS_FILE: Lazy<RwLock<Option<PathBuf>>> = Lazy::new(|| RwLock::new(None));
static DEFAULT_DIR: Lazy<RwLock<Option<PathBuf>>> = Lazy::new(|| RwLock::new(None));
static PERSIST_GUARD: Mutex<()> = Mutex::new(());
static LAST_EMIT_MS: AtomicU64 = AtomicU64::new(0);
static REQ_SEQ: AtomicU64 = AtomicU64::new(1);

fn lock_queue() -> std::sync::MutexGuard<'static, DownloadQueue> {
    MANAGER.lock().unwrap_or_else(|e| e.into_inner())
}

fn atomic_write(path: &Path, content: &str) {
    if let Some(parent) = path.parent() {
        let _ = std::fs::create_dir_all(parent);
    }
    let tmp = path.with_extension("json.tmp");
    if std::fs::write(&tmp, content).is_ok() {
        let _ = std::fs::rename(&tmp, path);
    }
}

fn persist_tasks() {
    let _guard = PERSIST_GUARD.lock().unwrap_or_else(|e| e.into_inner());
    let Some(path) = STATE_FILE.read().ok().and_then(|p| p.clone()) else {
        return;
    };
    let tasks = lock_queue().tasks.clone();
    if let Ok(text) = serde_json::to_string(&json!({ "tasks": tasks })) {
        atomic_write(&path, &text);
    }
}

fn persist_settings() {
    let _guard = PERSIST_GUARD.lock().unwrap_or_else(|e| e.into_inner());
    let Some(path) = SETTINGS_FILE.read().ok().and_then(|p| p.clone()) else {
        return;
    };
    let settings = lock_queue().settings.clone();
    if let Ok(text) = serde_json::to_string(&settings) {
        atomic_write(&path, &text);
    }
}

fn emit_tasks_force(app: &AppHandle) {
    LAST_EMIT_MS.store(now_ms(), Ordering::Release);
    let tasks = lock_queue().tasks.clone();
    let _ = app.emit("download://tasks", json!({ "tasks": tasks }));
}

fn emit_tasks_throttled(app: &AppHandle) {
    let now = now_ms();
    let prev = LAST_EMIT_MS.load(Ordering::Acquire);
    if now.saturating_sub(prev) >= EMIT_INTERVAL_MS
        && LAST_EMIT_MS
            .compare_exchange(prev, now, Ordering::AcqRel, Ordering::Acquire)
            .is_ok()
    {
        let tasks = lock_queue().tasks.clone();
        let _ = app.emit("download://tasks", json!({ "tasks": tasks }));
    }
}

fn effective_download_dir() -> PathBuf {
    let configured = lock_queue().settings.download_dir.trim().to_string();
    if !configured.is_empty() {
        return PathBuf::from(configured);
    }
    DEFAULT_DIR
        .read()
        .ok()
        .and_then(|d| d.clone())
        .unwrap_or_else(|| PathBuf::from("downloads"))
}

pub fn bind(app: &AppHandle) {
    let data_dir = match app.path().app_data_dir() {
        Ok(d) => d,
        Err(_) => return,
    };
    let fallback_dl = app
        .path()
        .download_dir()
        .map(|d| d.join("HGhub"))
        .or_else(|_| app.path().video_dir().map(|d| d.join("HGhub")))
        .unwrap_or_else(|_| data_dir.join("downloads"));

    if let Ok(mut d) = DEFAULT_DIR.write() {
        *d = Some(fallback_dl.clone());
    }

    let state_path = data_dir.join("downloads.json");
    let settings_path = data_dir.join("download_settings.json");

    if let Ok(mut p) = STATE_FILE.write() {
        *p = Some(state_path.clone());
    }
    if let Ok(mut p) = SETTINGS_FILE.write() {
        *p = Some(settings_path.clone());
    }

    let mut q = lock_queue();
    if let Ok(text) = std::fs::read_to_string(&settings_path) {
        if let Ok(mut s) = serde_json::from_str::<DownloadSettings>(&text) {
            s.concurrency = clamp_concurrency(s.concurrency);
            s.hls_concurrency = clamp_hls_concurrency(s.hls_concurrency);
            q.settings = s;
        }
    }
    if q.settings.download_dir.trim().is_empty() {
        q.settings.download_dir = fallback_dl.to_string_lossy().to_string();
    }

    if let Ok(text) = std::fs::read_to_string(&state_path) {
        if let Ok(v) = serde_json::from_str::<Value>(&text) {
            if let Ok(mut tasks) =
                serde_json::from_value::<Vec<DownloadTask>>(v.get("tasks").cloned().unwrap_or(json!([])))
            {
                let mut max_id = 0u64;
                for t in &mut tasks {
                    max_id = max_id.max(t.id);
                    t.speed = 0;
                    t.sample_bytes = 0;
                    t.sample_at = 0;
                    if matches!(t.status.as_str(), "queued" | "downloading" | "merging") {
                        t.status = "paused".to_string();
                        for ep in &mut t.episodes {
                            if matches!(ep.status.as_str(), "queued" | "downloading" | "merging") {
                                ep.status = "paused".to_string();
                            }
                        }
                    }
                }
                q.tasks = tasks;
                q.next_id = max_id + 1;
            }
        }
    }
}

/* ───────────────────────── 文件名与路径清洗 ───────────────────────── */

fn sanitize_name(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len());
    for ch in raw.chars() {
        if matches!(ch, '\\' | '/' | ':' | '*' | '?' | '"' | '<' | '>' | '|') || (ch as u32) < 0x20
        {
            out.push('_');
        } else {
            out.push(ch);
        }
    }
    let trimmed = out.trim().trim_end_matches(|c| c == '.' || c == ' ');
    let safe = if trimmed.is_empty() || trimmed == "." || trimmed == ".." {
        "未命名".to_string()
    } else {
        trimmed.chars().take(120).collect::<String>()
    };
    #[cfg(target_os = "windows")]
    {
        let upper = safe.to_ascii_uppercase();
        let stem = upper.split('.').next().unwrap_or("");
        if matches!(
            stem,
            "CON"
                | "PRN"
                | "AUX"
                | "NUL"
                | "COM1"
                | "COM2"
                | "COM3"
                | "COM4"
                | "COM5"
                | "COM6"
                | "COM7"
                | "COM8"
                | "COM9"
                | "LPT1"
                | "LPT2"
                | "LPT3"
                | "LPT4"
                | "LPT5"
                | "LPT6"
                | "LPT7"
                | "LPT8"
                | "LPT9"
        ) {
            return format!("_{safe}");
        }
    }
    safe
}

fn is_generic_ep_label(raw: &str) -> bool {
    let trimmed = raw.trim().to_ascii_lowercase();
    if trimmed.is_empty() {
        return true;
    }
    matches!(
        trimmed.as_str(),
        "播放"
            | "正片"
            | "完整版"
            | "高清"
            | "超清"
            | "标清"
            | "蓝光"
            | "hd"
            | "fhd"
            | "1080p"
            | "720p"
            | "4k"
            | "play"
            | "default"
            | "电影"
            | "全集"
            | "立即播放"
            | "在线观看"
    )
}

fn episode_filename(title: &str, episode_count: usize, ep: &EpisodeDownload, ext: &str) -> String {
    let safe_title = sanitize_name(title);
    let raw_label = ep.label.trim();
    if episode_count <= 1 {
        return format!("{safe_title}.{ext}");
    }
    let ep_part = if !is_generic_ep_label(raw_label) {
        sanitize_name(raw_label)
    } else if ep.index > 0 {
        format!("第{:02}集", ep.index)
    } else {
        sanitize_name(&ep.episode_id)
    };
    format!("{safe_title} - {ep_part}.{ext}")
}

/* ───────────────────────── FFmpeg 探测与合并 ───────────────────────── */

fn detect_ffmpeg_path(configured: &str) -> Option<PathBuf> {
    let configured = configured.trim();
    if !configured.is_empty() {
        let p = PathBuf::from(configured);
        if p.is_file() {
            return Some(p);
        }
        return None;
    }

    let bin_name = if cfg!(target_os = "windows") {
        "ffmpeg.exe"
    } else {
        "ffmpeg"
    };

    if let Ok(path_var) = std::env::var("PATH") {
        for dir in std::env::split_paths(&path_var) {
            let candidate = dir.join(bin_name);
            if candidate.is_file() {
                return Some(candidate);
            }
        }
    }

    let mut common: Vec<PathBuf> = Vec::new();
    #[cfg(target_os = "windows")]
    {
        common.push(PathBuf::from(r"C:\ffmpeg\bin\ffmpeg.exe"));
        common.push(PathBuf::from(r"C:\Program Files\ffmpeg\bin\ffmpeg.exe"));
        common.push(PathBuf::from(r"C:\Program Files (x86)\ffmpeg\bin\ffmpeg.exe"));
        if let Ok(local) = std::env::var("LOCALAPPDATA") {
            common.push(PathBuf::from(&local).join(r"Microsoft\WinGet\Links\ffmpeg.exe"));
            common.push(PathBuf::from(&local).join(r"ffmpeg\bin\ffmpeg.exe"));
        }
        if let Ok(profile) = std::env::var("USERPROFILE") {
            common.push(PathBuf::from(&profile).join(r"scoop\shims\ffmpeg.exe"));
        }
    }
    #[cfg(not(target_os = "windows"))]
    {
        common.push(PathBuf::from("/opt/homebrew/bin/ffmpeg"));
        common.push(PathBuf::from("/usr/local/bin/ffmpeg"));
        common.push(PathBuf::from("/usr/bin/ffmpeg"));
        common.push(PathBuf::from("/snap/bin/ffmpeg"));
    }

    common.into_iter().find(|p| p.is_file())
}

async fn merge_segments_ffmpeg(
    ffmpeg: &Path,
    temp_dir: &Path,
    segments: &[PathBuf],
    output: &Path,
) -> Result<(), String> {
    let list_path = temp_dir.join("concat.txt");
    let mut list_content = String::new();
    for seg in segments {
        let escaped = seg.to_string_lossy().replace('\\', "/").replace('\'', "'\\''");
        list_content.push_str(&format!("file '{escaped}'\n"));
    }
    tokio::fs::write(&list_path, list_content)
        .await
        .map_err(|e| format!("写入合并清单失败：{e}"))?;

    let tmp_out = output.with_extension("merging.mp4");
    let _ = tokio::fs::remove_file(&tmp_out).await;

    let mut cmd = tokio::process::Command::new(ffmpeg);
    cmd.args([
        "-y",
        "-hide_banner",
        "-loglevel",
        "error",
        "-f",
        "concat",
        "-safe",
        "0",
        "-i",
    ])
    .arg(&list_path)
    .args(["-c", "copy", "-bsf:a", "aac_adtstoasc"])
    .arg(&tmp_out);

    #[cfg(target_os = "windows")]
    {
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }

    let out = cmd
        .output()
        .await
        .map_err(|e| format!("启动 FFmpeg 失败：{e}"))?;

    if !out.status.success() {
        let _ = tokio::fs::remove_file(&tmp_out).await;
        let stderr = String::from_utf8_lossy(&out.stderr);
        return Err(format!(
            "FFmpeg 合并失败：{}",
            stderr.trim().chars().take(240).collect::<String>()
        ));
    }

    tokio::fs::rename(&tmp_out, output)
        .await
        .map_err(|e| format!("保存合并文件失败：{e}"))?;
    Ok(())
}

/* ───────────────────────── HLS 解析与解密 ───────────────────────── */

#[derive(Clone, Debug)]
struct HlsKey {
    uri: String,
    iv: Option<[u8; 16]>,
}

#[derive(Clone, Debug)]
struct HlsSegment {
    url: String,
    sequence: u64,
    key: Option<HlsKey>,
}

struct MediaPlaylist {
    init_url: Option<String>,
    segments: Vec<HlsSegment>,
}

fn parse_attr(line: &str, name: &str) -> Option<String> {
    let prefix = format!("{name}=");
    let rest = line.split_once(':')?.1;
    let mut i = 0;
    let bytes = rest.as_bytes();
    while i < bytes.len() {
        if rest[i..].starts_with(&prefix) {
            let val_start = i + prefix.len();
            let val_rest = &rest[val_start..];
            if let Some(quoted) = val_rest.strip_prefix('"') {
                let end = quoted.find('"')?;
                return Some(quoted[..end].to_string());
            } else {
                let end = val_rest.find(',').unwrap_or(val_rest.len());
                return Some(val_rest[..end].trim().to_string());
            }
        }
        if bytes[i] == b'"' {
            i += 1;
            while i < bytes.len() && bytes[i] != b'"' {
                i += 1;
            }
        }
        i += 1;
    }
    None
}

fn parse_iv(raw: &str) -> Option<[u8; 16]> {
    let hex = raw.trim().strip_prefix("0x").or_else(|| raw.trim().strip_prefix("0X"))?;
    let padded = format!("{hex:0>32}");
    if padded.len() != 32 {
        return None;
    }
    let mut iv = [0u8; 16];
    for i in 0..16 {
        iv[i] = u8::from_str_radix(&padded[i * 2..i * 2 + 2], 16).ok()?;
    }
    Some(iv)
}

fn pick_master_variant(text: &str, base_url: &Url) -> Option<String> {
    let mut best: Option<(u64, String)> = None;
    let mut pending_bw: Option<u64> = None;
    for raw in text.lines() {
        let line = raw.trim();
        if line.is_empty() {
            continue;
        }
        if line.starts_with("#EXT-X-STREAM-INF") {
            let bw = parse_attr(line, "BANDWIDTH")
                .and_then(|s| s.parse::<u64>().ok())
                .unwrap_or(0);
            pending_bw = Some(bw);
        } else if !line.starts_with('#') {
            if let Some(bw) = pending_bw.take() {
                let resolved = base_url.join(line).map(|u| u.to_string()).unwrap_or_else(|_| line.to_string());
                if best.as_ref().map(|(b, _)| bw >= *b).unwrap_or(true) {
                    best = Some((bw, resolved));
                }
            }
        }
    }
    best.map(|(_, u)| u)
}

fn parse_media_playlist(text: &str, base_url: &Url) -> Result<MediaPlaylist, String> {
    let mut seq = 0u64;
    let mut current_key: Option<HlsKey> = None;
    let mut init_url: Option<String> = None;
    let mut segments = Vec::new();

    for raw in text.lines() {
        let line = raw.trim();
        if line.is_empty() {
            continue;
        }
        if let Some(rest) = line.strip_prefix("#EXT-X-MEDIA-SEQUENCE:") {
            seq = rest.trim().parse::<u64>().unwrap_or(0);
        } else if line.starts_with("#EXT-X-KEY:") {
            let method = parse_attr(line, "METHOD").unwrap_or_default().to_ascii_uppercase();
            if method == "NONE" {
                current_key = None;
            } else if method == "AES-128" {
                let uri = parse_attr(line, "URI").ok_or("AES-128 密钥缺少 URI")?;
                let resolved = base_url.join(&uri).map(|u| u.to_string()).unwrap_or(uri);
                let iv = parse_attr(line, "IV").and_then(|s| parse_iv(&s));
                current_key = Some(HlsKey { uri: resolved, iv });
            } else {
                return Err(format!("暂不支持的 HLS 加密方式：{method}"));
            }
        } else if line.starts_with("#EXT-X-MAP:") {
            if let Some(uri) = parse_attr(line, "URI") {
                init_url = Some(base_url.join(&uri).map(|u| u.to_string()).unwrap_or(uri));
            }
        } else if !line.starts_with('#') {
            let resolved = base_url.join(line).map(|u| u.to_string()).unwrap_or_else(|_| line.to_string());
            segments.push(HlsSegment {
                url: resolved,
                sequence: seq,
                key: current_key.clone(),
            });
            seq += 1;
        }
    }

    if segments.is_empty() {
        return Err("m3u8 中未解析到任何分片".to_string());
    }
    Ok(MediaPlaylist { init_url, segments })
}

fn decrypt_aes128(data: &[u8], key: &[u8], iv: &[u8; 16]) -> Result<Vec<u8>, String> {
    if key.len() != 16 {
        return Err("AES-128 密钥长度无效".to_string());
    }
    let mut buf = data.to_vec();
    let decrypted = Aes128CbcDec::new_from_slices(key, iv)
        .map_err(|_| "AES-128 解密初始化失败".to_string())?
        .decrypt_padded_mut::<Pkcs7>(&mut buf)
        .map_err(|_| "AES-128 解密失败".to_string())?;
    Ok(decrypted.to_vec())
}

/* ───────────────────────── HTTP 客户端（全局连接池复用） ───────────────────────── */

static SEG_CLIENT: Lazy<reqwest::Client> = Lazy::new(|| {
    reqwest::Client::builder()
        .timeout(SEG_TIMEOUT)
        .pool_max_idle_per_host(16)
        .tcp_nodelay(true)
        .no_proxy()
        .build()
        .unwrap_or_else(|_| reqwest::Client::new())
});

static PL_CLIENT: Lazy<reqwest::Client> = Lazy::new(|| {
    reqwest::Client::builder()
        .timeout(PLAYLIST_TIMEOUT)
        .pool_max_idle_per_host(8)
        .tcp_nodelay(true)
        .no_proxy()
        .build()
        .unwrap_or_else(|_| reqwest::Client::new())
});

fn is_error_content_type(ct: &str) -> bool {
    let lower = ct.to_ascii_lowercase();
    lower.contains("text/html")
        || lower.contains("application/json")
        || lower.contains("application/xml")
        || lower.contains("text/xml")
        || lower.starts_with("text/plain")
}

async fn fetch_bytes(
    client: &reqwest::Client,
    url: &str,
    cancel: &CancellationToken,
) -> Result<Vec<u8>, String> {
    tokio::select! {
        _ = cancel.cancelled() => Err(CANCELED_ERR.to_string()),
        res = async {
            let resp = client.get(url).send().await.map_err(|e| format!("请求失败：{e}"))?;
            let status = resp.status();
            if status == reqwest::StatusCode::FORBIDDEN {
                return Err(REFRESH_403_ERR.to_string());
            }
            if !status.is_success() {
                return Err(format!("HTTP {status}"));
            }
            let bytes = resp.bytes().await.map_err(|e| format!("读取响应失败：{e}"))?;
            Ok(bytes.to_vec())
        } => res,
    }
}

/* ───────────────────────── 进度辅助 ───────────────────────── */

fn task_total_bytes(task: &DownloadTask) -> u64 {
    task.episodes.iter().map(|e| e.bytes).sum()
}

fn update_speed(task: &mut DownloadTask) {
    let now = now_ms();
    let total = task_total_bytes(task);
    if task.sample_at == 0 {
        task.sample_at = now;
        task.sample_bytes = total;
        return;
    }
    let dt = now.saturating_sub(task.sample_at);
    if dt >= 400 {
        let delta = total.saturating_sub(task.sample_bytes);
        let instant = (delta as u128 * 1000 / dt as u128) as u64;
        task.speed = if task.speed == 0 {
            instant
        } else {
            (task.speed * 3 + instant) / 4
        };
        task.sample_at = now;
        task.sample_bytes = total;
    }
}

fn set_task_and_ep_status(task_id: u64, ep_id: &str, status: &str, error: Option<String>) {
    let mut q = lock_queue();
    if let Some(t) = q.tasks.iter_mut().find(|t| t.id == task_id) {
        t.status = status.to_string();
        t.updated_at = now_ts();
        if status != "downloading" {
            t.speed = 0;
        }
        if let Some(err) = &error {
            t.error = err.clone();
        }
        if let Some(ep) = t.episodes.iter_mut().find(|e| e.episode_id == ep_id) {
            ep.status = status.to_string();
            if let Some(err) = error {
                ep.error = err;
            }
        }
    }
}

/* ───────────────────────── 单集下载实现 ───────────────────────── */

struct SessionGuard {
    manager: Arc<hghub_hpp::PluginManager>,
    session_id: String,
}

impl Drop for SessionGuard {
    fn drop(&mut self) {
        self.manager.sessions.release(&self.session_id);
    }
}

fn is_hls_format(format: &str, url: &str) -> bool {
    let f = format.to_ascii_lowercase();
    let u = url.to_ascii_lowercase();
    f.contains("hls") || f.contains("m3u8") || u.contains(".m3u8")
}

fn direct_ext(format: &str, url: &str) -> &'static str {
    let f = format.to_ascii_lowercase();
    let u = url.to_ascii_lowercase();
    if f.contains("mkv") || u.contains(".mkv") {
        "mkv"
    } else {
        "mp4"
    }
}

async fn download_direct(
    app: &AppHandle,
    task_id: u64,
    ep: &EpisodeDownload,
    url: &str,
    out_path: &Path,
    cancel: &CancellationToken,
) -> Result<(), String> {
    let client = SEG_CLIENT.clone();
    let part_path = out_path.with_extension(format!(
        "{}.part",
        out_path.extension().and_then(|s| s.to_str()).unwrap_or("mp4")
    ));

    let existing = tokio::fs::metadata(&part_path)
        .await
        .map(|m| m.len())
        .unwrap_or(0);

    let mut req = client.get(url);
    if existing > 0 {
        req = req.header(reqwest::header::RANGE, format!("bytes={existing}-"));
    }

    let resp = tokio::select! {
        _ = cancel.cancelled() => return Err(CANCELED_ERR.to_string()),
        r = req.send() => r.map_err(|e| format!("直链请求失败：{e}"))?,
    };

    let status = resp.status();
    if status == reqwest::StatusCode::FORBIDDEN {
        return Err(REFRESH_403_ERR.to_string());
    }
    if !status.is_success() && status != reqwest::StatusCode::RANGE_NOT_SATISFIABLE {
        return Err(format!("直链返回 HTTP {status}"));
    }
    if let Some(ct) = resp.headers().get(reqwest::header::CONTENT_TYPE).and_then(|v| v.to_str().ok()) {
        if is_error_content_type(ct) {
            return Err(format!("源站返回非视频响应（{ct}），可能是防盗链或地址已失效"));
        }
    }

    let (mut file, mut written, total_bytes) = if status == reqwest::StatusCode::PARTIAL_CONTENT {
        let content_len = resp.content_length().unwrap_or(0);
        let f = tokio::fs::OpenOptions::new()
            .create(true)
            .append(true)
            .open(&part_path)
            .await
            .map_err(|e| format!("打开临时文件失败：{e}"))?;
        (f, existing, existing + content_len)
    } else if status == reqwest::StatusCode::RANGE_NOT_SATISFIABLE && existing > 0 {
        tokio::fs::rename(&part_path, out_path)
            .await
            .map_err(|e| format!("保存文件失败：{e}"))?;
        return Ok(());
    } else {
        let content_len = resp.content_length().unwrap_or(0);
        let f = tokio::fs::File::create(&part_path)
            .await
            .map_err(|e| format!("创建临时文件失败：{e}"))?;
        (f, 0u64, content_len)
    };

    {
        let mut q = lock_queue();
        if let Some(t) = q.tasks.iter_mut().find(|t| t.id == task_id) {
            if let Some(e) = t.episodes.iter_mut().find(|e| e.episode_id == ep.episode_id) {
                e.bytes = written;
                e.total_bytes = total_bytes;
                e.segments_done = 0;
                e.segments_total = 1;
            }
            t.segment = 0;
            t.segment_total = 1;
        }
    }

    let mut stream = resp.bytes_stream();
    loop {
        tokio::select! {
            _ = cancel.cancelled() => {
                let _ = file.flush().await;
                return Err(CANCELED_ERR.to_string());
            }
            chunk = stream.next() => {
                match chunk {
                    Some(Ok(data)) => {
                        file.write_all(&data).await.map_err(|e| format!("写入文件失败：{e}"))?;
                        written += data.len() as u64;
                        {
                            let mut q = lock_queue();
                            if let Some(t) = q.tasks.iter_mut().find(|t| t.id == task_id) {
                                if let Some(e) = t.episodes.iter_mut().find(|e| e.episode_id == ep.episode_id) {
                                    e.bytes = written;
                                    if total_bytes > 0 {
                                        e.total_bytes = total_bytes;
                                    }
                                }
                                update_speed(t);
                            }
                        }
                        emit_tasks_throttled(app);
                    }
                    Some(Err(e)) => {
                        let _ = file.flush().await;
                        return Err(format!("下载中断：{e}"));
                    }
                    None => break,
                }
            }
        }
    }

    file.flush().await.map_err(|e| format!("刷新文件失败：{e}"))?;
    drop(file);
    if written < MIN_VALID_VIDEO_BYTES {
        let _ = tokio::fs::remove_file(&part_path).await;
        return Err(format!("下载文件异常过小（{written} B），可能是源站错误响应而非视频"));
    }
    tokio::fs::rename(&part_path, out_path)
        .await
        .map_err(|e| format!("保存文件失败：{e}"))?;

    {
        let mut q = lock_queue();
        if let Some(t) = q.tasks.iter_mut().find(|t| t.id == task_id) {
            if let Some(e) = t.episodes.iter_mut().find(|e| e.episode_id == ep.episode_id) {
                e.bytes = written;
                e.total_bytes = written;
                e.segments_done = 1;
                e.segments_total = 1;
                e.file_path = out_path.to_string_lossy().to_string();
            }
            t.segment = 1;
            t.segment_total = 1;
        }
    }
    Ok(())
}

async fn download_hls(
    app: &AppHandle,
    task_id: u64,
    ep: &EpisodeDownload,
    playlist_url: &str,
    folder: &Path,
    out_path: &Path,
    cancel: &CancellationToken,
) -> Result<(), String> {
    let pl_client = PL_CLIENT.clone();
    let seg_client = SEG_CLIENT.clone();

    let mut active_url = playlist_url.to_string();
    let mut base_url = Url::parse(&active_url).map_err(|e| format!("无效播放列表地址：{e}"))?;
    let mut text = String::from_utf8(fetch_bytes(&pl_client, &active_url, cancel).await?)
        .map_err(|_| "播放列表编码无效".to_string())?;
    if !text.trim_start().starts_with("#EXTM3U") {
        return Err("源站返回的播放列表无效（可能是错误页或防盗链拦截）".to_string());
    }

    if let Some(variant) = pick_master_variant(&text, &base_url) {
        active_url = variant;
        base_url = Url::parse(&active_url).map_err(|e| format!("无效子播放列表地址：{e}"))?;
        text = String::from_utf8(fetch_bytes(&pl_client, &active_url, cancel).await?)
            .map_err(|_| "子播放列表编码无效".to_string())?;
        if !text.trim_start().starts_with("#EXTM3U") {
            return Err("源站返回的子播放列表无效".to_string());
        }
    }

    let playlist = parse_media_playlist(&text, &base_url)?;
    let total_segs = playlist.segments.len() as u32;

    let temp_dir = folder.join(".tmp").join(sanitize_name(&ep.episode_id));
    tokio::fs::create_dir_all(&temp_dir)
        .await
        .map_err(|e| format!("创建临时分片目录失败：{e}"))?;

    // 预先下载 AES-128 密钥（按 URI 去重缓存）
    let mut key_cache: HashMap<String, Vec<u8>> = HashMap::new();
    for seg in &playlist.segments {
        if let Some(k) = &seg.key {
            if !key_cache.contains_key(&k.uri) {
                let bytes = fetch_bytes(&pl_client, &k.uri, cancel).await?;
                if bytes.len() != 16 {
                    return Err("AES-128 密钥长度无效".to_string());
                }
                key_cache.insert(k.uri.clone(), bytes);
            }
        }
    }
    let key_cache = Arc::new(key_cache);

    let mut ordered_paths: Vec<PathBuf> = Vec::with_capacity(playlist.segments.len() + 1);
    let mut existing_bytes = 0u64;

    if let Some(init_url) = &playlist.init_url {
        let init_path = temp_dir.join("init.mp4");
        if let Ok(meta) = tokio::fs::metadata(&init_path).await {
            if meta.len() > 0 {
                existing_bytes += meta.len();
            } else {
                let data = fetch_bytes(&seg_client, init_url, cancel).await?;
                tokio::fs::write(&init_path, &data)
                    .await
                    .map_err(|e| format!("写入 init 分片失败：{e}"))?;
                existing_bytes += data.len() as u64;
            }
        } else {
            let data = fetch_bytes(&seg_client, init_url, cancel).await?;
            tokio::fs::write(&init_path, &data)
                .await
                .map_err(|e| format!("写入 init 分片失败：{e}"))?;
            existing_bytes += data.len() as u64;
        }
        ordered_paths.push(init_path);
    }

    let mut done_count = 0u32;
    let mut pending: Vec<(usize, HlsSegment, PathBuf)> = Vec::new();
    for (idx, seg) in playlist.segments.iter().enumerate() {
        let seg_path = temp_dir.join(format!("seg_{idx:05}.ts"));
        ordered_paths.push(seg_path.clone());
        if let Ok(meta) = tokio::fs::metadata(&seg_path).await {
            if meta.len() > 0 {
                done_count += 1;
                existing_bytes += meta.len();
                continue;
            }
        }
        pending.push((idx, seg.clone(), seg_path));
    }

    {
        let mut q = lock_queue();
        if let Some(t) = q.tasks.iter_mut().find(|t| t.id == task_id) {
            if let Some(e) = t.episodes.iter_mut().find(|e| e.episode_id == ep.episode_id) {
                e.segments_done = done_count;
                e.segments_total = total_segs;
                e.bytes = existing_bytes;
            }
            t.segment = done_count;
            t.segment_total = total_segs;
        }
    }
    emit_tasks_force(app);

    let hls_conc = clamp_hls_concurrency(lock_queue().settings.hls_concurrency);
    let sem = Arc::new(Semaphore::new(hls_conc));
    let hit_403 = Arc::new(AtomicBool::new(false));
    let ep_id = ep.episode_id.clone();

    let mut tasks = Vec::with_capacity(pending.len());
    for (_idx, seg, seg_path) in pending {
        let sem = sem.clone();
        let client = seg_client.clone();
        let keys = key_cache.clone();
        let cancel = cancel.clone();
        let app = app.clone();
        let ep_id = ep_id.clone();
        let hit_403 = hit_403.clone();

        tasks.push(tokio::spawn(async move {
            let _permit = sem.acquire_owned().await.map_err(|_| CANCELED_ERR.to_string())?;
            if cancel.is_cancelled() {
                return Err(CANCELED_ERR.to_string());
            }
            let mut last_err = String::new();
            let mut data_opt = None;
            for _attempt in 0..2 {
                match fetch_bytes(&client, &seg.url, &cancel).await {
                    Ok(bytes) => {
                        data_opt = Some(bytes);
                        break;
                    }
                    Err(e) if e == CANCELED_ERR => return Err(e),
                    Err(e) if e == REFRESH_403_ERR => {
                        hit_403.store(true, Ordering::Release);
                        return Err(e);
                    }
                    Err(e) => {
                        last_err = e;
                        tokio::time::sleep(Duration::from_millis(350)).await;
                    }
                }
            }
            let mut data = data_opt.ok_or_else(|| format!("分片下载失败：{last_err}"))?;

            if let Some(k) = &seg.key {
                let key_bytes = keys.get(&k.uri).ok_or("缺少 AES-128 密钥")?;
                let iv = k.iv.unwrap_or_else(|| {
                    let mut out = [0u8; 16];
                    out[8..16].copy_from_slice(&seg.sequence.to_be_bytes());
                    out
                });
                data = decrypt_aes128(&data, key_bytes, &iv)?;
            }

            let part_seg = seg_path.with_extension("ts.part");
            tokio::fs::write(&part_seg, &data)
                .await
                .map_err(|e| format!("写入分片失败：{e}"))?;
            tokio::fs::rename(&part_seg, &seg_path)
                .await
                .map_err(|e| format!("提交分片失败：{e}"))?;

            let added = data.len() as u64;
            {
                let mut q = lock_queue();
                if let Some(t) = q.tasks.iter_mut().find(|t| t.id == task_id) {
                    if let Some(e) = t.episodes.iter_mut().find(|e| e.episode_id == ep_id) {
                        e.segments_done += 1;
                        e.bytes += added;
                        t.segment = e.segments_done;
                        t.segment_total = e.segments_total;
                    }
                    update_speed(t);
                }
            }
            emit_tasks_throttled(&app);
            Ok::<(), String>(())
        }));
    }

    let mut first_err: Option<String> = None;
    for handle in tasks {
        match handle.await {
            Ok(Ok(())) => {}
            Ok(Err(e)) => {
                if first_err.is_none() {
                    first_err = Some(e);
                }
            }
            Err(e) => {
                if first_err.is_none() {
                    first_err = Some(format!("分片任务异常：{e}"));
                }
            }
        }
    }

    if cancel.is_cancelled() {
        return Err(CANCELED_ERR.to_string());
    }
    if hit_403.load(Ordering::Acquire) {
        return Err(REFRESH_403_ERR.to_string());
    }
    if let Some(err) = first_err {
        return Err(err);
    }

    // 合并阶段：调用 FFmpeg 无损合并
    let configured_ffmpeg = lock_queue().settings.ffmpeg_path.clone();
    let ffmpeg = detect_ffmpeg_path(&configured_ffmpeg)
        .ok_or_else(|| "未找到 FFmpeg，请在「设置 → 下载」中配置 FFmpeg 路径".to_string())?;

    set_task_and_ep_status(task_id, &ep.episode_id, "merging", None);
    emit_tasks_force(app);

    merge_segments_ffmpeg(&ffmpeg, &temp_dir, &ordered_paths, out_path).await?;

    let final_size = tokio::fs::metadata(out_path)
        .await
        .map(|m| m.len())
        .unwrap_or(0);
    if final_size < MIN_VALID_VIDEO_BYTES {
        let _ = tokio::fs::remove_file(out_path).await;
        return Err(format!("合并后文件异常过小（{final_size} B），可能是分片无效或源站防盗链拦截"));
    }

    {
        let mut q = lock_queue();
        if let Some(t) = q.tasks.iter_mut().find(|t| t.id == task_id) {
            if let Some(e) = t.episodes.iter_mut().find(|e| e.episode_id == ep.episode_id) {
                e.bytes = final_size;
                e.total_bytes = final_size;
                e.file_path = out_path.to_string_lossy().to_string();
            }
        }
    }

    // 自动清理临时分片目录
    let _ = tokio::fs::remove_dir_all(&temp_dir).await;
    let tmp_root = folder.join(".tmp");
    if let Ok(mut entries) = tokio::fs::read_dir(&tmp_root).await {
        if entries.next_entry().await.ok().flatten().is_none() {
            let _ = tokio::fs::remove_dir(&tmp_root).await;
        }
    }

    Ok(())
}

async fn run_episode(
    app: &AppHandle,
    task_id: u64,
    plugin_id: &str,
    media_id: &str,
    title: &str,
    episode_count: usize,
    stream_index: usize,
    resolver_id: Option<String>,
    folder: &Path,
    ep: &EpisodeDownload,
    cancel: &CancellationToken,
) -> Result<(), String> {
    let host = app.state::<PluginHost>();
    let manager = host
        .manager(app)
        .await
        .map_err(|e| format!("无法访问插件宿主：{e}"))?;

    // 每个分片/集遇到 403 最多自动重新解析 1 次
    let mut refreshed_403 = false;
    loop {
        if cancel.is_cancelled() {
            return Err(CANCELED_ERR.to_string());
        }

        let seq = REQ_SEQ.fetch_add(1, Ordering::Relaxed);
        let req_id = format!("dl-{task_id}-{}-{seq}", now_ms());
        let mut args_map = serde_json::Map::new();
        args_map.insert("mediaId".to_string(), json!(media_id));
        args_map.insert("episodeId".to_string(), json!(ep.episode_id));
        args_map.insert(
            "reason".to_string(),
            json!(if refreshed_403 { "refresh" } else { "play" }),
        );
        if let Some(pid) = ep.playlist_id.as_deref().filter(|s| !s.is_empty()) {
            args_map.insert("playlistId".to_string(), json!(pid));
        }
        let args = Value::Object(args_map);
        let prepared = manager
            .prepare_media(plugin_id, args, stream_index, resolver_id.clone(), req_id)
            .await
            .map_err(|e| format!("解析播放地址失败：{e}"))?;

        let _guard = SessionGuard {
            manager: manager.clone(),
            session_id: prepared.session_id.clone(),
        };

        let is_hls = is_hls_format(&prepared.format, &prepared.url);
        let ext = if is_hls {
            "mp4"
        } else {
            direct_ext(&prepared.format, &prepared.url)
        };
        let out_path = folder.join(episode_filename(title, episode_count, ep, ext));

        let result = if is_hls {
            download_hls(app, task_id, ep, &prepared.url, folder, &out_path, cancel).await
        } else {
            download_direct(app, task_id, ep, &prepared.url, &out_path, cancel).await
        };

        match result {
            Ok(()) => return Ok(()),
            Err(e) if e == REFRESH_403_ERR && !refreshed_403 => {
                refreshed_403 = true;
                continue;
            }
            Err(e) if e == REFRESH_403_ERR => {
                return Err("源站持续返回 403（已自动重新解析 1 次仍失败）".to_string());
            }
            Err(e) => return Err(e),
        }
    }
}

/* ───────────────────────── Worker 调度池 ───────────────────────── */

fn spawn_workers(app: &AppHandle) {
    let to_spawn = {
        let mut q = lock_queue();
        let target = clamp_concurrency(q.settings.concurrency);
        let queued_count = q.tasks.iter().filter(|t| t.status == "queued").count();
        let active_plus_needed = q.running.len() + queued_count;
        let desired = target.min(active_plus_needed);
        if q.workers >= desired {
            0
        } else {
            let add = desired - q.workers;
            q.workers += add;
            add
        }
    };
    for _ in 0..to_spawn {
        let app = app.clone();
        tauri::async_runtime::spawn(async move {
            worker_loop(app).await;
        });
    }
}

async fn worker_loop(app: AppHandle) {
    loop {
        let next_job = {
            let mut q = lock_queue();
            if q.running.len() >= clamp_concurrency(q.settings.concurrency) {
                q.workers = q.workers.saturating_sub(1);
                return;
            }
            let pos = q
                .tasks
                .iter()
                .position(|t| t.status == "queued" && !q.running.contains(&t.id));
            match pos {
                Some(i) => {
                    let task_id = q.tasks[i].id;
                    let token = CancellationToken::new();
                    q.tasks[i].status = "downloading".to_string();
                    q.tasks[i].error.clear();
                    q.tasks[i].updated_at = now_ts();
                    q.tasks[i].sample_at = 0;
                    q.tasks[i].sample_bytes = task_total_bytes(&q.tasks[i]);
                    q.running.insert(task_id);
                    q.tokens.insert(task_id, token.clone());
                    Some((q.tasks[i].clone(), token))
                }
                None => {
                    q.workers = q.workers.saturating_sub(1);
                    return;
                }
            }
        };

        let Some((task_snapshot, token)) = next_job else {
            return;
        };
        emit_tasks_force(&app);
        persist_tasks();

        let folder = PathBuf::from(&task_snapshot.folder);
        if let Err(e) = tokio::fs::create_dir_all(&folder).await {
            let mut q = lock_queue();
            if let Some(t) = q.tasks.iter_mut().find(|t| t.id == task_snapshot.id) {
                t.status = "error".to_string();
                t.error = format!("创建下载目录失败：{e}");
                t.updated_at = now_ts();
            }
            q.running.remove(&task_snapshot.id);
            q.tokens.remove(&task_snapshot.id);
            drop(q);
            persist_tasks();
            emit_tasks_force(&app);
            continue;
        }

        let mut had_error = false;
        let mut paused_or_canceled = false;

        for ep in &task_snapshot.episodes {
            if ep.status == "done" {
                continue;
            }
            if token.is_cancelled() {
                paused_or_canceled = true;
                break;
            }
            {
                let mut q = lock_queue();
                if let Some(t) = q.tasks.iter_mut().find(|t| t.id == task_snapshot.id) {
                    t.current_ep_id = ep.episode_id.clone();
                    t.status = "downloading".to_string();
                    t.updated_at = now_ts();
                    if let Some(e) = t.episodes.iter_mut().find(|e| e.episode_id == ep.episode_id) {
                        e.status = "downloading".to_string();
                        e.error.clear();
                    }
                }
            }
            emit_tasks_force(&app);

            let res = run_episode(
                &app,
                task_snapshot.id,
                &task_snapshot.plugin_id,
                &task_snapshot.media_id,
                &task_snapshot.title,
                task_snapshot.episodes.len(),
                task_snapshot.stream_index,
                task_snapshot.resolver_id.clone(),
                &folder,
                ep,
                &token,
            )
            .await;

            match res {
                Ok(()) => {
                    set_task_and_ep_status(task_snapshot.id, &ep.episode_id, "done", Some(String::new()));
                    persist_tasks();
                    emit_tasks_force(&app);
                }
                Err(e) if e == CANCELED_ERR => {
                    paused_or_canceled = true;
                    break;
                }
                Err(e) => {
                    had_error = true;
                    set_task_and_ep_status(task_snapshot.id, &ep.episode_id, "error", Some(e));
                    persist_tasks();
                    emit_tasks_force(&app);
                }
            }
        }

        let mut clean_tmp = false;
        {
            let mut q = lock_queue();
            let was_canceled = q.canceled_ids.remove(&task_snapshot.id);
            q.running.remove(&task_snapshot.id);
            q.tokens.remove(&task_snapshot.id);
            if let Some(t) = q.tasks.iter_mut().find(|t| t.id == task_snapshot.id) {
                t.speed = 0;
                t.updated_at = now_ts();
                if was_canceled {
                    t.status = "canceled".to_string();
                    for ep in &mut t.episodes {
                        if ep.status != "done" {
                            ep.status = "canceled".to_string();
                        }
                    }
                    clean_tmp = true;
                } else if paused_or_canceled {
                    t.status = "paused".to_string();
                    for ep in &mut t.episodes {
                        if matches!(ep.status.as_str(), "downloading" | "merging") {
                            ep.status = "paused".to_string();
                        }
                    }
                } else if had_error || t.episodes.iter().any(|e| e.status == "error") {
                    t.status = "error".to_string();
                    if t.error.is_empty() {
                        t.error = t
                            .episodes
                            .iter()
                            .find(|e| !e.error.is_empty())
                            .map(|e| e.error.clone())
                            .unwrap_or_else(|| "部分集数下载失败".to_string());
                    }
                } else if t.episodes.iter().all(|e| e.status == "done") {
                    t.status = "done".to_string();
                    t.error.clear();
                } else {
                    t.status = "paused".to_string();
                }
            }
        }

        if clean_tmp {
            let _ = tokio::fs::remove_dir_all(folder.join(".tmp")).await;
        }
        persist_tasks();
        emit_tasks_force(&app);
    }
}

/* ───────────────────────── Tauri Commands ───────────────────────── */

#[tauri::command]
pub async fn download_list() -> Result<Value, String> {
    let q = lock_queue();
    let ffmpeg = detect_ffmpeg_path(&q.settings.ffmpeg_path);
    Ok(json!({
        "tasks": q.tasks,
        "settings": q.settings,
        "ffmpeg": FfmpegStatus {
            found: ffmpeg.is_some(),
            path: ffmpeg.map(|p| p.to_string_lossy().to_string()).unwrap_or_default(),
        }
    }))
}

#[tauri::command]
pub async fn download_enqueue(
    app: AppHandle,
    input: DownloadEnqueueInput,
) -> Result<Value, String> {
    if input.episodes.is_empty() {
        return Err("请至少选择一集".to_string());
    }
    let dl_root = effective_download_dir();
    let folder = dl_root.join(sanitize_name(&input.title));
    let folder_str = folder.to_string_lossy().to_string();

    let (task_id, added, skipped) = {
        let mut q = lock_queue();
        let existing_idx = q.tasks.iter().position(|t| {
            t.plugin_id == input.plugin_id
                && t.media_id == input.media_id
                && t.status != "canceled"
        });
        let now = now_ts();
        if let Some(idx) = existing_idx {
            let task = &mut q.tasks[idx];
            let mut added = 0usize;
            let mut skipped = 0usize;
            for ep in input.episodes {
                if let Some(found) = task.episodes.iter_mut().find(|e| e.episode_id == ep.episode_id)
                {
                    let done_exists = found.status == "done"
                        && (found.file_path.is_empty() || Path::new(&found.file_path).is_file());
                    let active = matches!(
                        found.status.as_str(),
                        "queued" | "downloading" | "merging" | "paused"
                    );
                    if done_exists || active {
                        skipped += 1;
                    } else {
                        found.status = "queued".to_string();
                        found.error.clear();
                        added += 1;
                    }
                } else {
                    task.episodes.push(EpisodeDownload {
                        episode_id: ep.episode_id,
                        playlist_id: ep.playlist_id,
                        label: ep.label,
                        index: ep.index,
                        status: "queued".to_string(),
                        segments_done: 0,
                        segments_total: 0,
                        bytes: 0,
                        total_bytes: 0,
                        file_path: String::new(),
                        error: String::new(),
                    });
                    added += 1;
                }
            }
            if !input.cover.is_empty() && task.cover.is_empty() {
                task.cover = input.cover;
            }
            if input.cover_ref.is_some() && task.cover_ref.is_none() {
                task.cover_ref = input.cover_ref;
            }
            if !input.source_name.is_empty() {
                task.source_name = input.source_name;
            }
            if added > 0 && task.status != "downloading" && task.status != "merging" {
                task.status = "queued".to_string();
                task.error.clear();
            }
            task.updated_at = now;
            (task.id, added, skipped)
        } else {
            let id = q.next_id;
            q.next_id += 1;
            let count = input.episodes.len();
            let episodes = input
                .episodes
                .into_iter()
                .map(|ep| EpisodeDownload {
                    episode_id: ep.episode_id,
                    playlist_id: ep.playlist_id,
                    label: ep.label,
                    index: ep.index,
                    status: "queued".to_string(),
                    segments_done: 0,
                    segments_total: 0,
                    bytes: 0,
                    total_bytes: 0,
                    file_path: String::new(),
                    error: String::new(),
                })
                .collect();
            q.tasks.insert(
                0,
                DownloadTask {
                    id,
                    plugin_id: input.plugin_id,
                    source_name: input.source_name,
                    media_id: input.media_id,
                    title: input.title,
                    cover: input.cover,
                    cover_ref: input.cover_ref,
                    folder: folder_str,
                    status: "queued".to_string(),
                    episodes,
                    current_ep_id: String::new(),
                    segment: 0,
                    segment_total: 0,
                    speed: 0,
                    error: String::new(),
                    created_at: now,
                    updated_at: now,
                    stream_index: input.stream_index.unwrap_or(0),
                    resolver_id: input.resolver_id,
                    sample_bytes: 0,
                    sample_at: 0,
                },
            );
            (id, count, 0usize)
        }
    };

    if added > 0 {
        persist_tasks();
        emit_tasks_force(&app);
        spawn_workers(&app);
    }
    Ok(json!({ "id": task_id, "added": added, "skipped": skipped }))
}

#[tauri::command]
pub async fn download_pause(app: AppHandle, id: u64) -> Result<(), String> {
    let token = {
        let mut q = lock_queue();
        let token = q.tokens.get(&id).cloned();
        if let Some(t) = q.tasks.iter_mut().find(|t| t.id == id) {
            if matches!(t.status.as_str(), "queued" | "downloading" | "merging") {
                t.status = "paused".to_string();
                t.speed = 0;
                t.updated_at = now_ts();
                for ep in &mut t.episodes {
                    if matches!(ep.status.as_str(), "queued" | "downloading" | "merging") {
                        ep.status = "paused".to_string();
                    }
                }
            }
        }
        token
    };
    if let Some(t) = token {
        t.cancel();
    }
    persist_tasks();
    emit_tasks_force(&app);
    Ok(())
}

#[tauri::command]
pub async fn download_resume(app: AppHandle, id: u64) -> Result<(), String> {
    {
        let mut q = lock_queue();
        if let Some(t) = q.tasks.iter_mut().find(|t| t.id == id) {
            if matches!(t.status.as_str(), "paused" | "error" | "canceled") {
                t.status = "queued".to_string();
                t.error.clear();
                t.updated_at = now_ts();
                for ep in &mut t.episodes {
                    if ep.status != "done" {
                        ep.status = "queued".to_string();
                        ep.error.clear();
                    }
                }
            }
        }
    }
    persist_tasks();
    emit_tasks_force(&app);
    spawn_workers(&app);
    Ok(())
}

#[tauri::command]
pub async fn download_cancel(app: AppHandle, id: u64) -> Result<(), String> {
    let (token, folder_to_clean) = {
        let mut q = lock_queue();
        let token = q.tokens.get(&id).cloned();
        let mut clean = None;
        if token.is_some() {
            q.canceled_ids.insert(id);
        }
        if let Some(t) = q.tasks.iter_mut().find(|t| t.id == id) {
            t.status = "canceled".to_string();
            t.speed = 0;
            t.updated_at = now_ts();
            for ep in &mut t.episodes {
                if ep.status != "done" {
                    ep.status = "canceled".to_string();
                }
            }
            if token.is_none() {
                clean = Some(PathBuf::from(&t.folder).join(".tmp"));
            }
        }
        (token, clean)
    };
    if let Some(t) = token {
        t.cancel();
    }
    if let Some(tmp) = folder_to_clean {
        let _ = tokio::fs::remove_dir_all(tmp).await;
    }
    persist_tasks();
    emit_tasks_force(&app);
    Ok(())
}

#[tauri::command]
pub async fn download_remove(
    app: AppHandle,
    id: u64,
    delete_files: bool,
) -> Result<(), String> {
    let (token, removed_task) = {
        let mut q = lock_queue();
        let token = q.tokens.get(&id).cloned();
        if token.is_some() {
            q.canceled_ids.insert(id);
        }
        let task = q
            .tasks
            .iter()
            .position(|t| t.id == id)
            .map(|i| q.tasks.remove(i));
        (token, task)
    };
    if let Some(t) = token {
        t.cancel();
    }
    if delete_files {
        if let Some(task) = removed_task {
            for ep in &task.episodes {
                if !ep.file_path.is_empty() {
                    let _ = tokio::fs::remove_file(&ep.file_path).await;
                }
            }
            let folder = PathBuf::from(&task.folder);
            let _ = tokio::fs::remove_dir_all(folder.join(".tmp")).await;
            if let Ok(mut entries) = tokio::fs::read_dir(&folder).await {
                if entries.next_entry().await.ok().flatten().is_none() {
                    let _ = tokio::fs::remove_dir(&folder).await;
                }
            }
        }
    }
    persist_tasks();
    emit_tasks_force(&app);
    Ok(())
}

#[tauri::command]
pub async fn download_pause_all(app: AppHandle) -> Result<(), String> {
    let tokens: Vec<CancellationToken> = {
        let mut q = lock_queue();
        let tokens = q.tokens.values().cloned().collect();
        for t in &mut q.tasks {
            if matches!(t.status.as_str(), "queued" | "downloading" | "merging") {
                t.status = "paused".to_string();
                t.speed = 0;
                t.updated_at = now_ts();
                for ep in &mut t.episodes {
                    if matches!(ep.status.as_str(), "queued" | "downloading" | "merging") {
                        ep.status = "paused".to_string();
                    }
                }
            }
        }
        tokens
    };
    for t in tokens {
        t.cancel();
    }
    persist_tasks();
    emit_tasks_force(&app);
    Ok(())
}

#[tauri::command]
pub async fn download_resume_all(app: AppHandle) -> Result<usize, String> {
    let resumed = {
        let mut q = lock_queue();
        let mut count = 0usize;
        for t in &mut q.tasks {
            if matches!(t.status.as_str(), "paused" | "error") {
                t.status = "queued".to_string();
                t.error.clear();
                t.updated_at = now_ts();
                for ep in &mut t.episodes {
                    if ep.status != "done" {
                        ep.status = "queued".to_string();
                        ep.error.clear();
                    }
                }
                count += 1;
            }
        }
        count
    };
    persist_tasks();
    emit_tasks_force(&app);
    spawn_workers(&app);
    Ok(resumed)
}

#[tauri::command]
pub async fn download_settings_get() -> Result<Value, String> {
    let q = lock_queue();
    let ffmpeg = detect_ffmpeg_path(&q.settings.ffmpeg_path);
    Ok(json!({
        "settings": q.settings,
        "ffmpeg": FfmpegStatus {
            found: ffmpeg.is_some(),
            path: ffmpeg.map(|p| p.to_string_lossy().to_string()).unwrap_or_default(),
        }
    }))
}

#[tauri::command]
pub async fn download_settings_set(
    app: AppHandle,
    download_dir: Option<String>,
    ffmpeg_path: Option<String>,
    concurrency: Option<usize>,
    hls_concurrency: Option<usize>,
) -> Result<Value, String> {
    let (settings, ffmpeg) = {
        let mut q = lock_queue();
        if let Some(dir) = download_dir {
            let trimmed = dir.trim();
            if trimmed.is_empty() {
                if let Some(def) = DEFAULT_DIR.read().ok().and_then(|d| d.clone()) {
                    q.settings.download_dir = def.to_string_lossy().to_string();
                }
            } else {
                q.settings.download_dir = trimmed.to_string();
            }
        }
        if let Some(fp) = ffmpeg_path {
            q.settings.ffmpeg_path = fp.trim().to_string();
        }
        if let Some(c) = concurrency {
            q.settings.concurrency = clamp_concurrency(c);
        }
        if let Some(hc) = hls_concurrency {
            q.settings.hls_concurrency = clamp_hls_concurrency(hc);
        }
        let ffmpeg = detect_ffmpeg_path(&q.settings.ffmpeg_path);
        (q.settings.clone(), ffmpeg)
    };
    persist_settings();
    spawn_workers(&app);
    Ok(json!({
        "settings": settings,
        "ffmpeg": FfmpegStatus {
            found: ffmpeg.is_some(),
            path: ffmpeg.map(|p| p.to_string_lossy().to_string()).unwrap_or_default(),
        }
    }))
}

#[tauri::command]
pub async fn download_pick_dir(app: AppHandle) -> Result<Option<String>, String> {
    #[cfg(not(any(target_os = "android", target_os = "ios")))]
    {
        use tauri_plugin_dialog::DialogExt;
        tauri::async_runtime::spawn_blocking(move || {
            app.dialog()
                .file()
                .blocking_pick_folder()
                .map(|p| p.to_string())
        })
        .await
        .map_err(|e| format!("打开目录选择器失败：{e}"))
    }
    #[cfg(any(target_os = "android", target_os = "ios"))]
    {
        let _ = app;
        Err("移动端暂不支持选择自定义下载目录".to_string())
    }
}

#[tauri::command]
pub async fn download_pick_ffmpeg(app: AppHandle) -> Result<Option<String>, String> {
    use tauri_plugin_dialog::DialogExt;
    tauri::async_runtime::spawn_blocking(move || {
        let builder = app.dialog().file();
        #[cfg(target_os = "windows")]
        let builder = builder.add_filter("FFmpeg", &["exe"]);
        builder.blocking_pick_file().map(|p| p.to_string())
    })
    .await
    .map_err(|e| format!("打开文件选择器失败：{e}"))
}

#[tauri::command]
pub async fn download_detect_ffmpeg() -> Result<FfmpegStatus, String> {
    let configured = lock_queue().settings.ffmpeg_path.clone();
    let ffmpeg = detect_ffmpeg_path(&configured);
    Ok(FfmpegStatus {
        found: ffmpeg.is_some(),
        path: ffmpeg
            .map(|p| p.to_string_lossy().to_string())
            .unwrap_or_default(),
    })
}

#[tauri::command]
pub async fn download_open_dir(app: AppHandle, path: String) -> Result<(), String> {
    use tauri_plugin_opener::OpenerExt;
    let target = if path.trim().is_empty() {
        effective_download_dir()
    } else {
        let p = PathBuf::from(&path);
        if p.is_file() {
            p.parent().map(|d| d.to_path_buf()).unwrap_or(p)
        } else {
            p
        }
    };
    if !target.exists() {
        let _ = std::fs::create_dir_all(&target);
    }
    app.opener()
        .open_path(target.to_string_lossy().to_string(), None::<&str>)
        .map_err(|e| format!("无法打开目录：{e}"))
}

#[tauri::command]
pub async fn download_open_external(app: AppHandle, path: String) -> Result<(), String> {
    use tauri_plugin_opener::OpenerExt;
    let p = PathBuf::from(&path);
    if !p.is_file() {
        return Err("本地文件不存在或已被移动".to_string());
    }
    app.opener()
        .open_path(p.to_string_lossy().to_string(), None::<&str>)
        .map_err(|e| format!("无法用系统播放器打开：{e}"))
}

#[derive(Clone, Debug, Serialize)]
pub struct DiskInfo {
    pub path: String,
    pub downloaded_bytes: u64,
    pub free_bytes: u64,
    pub total_bytes: u64,
}

#[cfg(target_os = "windows")]
fn query_fs_space(dir: &Path) -> (u64, u64) {
    use std::os::windows::ffi::OsStrExt;
    #[link(name = "kernel32")]
    extern "system" {
        fn GetDiskFreeSpaceExW(
            lp_directory_name: *const u16,
            lp_free_bytes_available: *mut u64,
            lp_total_number_of_bytes: *mut u64,
            lp_total_number_of_free_bytes: *mut u64,
        ) -> i32;
    }
    let probe = if dir.exists() {
        dir
    } else {
        dir.ancestors().find(|p| p.exists()).unwrap_or(dir)
    };
    let wide: Vec<u16> = probe
        .as_os_str()
        .encode_wide()
        .chain(std::iter::once(0))
        .collect();
    let mut avail = 0u64;
    let mut total = 0u64;
    let mut free = 0u64;
    let ok = unsafe { GetDiskFreeSpaceExW(wide.as_ptr(), &mut avail, &mut total, &mut free) };
    if ok != 0 {
        (avail, total)
    } else {
        (0, 0)
    }
}

#[cfg(not(target_os = "windows"))]
fn query_fs_space(_dir: &Path) -> (u64, u64) {
    (0, 0)
}

#[tauri::command]
pub async fn download_disk_info() -> Result<DiskInfo, String> {
    let dir = effective_download_dir();
    let downloaded_bytes: u64 = {
        let q = lock_queue();
        q.tasks
            .iter()
            .flat_map(|t| t.episodes.iter())
            .filter(|e| e.status == "done")
            .map(|e| {
                if !e.file_path.is_empty() {
                    std::fs::metadata(&e.file_path)
                        .map(|m| m.len())
                        .unwrap_or(e.bytes)
                } else {
                    e.bytes
                }
            })
            .sum()
    };
    let (free_bytes, total_bytes) = query_fs_space(&dir);
    Ok(DiskInfo {
        path: dir.to_string_lossy().to_string(),
        downloaded_bytes,
        free_bytes,
        total_bytes,
    })
}

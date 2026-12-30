/* 下载状态：监听 Rust 侧 download://tasks 事件，跨页面共享任务列表、设置与 FFmpeg 状态。 */
import { useSyncExternalStore } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import type { ImageRef } from "./plugins/protocol";

export type DownloadStatus = "queued" | "downloading" | "paused" | "merging" | "done" | "error" | "canceled";

export interface DownloadSettings {
  download_dir: string;
  ffmpeg_path: string;
  concurrency: number;
  hls_concurrency: number;
}

export interface FfmpegStatus {
  found: boolean;
  path: string;
}

export interface EpisodeDownload {
  episode_id: string;
  playlist_id?: string | null;
  label: string;
  index: number;
  status: DownloadStatus;
  segments_done: number;
  segments_total: number;
  bytes: number;
  total_bytes: number;
  file_path: string;
  error: string;
}

export interface DownloadTask {
  id: number;
  plugin_id: string;
  source_name: string;
  media_id: string;
  title: string;
  cover: string;
  cover_ref?: ImageRef | null;
  folder: string;
  status: DownloadStatus;
  episodes: EpisodeDownload[];
  current_ep_id: string;
  segment: number;
  segment_total: number;
  speed: number;
  error: string;
  created_at: number;
  updated_at: number;
  stream_index: number;
  resolver_id?: string | null;
}

export interface EnqueueEpisodeInput {
  episode_id: string;
  playlist_id?: string | null;
  label: string;
  index: number;
}

export interface DownloadEnqueueInput {
  plugin_id: string;
  source_name: string;
  media_id: string;
  title: string;
  cover: string;
  cover_ref?: ImageRef | null;
  episodes: EnqueueEpisodeInput[];
  stream_index?: number;
  resolver_id?: string | null;
}

type Snapshot = {
  tasks: DownloadTask[];
  settings: DownloadSettings;
  ffmpeg: FfmpegStatus;
  ready: boolean;
};

let snapshot: Snapshot = {
  tasks: [],
  settings: { download_dir: "", ffmpeg_path: "", concurrency: 3, hls_concurrency: 6 },
  ffmpeg: { found: false, path: "" },
  ready: false,
};

const listeners = new Set<() => void>();
const notify = () => listeners.forEach((fn) => fn());

function updateSnapshot(patch: Partial<Snapshot>) {
  snapshot = { ...snapshot, ...patch };
  notify();
}

export function subscribeDownloads(fn: () => void) {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

export function useDownloadTasks(): DownloadTask[] {
  return useSyncExternalStore(subscribeDownloads, () => snapshot.tasks, () => snapshot.tasks);
}

export function useDownloadSettings(): DownloadSettings {
  return useSyncExternalStore(subscribeDownloads, () => snapshot.settings, () => snapshot.settings);
}

export function useFfmpegStatus(): FfmpegStatus {
  return useSyncExternalStore(subscribeDownloads, () => snapshot.ffmpeg, () => snapshot.ffmpeg);
}

export function useActiveDownloadCount(): number {
  return useSyncExternalStore(
    subscribeDownloads,
    () => snapshot.tasks.filter((t) => t.status === "queued" || t.status === "downloading" || t.status === "merging").length,
    () => 0,
  );
}

let initPromise: Promise<void> | null = null;
let _unlisten: UnlistenFn | null = null;

export async function refreshDownloads(): Promise<void> {
  try {
    const res = await invoke<{ tasks: DownloadTask[]; settings: DownloadSettings; ffmpeg: FfmpegStatus }>("download_list");
    updateSnapshot({
      tasks: Array.isArray(res.tasks) ? res.tasks : [],
      settings: res.settings ?? snapshot.settings,
      ffmpeg: res.ffmpeg ?? snapshot.ffmpeg,
      ready: true,
    });
  } catch {
    if (!snapshot.ready) updateSnapshot({ ready: true });
  }
}

export function initDownloadStore(): Promise<void> {
  if (initPromise) return initPromise;
  initPromise = (async () => {
    try {
      _unlisten = await listen<{ tasks?: DownloadTask[] }>("download://tasks", (e) => {
        if (Array.isArray(e.payload?.tasks)) {
          updateSnapshot({ tasks: e.payload.tasks, ready: true });
        }
      });
    } catch {
      // 浏览器预览环境无 Tauri 事件系统
    }
    await refreshDownloads();
  })();
  return initPromise;
}

export interface EnqueueResult {
  id: number;
  added: number;
  skipped: number;
}

export async function enqueueDownload(input: DownloadEnqueueInput): Promise<EnqueueResult> {
  void initDownloadStore();
  const res = await invoke<{ id: number; added?: number; skipped?: number }>("download_enqueue", { input });
  await refreshDownloads();
  return {
    id: res.id,
    added: typeof res.added === "number" ? res.added : input.episodes.length,
    skipped: typeof res.skipped === "number" ? res.skipped : 0,
  };
}

export async function pauseDownload(id: number): Promise<void> {
  await invoke("download_pause", { id });
  await refreshDownloads();
}

export async function resumeDownload(id: number): Promise<void> {
  await invoke("download_resume", { id });
  await refreshDownloads();
}

export async function cancelDownload(id: number): Promise<void> {
  await invoke("download_cancel", { id });
  await refreshDownloads();
}

export async function removeDownload(id: number, deleteFiles: boolean): Promise<void> {
  await invoke("download_remove", { id, deleteFiles });
  await refreshDownloads();
}

export async function pauseAllDownloads(): Promise<void> {
  await invoke("download_pause_all");
  await refreshDownloads();
}

export async function resumeAllDownloads(): Promise<void> {
  await invoke("download_resume_all");
  await refreshDownloads();
}

export async function saveDownloadSettings(patch: Partial<DownloadSettings>): Promise<{ settings: DownloadSettings; ffmpeg: FfmpegStatus }> {
  const res = await invoke<{ settings: DownloadSettings; ffmpeg: FfmpegStatus }>("download_settings_set", {
    downloadDir: patch.download_dir,
    ffmpegPath: patch.ffmpeg_path,
    concurrency: patch.concurrency,
    hlsConcurrency: patch.hls_concurrency,
  });
  updateSnapshot({ settings: res.settings, ffmpeg: res.ffmpeg });
  return res;
}

export async function pickDownloadDir(): Promise<string | null> {
  return invoke<string | null>("download_pick_dir");
}

export async function pickFfmpegBinary(): Promise<string | null> {
  return invoke<string | null>("download_pick_ffmpeg");
}

export async function detectFfmpeg(): Promise<FfmpegStatus> {
  const ffmpeg = await invoke<FfmpegStatus>("download_detect_ffmpeg");
  updateSnapshot({ ffmpeg });
  return ffmpeg;
}

export async function openDownloadDir(path: string): Promise<void> {
  await invoke("download_open_dir", { path });
}

export async function openLocalExternal(path: string): Promise<void> {
  await invoke("download_open_external", { path });
}

export interface DiskInfo {
  path: string;
  downloaded_bytes: number;
  free_bytes: number;
  total_bytes: number;
}

export async function getDownloadDiskInfo(): Promise<DiskInfo> {
  return invoke<DiskInfo>("download_disk_info");
}

/* ── 格式化与进度计算 ── */

export function formatBytes(bytes: number | undefined): string {
  const v = Number(bytes) || 0;
  if (v <= 0) return "0 B";
  const units = ["B", "KB", "MB", "GB", "TB"];
  let n = v;
  let i = 0;
  while (n >= 1024 && i < units.length - 1) {
    n /= 1024;
    i += 1;
  }
  return `${n >= 100 || i === 0 ? Math.round(n) : n.toFixed(1)} ${units[i]}`;
}

export function formatSpeed(bytesPerSec: number | undefined): string {
  const v = Number(bytesPerSec) || 0;
  return v > 0 ? `${formatBytes(v)}/s` : "";
}

export function taskBytes(task: DownloadTask): number {
  return task.episodes.reduce((sum, ep) => sum + (Number(ep.bytes) || 0), 0);
}

export function taskProgress(task: DownloadTask): number {
  const total = task.episodes.length;
  if (!total) return 0;
  let acc = 0;
  for (const ep of task.episodes) {
    if (ep.status === "done") acc += 1;
    else if (ep.status === "merging") acc += 0.98;
    else if (ep.segments_total > 1) acc += Math.min(0.97, ep.segments_done / ep.segments_total);
    else if (ep.total_bytes > 0) acc += Math.min(0.97, ep.bytes / ep.total_bytes);
  }
  return Math.round((acc / total) * 100);
}

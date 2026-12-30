/* 全局「最近播放/当前播放」轻量快照，供右下角悬浮迷你恢复条使用。 */
import { useSyncExternalStore } from "react";
import type { ImageRef } from "./plugins/protocol";

const STORAGE_KEY = "hpp.resumePlayback.v1";

export interface ResumePlaybackSnapshot {
  pluginId: string;
  mediaId: string;
  title: string;
  cover?: string;
  coverRef?: ImageRef;
  playlistId: string;
  episodeId: string;
  episodeLabel: string;
  positionSec: number;
  durationSec: number;
  updatedAt: number;
}

function readInitial(): ResumePlaybackSnapshot | null {
  try {
    const raw = JSON.parse(localStorage.getItem(STORAGE_KEY) || "null");
    if (
      raw &&
      typeof raw === "object" &&
      typeof raw.pluginId === "string" &&
      typeof raw.mediaId === "string" &&
      typeof raw.episodeId === "string" &&
      typeof raw.title === "string"
    ) {
      return raw as ResumePlaybackSnapshot;
    }
  } catch {
    // 忽略存储读取失败
  }
  return null;
}

let current: ResumePlaybackSnapshot | null = readInitial();
const listeners = new Set<() => void>();
const notify = () => listeners.forEach((fn) => fn());

export function setResumeSnapshot(snap: ResumePlaybackSnapshot): void {
  current = snap;
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(snap));
  } catch {
    // 忽略存储写入失败
  }
  notify();
}

export function clearResumeSnapshot(): void {
  current = null;
  try {
    localStorage.removeItem(STORAGE_KEY);
  } catch {
    // 忽略存储删除失败
  }
  notify();
}

export function useResumeSnapshot(): ResumePlaybackSnapshot | null {
  return useSyncExternalStore(
    (fn) => {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    () => current,
    () => null,
  );
}

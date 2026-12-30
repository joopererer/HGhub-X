import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { fmtTime } from "../format";
import { useStore } from "../store";
import { clearResumeSnapshot, useResumeSnapshot } from "../resumePlayback";
import { useAssetUrls } from "../plugins/MediaCards";
import { IClose, IPlayF } from "../icons";

const POS_KEY = "hpp.miniResumePos.v1";
const SNAP_THRESHOLD = 48;
const DRAG_THRESHOLD = 4;
const AUTO_COLLAPSE_MS = 3000;
const SAFE_TOP = 44;
const SAFE_MARGIN = 12;

interface MiniPosState {
  x: number | null;
  y: number | null;
  collapsed: boolean;
  side: "left" | "right";
}

const DEFAULT_POS: MiniPosState = { x: null, y: null, collapsed: false, side: "right" };

function readPos(): MiniPosState {
  try {
    const raw = JSON.parse(localStorage.getItem(POS_KEY) || "null");
    if (raw && typeof raw === "object") {
      return {
        x: typeof raw.x === "number" && Number.isFinite(raw.x) ? raw.x : null,
        y: typeof raw.y === "number" && Number.isFinite(raw.y) ? raw.y : null,
        collapsed: raw.collapsed === true,
        side: raw.side === "left" ? "left" : "right",
      };
    }
  } catch {
    // 忽略存储读取失败
  }
  return DEFAULT_POS;
}

function savePos(pos: MiniPosState) {
  try {
    localStorage.setItem(POS_KEY, JSON.stringify(pos));
  } catch {
    // 忽略存储写入失败
  }
}

function clampCoord(x: number, y: number, w: number, h: number) {
  const maxX = Math.max(SAFE_MARGIN, window.innerWidth - w - SAFE_MARGIN);
  const maxY = Math.max(SAFE_TOP, window.innerHeight - h - SAFE_MARGIN);
  return {
    x: Math.min(maxX, Math.max(SAFE_MARGIN, x)),
    y: Math.min(maxY, Math.max(SAFE_TOP, y)),
  };
}

export default function MiniResumeBar() {
  const app = useStore();
  const snap = useResumeSnapshot();
  const [broken, setBroken] = useState(false);
  const [pos, setPos] = useState<MiniPosState>(readPos);
  const [dragging, setDragging] = useState(false);
  const [hovered, setHovered] = useState(false);
  const barRef = useRef<HTMLElement>(null);
  const collapseTimerRef = useRef<number | null>(null);
  const dragRef = useRef<{
    pointerId: number;
    startX: number;
    startY: number;
    originX: number;
    originY: number;
    moved: boolean;
  } | null>(null);

  const coverAssets = useMemo(
    () => (snap?.coverRef ? [snap.coverRef] : []),
    [snap?.coverRef],
  );
  const coverUrls = useAssetUrls(snap?.pluginId || "", coverAssets);
  const coverSrc = coverUrls[0] || snap?.cover;

  useEffect(() => { setBroken(false); }, [coverSrc]);

  const clearCollapseTimer = useCallback(() => {
    if (collapseTimerRef.current !== null) {
      window.clearTimeout(collapseTimerRef.current);
      collapseTimerRef.current = null;
    }
  }, []);

  const updatePos = useCallback((next: MiniPosState | ((prev: MiniPosState) => MiniPosState)) => {
    setPos((prev) => {
      const value = typeof next === "function" ? next(prev) : next;
      savePos(value);
      return value;
    });
  }, []);

  const top = app.stack[app.stack.length - 1];
  const hidden =
    !snap ||
    app.watching ||
    top?.kind === "media" ||
    top?.kind === "localPlayer";

  // 靠边位置且无悬停、未拖动时，3 秒后自动收起为贴边小胶囊
  useEffect(() => {
    clearCollapseTimer();
    if (hidden || pos.collapsed || dragging || hovered) return;

    const el = barRef.current;
    const rect = el?.getBoundingClientRect();
    const nearLeft = rect ? rect.left <= SNAP_THRESHOLD : pos.x !== null && pos.x <= SNAP_THRESHOLD;
    const nearRight = rect
      ? window.innerWidth - rect.right <= SNAP_THRESHOLD
      : pos.x === null && pos.side === "right";

    if (!nearLeft && !nearRight) return;

    collapseTimerRef.current = window.setTimeout(() => {
      const curRect = barRef.current?.getBoundingClientRect();
      const side: "left" | "right" = curRect
        ? curRect.left + curRect.width / 2 < window.innerWidth / 2 ? "left" : "right"
        : pos.side;
      const y = curRect
        ? clampCoord(curRect.left, curRect.top, curRect.width, curRect.height).y
        : pos.y;
      updatePos({ x: null, y, collapsed: true, side });
    }, AUTO_COLLAPSE_MS);

    return clearCollapseTimer;
  }, [hidden, pos.collapsed, pos.x, pos.y, pos.side, dragging, hovered, clearCollapseTimer, updatePos]);

  // 窗口尺寸变化时约束悬浮条在安全区域内
  useEffect(() => {
    const onResize = () => {
      const el = barRef.current;
      const w = el?.offsetWidth || 320;
      const h = el?.offsetHeight || 66;
      setPos((prev) => {
        if (prev.y === null && prev.x === null) return prev;
        const clamped = clampCoord(
          prev.x ?? window.innerWidth - w - 20,
          prev.y ?? window.innerHeight - h - 20,
          w,
          h,
        );
        const next: MiniPosState = prev.collapsed
          ? { ...prev, y: clamped.y }
          : { ...prev, x: clamped.x, y: clamped.y };
        savePos(next);
        return next;
      });
    };
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, []);

  useEffect(() => clearCollapseTimer, [clearCollapseTimer]);

  if (hidden) return null;

  const progressText = snap.durationSec > 0
    ? `${fmtTime(snap.positionSec)} / ${fmtTime(snap.durationSec)}`
    : fmtTime(snap.positionSec);
  const pct = snap.durationSec > 0
    ? Math.min(100, Math.max(0, (snap.positionSec / snap.durationSec) * 100))
    : 0;

  const resume = () => {
    app.push({
      kind: "media",
      pluginId: snap.pluginId,
      mediaId: snap.mediaId,
      start: {
        playlistId: snap.playlistId,
        episodeId: snap.episodeId,
        positionSec: Math.max(0, Math.floor(snap.positionSec)),
      },
    });
  };

  const expandFromEdge = () => {
    clearCollapseTimer();
    setPos((prev) => {
      if (!prev.collapsed) return prev;
      const next: MiniPosState = { ...prev, collapsed: false };
      savePos(next);
      return next;
    });
  };

  const onPointerDown = (e: React.PointerEvent<HTMLElement>) => {
    if (e.button !== 0) return;
    if (!pos.collapsed && (e.target as HTMLElement).closest("button")) return;
    const el = barRef.current;
    if (!el) return;
    clearCollapseTimer();
    const rect = el.getBoundingClientRect();
    dragRef.current = {
      pointerId: e.pointerId,
      startX: e.clientX,
      startY: e.clientY,
      originX: rect.left,
      originY: rect.top,
      moved: false,
    };
    el.setPointerCapture(e.pointerId);
  };

  const onPointerMove = (e: React.PointerEvent<HTMLElement>) => {
    const drag = dragRef.current;
    if (!drag || drag.pointerId !== e.pointerId) return;
    const dx = e.clientX - drag.startX;
    const dy = e.clientY - drag.startY;
    if (!drag.moved && Math.hypot(dx, dy) < DRAG_THRESHOLD) return;
    if (!drag.moved) {
      drag.moved = true;
      setDragging(true);
    }
    const el = barRef.current;
    const w = el?.offsetWidth || 320;
    const h = el?.offsetHeight || 66;
    const next = clampCoord(drag.originX + dx, drag.originY + dy, w, h);
    setPos((prev) => ({ ...prev, x: next.x, y: next.y, collapsed: false }));
  };

  const finishDrag = (e: React.PointerEvent<HTMLElement>) => {
    const drag = dragRef.current;
    if (!drag || drag.pointerId !== e.pointerId) return;
    dragRef.current = null;
    if (barRef.current?.hasPointerCapture(e.pointerId)) {
      barRef.current.releasePointerCapture(e.pointerId);
    }
    setDragging(false);

    if (!drag.moved) {
      if (pos.collapsed) expandFromEdge();
      return;
    }

    const el = barRef.current;
    const rect = el?.getBoundingClientRect();
    const x = rect?.left ?? pos.x ?? window.innerWidth - 340;
    const y = rect?.top ?? pos.y ?? window.innerHeight - 86;
    const w = rect?.width || 320;
    const h = rect?.height || 66;
    const clamped = clampCoord(x, y, w, h);

    if (clamped.x <= SNAP_THRESHOLD) {
      updatePos({ x: null, y: clamped.y, collapsed: true, side: "left" });
    } else if (window.innerWidth - (clamped.x + w) <= SNAP_THRESHOLD) {
      updatePos({ x: null, y: clamped.y, collapsed: true, side: "right" });
    } else {
      const side = clamped.x + w / 2 < window.innerWidth / 2 ? "left" : "right";
      updatePos({ x: clamped.x, y: clamped.y, collapsed: false, side });
    }
  };

  // 显式互斥设置 top/bottom 与 left/right，防止收起态被同时拉伸为纵向长条
  const style: React.CSSProperties = {};
  if (pos.collapsed) {
    if (pos.y !== null) {
      style.top = `${pos.y}px`;
      style.bottom = "auto";
    } else {
      style.top = "auto";
      style.bottom = "20px";
    }
    if (pos.side === "left") {
      style.left = "0px";
      style.right = "auto";
    } else {
      style.left = "auto";
      style.right = "0px";
    }
  } else if (pos.x !== null && pos.y !== null) {
    style.left = `${pos.x}px`;
    style.top = `${pos.y}px`;
    style.right = "auto";
    style.bottom = "auto";
  } else if (pos.y !== null) {
    style.top = `${pos.y}px`;
    style.bottom = "auto";
    if (pos.side === "left") {
      style.left = "20px";
      style.right = "auto";
    } else {
      style.right = "20px";
      style.left = "auto";
    }
  }

  return (
    <aside
      ref={barRef}
      style={style}
      className={`mini-resume-bar${pos.collapsed ? ` is-collapsed is-${pos.side}` : ""}${dragging ? " is-dragging" : ""}`}
      aria-label="继续观看"
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={finishDrag}
      onPointerCancel={finishDrag}
      onMouseEnter={() => {
        setHovered(true);
        clearCollapseTimer();
        if (pos.collapsed && !dragging) expandFromEdge();
      }}
      onMouseLeave={() => setHovered(false)}
    >
      {pos.collapsed ? (
        <div className="mini-resume-handle" title={`继续观看：${snap.title}`}>
          <div className="mini-resume-thumb is-mini">
            {coverSrc && !broken ? (
              <img src={coverSrc} alt="" draggable={false} onError={() => setBroken(true)} />
            ) : (
              <span>{[...snap.title].slice(0, 1).join("") || "剧"}</span>
            )}
            <span className="mini-resume-mini-play" aria-hidden="true"><IPlayF size={10} /></span>
          </div>
        </div>
      ) : (
        <>
          <div className="mini-resume-thumb">
            {coverSrc && !broken ? (
              <img src={coverSrc} alt="" draggable={false} onError={() => setBroken(true)} />
            ) : (
              <span>{[...snap.title].slice(0, 1).join("") || "剧"}</span>
            )}
          </div>
          <div className="mini-resume-info">
            <strong className="clamp-1">{snap.title}</strong>
            <span className="clamp-1">
              {snap.episodeLabel ? `${snap.episodeLabel} · ` : ""}{progressText}
            </span>
            {pct > 0 && (
              <div className="mini-resume-progress" aria-hidden="true">
                <div style={{ width: `${pct}%` }} />
              </div>
            )}
          </div>
          <button type="button" className="mini-resume-play" onClick={resume}>
            <IPlayF size={12} />继续播放
          </button>
          <button
            type="button"
            className="mini-resume-close"
            aria-label="关闭继续观看提示"
            title="关闭"
            onClick={clearResumeSnapshot}
          >
            <IClose size={14} />
          </button>
        </>
      )}
    </aside>
  );
}

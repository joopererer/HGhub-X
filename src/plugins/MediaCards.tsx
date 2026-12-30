import { WatchBadge, useObserveWatchCounts, useWorkWatchStatus } from "./WatchBadge";
import type { WatchStatus } from "./watchStatus";
import { IDownload, IHeart, IHeartF, IPlayF } from "../icons";
import { useEffect, useMemo, useState } from "react";
import type { ImageRef, MediaItem } from "./protocol";
import { pluginCommand, releaseMedia } from "./client";
import { libraryKey, useHost } from "./HostContext";
import DownloadPickerDialog, { type DownloadPickerTarget } from "./DownloadPickerDialog";

export function useAssetUrls(pluginId: string, assets: ImageRef[]) {
  const [urls,setUrls]=useState<string[]>([]);
  const encoded=JSON.stringify(assets);
  useEffect(()=>{
    let disposed=false;const sessions:string[]=[];setUrls([]);
    if(assets.length) void (async()=>{
      const result:string[]=[];
      for(let start=0;start<assets.length;start+=200){
        const r=await pluginCommand<{sessionId:string;urls:string[]}>("assets.prepare",{id:pluginId,assets:assets.slice(start,start+200)});
        if(disposed){releaseMedia(r.sessionId);return;}sessions.push(r.sessionId);result.push(...r.urls);
      }
      if(!disposed)setUrls(result);
    })().catch(()=>{for(const id of sessions)releaseMedia(id);});
    return ()=>{disposed=true;for(const id of sessions)releaseMedia(id);};
  },[pluginId,encoded]);return urls;
}

function useFavoriteToggle(pluginId?: string) {
  const host = useHost();
  const favorites = useMemo(() => {
    const map = new Map<string, boolean>();
    if (pluginId) {
      for (const entry of host.library) {
        if (entry.pluginId === pluginId && entry.favorite) map.set(libraryKey(pluginId, entry.mediaId), true);
      }
    }
    return map;
  }, [host.library, pluginId]);
  const isFavorite = (itemId: string) => (pluginId ? !!favorites.get(libraryKey(pluginId, itemId)) : false);
  const toggleFavorite = (item: MediaItem) => {
    if (!pluginId) return;
    void host.put(pluginId, item, { favorite: !isFavorite(item.id) }).catch(() => {});
  };
  return { isFavorite, toggleFavorite };
}

function CardPosterImage({ src, alt, className = "" }: { src?: string; alt?: string; className?: string }) {
  const [loaded, setLoaded] = useState(false);
  useEffect(() => { setLoaded(false); }, [src]);
  if (!src) return null;
  return (
    <img
      src={src}
      alt={alt ?? ""}
      loading="lazy"
      decoding="async"
      onLoad={() => setLoaded(true)}
      className={`card-poster-img ${loaded ? "is-loaded" : ""} ${className}`.trim()}
    />
  );
}

function CardHoverActions({ title, favorite, onPlay, onFavorite, onDownload }: { title: string; favorite: boolean; onPlay: () => void; onFavorite?: () => void; onDownload?: () => void }) {
  return (
    <div className="card-hover-actions" onClick={e => e.stopPropagation()}>
      <button type="button" className="card-action-btn is-primary" aria-label={`播放 ${title}`} title="播放" onClick={onPlay}>
        <IPlayF size={13} />
      </button>
      {onFavorite && (
        <button type="button" className={`card-action-btn ${favorite ? "is-active" : ""}`} aria-label={`${favorite ? "取消收藏" : "收藏"} ${title}`} aria-pressed={favorite} title={favorite ? "已收藏" : "收藏"} onClick={onFavorite}>
          {favorite ? <IHeartF size={13} /> : <IHeart size={13} />}
        </button>
      )}
      <button
        type="button"
        className={`card-action-btn ${onDownload ? "" : "is-placeholder"}`}
        aria-label={onDownload ? `下载 ${title}` : `下载 ${title}（暂未支持）`}
        title={onDownload ? "下载选集" : "下载（暂未支持）"}
        disabled={!onDownload}
        onClick={onDownload}
      >
        <IDownload size={13} />
      </button>
    </div>
  );
}

export default function MediaCards({ pluginId, items, open, landscape=false }: {pluginId:string;items:MediaItem[];open:(item:MediaItem)=>void;landscape?:boolean}) {
  const watchStatus = useWorkWatchStatus();
  const { isFavorite, toggleFavorite } = useFavoriteToggle(pluginId);
  const [dlTarget, setDlTarget] = useState<DownloadPickerTarget | null>(null);
  useObserveWatchCounts(items.map(item => ({ pluginId, item })));
  const assets=items.flatMap(i=>(landscape?i.backdrop||i.cover:i.cover)?[landscape?i.backdrop||i.cover!:i.cover!]:[]);
  const urls=useAssetUrls(pluginId,assets);let n=0;
  return <><div className={`hpp-cards ${landscape?"hpp-landscape":""}`}>{items.map((item,index)=>{
    const cover=(landscape?item.backdrop||item.cover:item.cover)?urls[n++]:undefined;
    const fav = isFavorite(item.id);
    const meta = [item.year,item.type,item.episodeCount?`${item.episodeCount} 集`:null].filter(Boolean).join(" · ");
    return (
      <article className="hpp-media-card group" key={`${item.id}-${index}`}>
        <div className="hpp-poster" onClick={()=>open(item)}>
          {cover ? <CardPosterImage src={cover} alt=""/> : <span>{[...item.title].slice(0,2).join("")}</span>}
          <div className="card-poster-scrim" aria-hidden="true" />
          {item.badge && <small className="card-glass-badge">{item.badge}</small>}
          <WatchBadge status={watchStatus(pluginId, item)}/>
          <CardHoverActions
            title={item.title}
            favorite={fav}
            onPlay={()=>open(item)}
            onFavorite={()=>toggleFavorite(item)}
            onDownload={()=>setDlTarget({ pluginId, mediaId: item.id, title: item.title, cover })}
          />
        </div>
        <button type="button" className="card-title-btn" onClick={()=>open(item)}>
          <strong className="clamp-2">{item.title}</strong>
        </button>
        {meta && <p className="clamp-1">{meta}</p>}
      </article>
    );
  })}</div>{dlTarget && <DownloadPickerDialog target={dlTarget} onClose={()=>setDlTarget(null)}/>}</>;
}

export function RowCard({ v, onOpen, cover, status, favorite = false, onToggleFavorite, onDownload }: { v: MediaItem; onOpen: () => void; cover?: string; status?: WatchStatus; favorite?: boolean; onToggleFavorite?: () => void; onDownload?: () => void }) {
  const badgeText = v.badge || (v.status === "finished" ? "完结" : v.episodeCount ? `${v.episodeCount}集` : v.type || "");
  return (
    <article className="legacy-row-card w-[104px] shrink-0 text-left snap-start group">
      <div className="legacy-row-poster relative w-full rounded-(--r-sm) overflow-hidden bg-s1 elev-1" onClick={onOpen}>
        {cover ? <CardPosterImage src={cover} alt="" className="absolute inset-0 w-full h-full object-cover"/> : <span className="absolute inset-0 grid place-items-center text-mut">{[...v.title].slice(0,2).join("")}</span>}
        <div className="card-poster-scrim absolute inset-0" aria-hidden="true" />
        {badgeText && <span className="card-glass-badge absolute top-2 left-2 px-2 py-0.5 text-[10px] font-medium">{badgeText}</span>}
        <WatchBadge status={status}/>
        <CardHoverActions title={v.title} favorite={favorite} onPlay={onOpen} onFavorite={onToggleFavorite} onDownload={onDownload}/>
        {v.stats?.plays !== undefined && (
          <span className="card-play-count absolute bottom-2 right-2 flex items-center gap-0.5 text-[10px] font-semibold text-white/90 tsh"><IPlayF size={9} />{v.stats.plays}</span>
        )}
      </div>
      <button type="button" className="card-title-btn w-full text-left" onClick={onOpen}>
        <div className="card-row-title mt-2 text-[13px] font-medium text-on clamp-2 leading-snug">{v.title}</div>
      </button>
      {v.tags?.length ? <div className="text-[11px] text-mut clamp-1 mt-0.5">{v.tags.slice(0, 2).join(" · ")}</div> : null}
    </article>
  );
}


export function MediaRow({ pluginId, items, open }: { pluginId: string; items: MediaItem[]; open: (item: MediaItem) => void }) {
  const urls = useAssetUrls(pluginId, items.flatMap(item => item.cover ? [item.cover] : []));
  const watchStatus = useWorkWatchStatus();
  const { isFavorite, toggleFavorite } = useFavoriteToggle(pluginId);
  const [dlTarget, setDlTarget] = useState<DownloadPickerTarget | null>(null);
  useObserveWatchCounts(items.map(item => ({ pluginId, item })));
  let index = 0;
  return <>{items.map(item => {
    const cover = item.cover ? urls[index++] : undefined;
    return <RowCard key={item.id} v={item} status={watchStatus(pluginId, item)}
      favorite={isFavorite(item.id)} onToggleFavorite={() => toggleFavorite(item)}
      onDownload={() => setDlTarget({ pluginId, mediaId: item.id, title: item.title, cover })}
      cover={cover} onOpen={() => open(item)}/>;
  })}{dlTarget && <DownloadPickerDialog target={dlTarget} onClose={()=>setDlTarget(null)}/>}</>;
}

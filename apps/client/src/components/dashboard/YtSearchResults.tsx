"use client";

import { cn, extractFileNameFromUrl } from "@/lib/utils";
import { AudioSourceState, useGlobalStore } from "@/store/global";
import type { YtTrackType } from "@beatsync/shared";
import { ListMusic, Plus, Youtube } from "lucide-react";
import { AnimatePresence, motion } from "motion/react";
import { useRef } from "react";
import { toast } from "sonner";

interface YtSearchResultsProps {
  className?: string;
  onTrackSelect?: () => void;
}

export function YtSearchResults({ className, onTrackSelect }: YtSearchResultsProps) {
  const ytSearchResults = useGlobalStore((state) => state.ytSearchResults);
  const searchQuery = useGlobalStore((state) => state.searchQuery);
  const audioSources = useGlobalStore((state) => state.audioSources);
  const isSearching = useGlobalStore((state) => state.isSearching);
  const ytStreamTrack = useGlobalStore((state) => state.ytStreamTrack);
  const changeAudioSource = useGlobalStore((state) => state.changeAudioSource);
  const broadcastPlay = useGlobalStore((state) => state.broadcastPlay);
  const streamingTracksRef = useRef<Set<string>>(new Set());

  const formatTime = (seconds: number) => {
    if (!seconds || seconds <= 0) return "--:--";
    const mins = Math.floor(seconds / 60);
    const secs = Math.floor(seconds % 60);
    return `${mins}:${secs.toString().padStart(2, "0")}`;
  };

  const handleAddTrack = (track: YtTrackType) => {
    if (streamingTracksRef.current.has(track.id)) return;

    try {
      streamingTracksRef.current.add(track.id);
      setTimeout(() => streamingTracksRef.current.delete(track.id), 3000);

      ytStreamTrack(track);
      toast("Downloading YouTube audio", { description: track.title });
      onTrackSelect?.();
    } catch (error) {
      console.error("Failed to add YouTube track:", error);
      streamingTracksRef.current.delete(track.id);
      toast.error("Failed to add YouTube track");
    }
  };

  const handlePlayQueuedTrack = (sourceState: AudioSourceState) => {
    changeAudioSource(sourceState.source.url);
    broadcastPlay(0);
    onTrackSelect?.();
  };

  if (isSearching) {
    return (
      <motion.div
        initial={{ opacity: 0 }}
        animate={{ opacity: 1 }}
        className="flex flex-col items-center justify-center py-8"
      >
        <div className="size-6 mb-4 relative">
          <svg className="w-full h-full" viewBox="0 0 100 100">
            <circle
              cx="50"
              cy="50"
              r="42"
              fill="none"
              stroke="currentColor"
              strokeWidth="6"
              className="text-neutral-800"
            />
            <motion.circle
              cx="50"
              cy="50"
              r="42"
              fill="none"
              stroke="currentColor"
              strokeWidth="6"
              strokeLinecap="round"
              className="text-red-500"
              strokeDasharray={2 * Math.PI * 42}
              animate={{ strokeDashoffset: [2 * Math.PI * 42, 0] }}
              transition={{ duration: 2, repeat: Infinity, ease: "linear" }}
              style={{ transformOrigin: "center", transform: "rotate(-90deg)" }}
            />
          </svg>
        </div>
        <p className="text-neutral-400 text-xs">Searching YouTube...</p>
      </motion.div>
    );
  }

  if (ytSearchResults?.type === "error") {
    return (
      <motion.div
        initial={{ opacity: 0 }}
        animate={{ opacity: 1 }}
        className="flex flex-col items-center justify-center py-8 px-6 text-center"
      >
        <Youtube className="w-8 h-8 text-neutral-600 mb-3" />
        <h3 className="text-white text-sm font-medium mb-1">YouTube search unavailable</h3>
        <p className="text-neutral-400 text-xs">{ytSearchResults.message}</p>
      </motion.div>
    );
  }

  const query = searchQuery.trim().toLowerCase();
  const queuedTracks = audioSources.filter((sourceState) => {
    const source = sourceState.source;
    const isYouTube = source.provider === "youtube" || source.url.includes("___yt-");
    if (!isYouTube || !query) return false;

    const text = `${source.title ?? ""} ${source.artist ?? ""} ${extractFileNameFromUrl(source.url)}`.toLowerCase();
    return query.split(/\s+/).every((term) => text.includes(term));
  });

  const queuedKeys = new Set(
    queuedTracks.flatMap((sourceState) => [
      sourceState.source.externalId ?? "",
      sourceState.source.externalUrl ?? "",
      sourceState.source.url,
    ])
  );

  const tracks =
    ytSearchResults?.type === "success"
      ? ytSearchResults.response.tracks.filter((track) => !queuedKeys.has(track.id) && !queuedKeys.has(track.url))
      : [];

  if (!queuedTracks.length && !tracks.length) {
    return (
      <motion.div
        initial={{ opacity: 0 }}
        animate={{ opacity: 1 }}
        className="flex flex-col items-center justify-center py-8"
      >
        <Youtube className="w-8 h-8 text-neutral-600 mb-3" />
        <h3 className="text-neutral-300 text-sm font-medium mb-1">No YouTube results</h3>
        <p className="text-neutral-500 text-xs">Try a different search query</p>
      </motion.div>
    );
  }

  return (
    <motion.div initial={{ opacity: 0 }} animate={{ opacity: 1 }} className={cn("space-y-1", className)}>
      {queuedTracks.length > 0 && (
        <div className="px-3 pb-1 pt-1">
          <div className="mb-1 flex items-center gap-1.5 text-[10px] uppercase tracking-wide text-neutral-500">
            <ListMusic className="size-3" />
            In this room
          </div>
          <div className="space-y-1">
            {queuedTracks.map((sourceState, index) => (
              <motion.div
                key={sourceState.source.url}
                initial={{ opacity: 0, filter: "blur(8px)" }}
                animate={{ opacity: 1, filter: "blur(0px)" }}
                transition={{ duration: 0.2, delay: index * 0.03, ease: "easeInOut" }}
                className="group hover:bg-neutral-800 px-3 py-2 transition-all duration-200 cursor-pointer flex items-center gap-3 rounded-md"
                onClick={() => handlePlayQueuedTrack(sourceState)}
              >
                <div className="w-10 h-10 rounded bg-neutral-800 flex items-center justify-center flex-shrink-0">
                  <Youtube className="w-5 h-5 text-red-400" />
                </div>
                <div className="flex-1 min-w-0">
                  <h4 className="font-normal text-white truncate text-sm">
                    {sourceState.source.title ?? extractFileNameFromUrl(sourceState.source.url)}
                  </h4>
                  <p className="text-xs text-neutral-400 truncate">{sourceState.source.artist ?? "YouTube queue"}</p>
                </div>
                <button
                  type="button"
                  aria-label="Play queued track"
                  className="h-6 w-6 flex items-center justify-center rounded opacity-0 group-hover:opacity-100 transition-all duration-200 text-neutral-400 hover:text-white hover:bg-neutral-700"
                >
                  <Plus className="h-3 w-3" />
                </button>
              </motion.div>
            ))}
          </div>
        </div>
      )}

      {tracks.length > 0 && (
        <div className="px-3 pb-1 pt-2">
          <div className="mb-1 flex items-center gap-1.5 text-[10px] uppercase tracking-wide text-neutral-500">
            <Youtube className="size-3" />
            From YouTube
          </div>
        </div>
      )}
      <AnimatePresence>
        {tracks.map((track, index) => (
          <motion.div
            key={track.id}
            initial={{ opacity: 0, filter: "blur(8px)" }}
            animate={{ opacity: 1, filter: "blur(0px)" }}
            exit={{ opacity: 0, filter: "blur(4px)" }}
            transition={{ duration: 0.25, delay: index * 0.04, ease: "easeInOut" }}
            className="group hover:bg-neutral-800 px-3 py-2 transition-all duration-200 cursor-pointer flex items-center gap-3 rounded-md"
            onClick={() => handleAddTrack(track)}
          >
            {track.thumbnail ? (
              // eslint-disable-next-line @next/next/no-img-element -- yt-dlp thumbnail URLs are remote and already sized
              <img
                src={track.thumbnail}
                alt={track.title}
                className="w-10 h-10 rounded object-cover bg-neutral-800 flex-shrink-0"
                onError={(event) => {
                  event.currentTarget.src =
                    "data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='80' height='80' viewBox='0 0 80 80'%3E%3Crect width='80' height='80' fill='%23262626'/%3E%3Cpath d='M25 18h30v44H25z' fill='%23373737'/%3E%3Cpath d='M35 31v18l15-9z' fill='%237a7a7a'/%3E%3C/svg%3E";
                }}
              />
            ) : (
              <div className="w-10 h-10 rounded bg-neutral-800 flex items-center justify-center flex-shrink-0">
                <Youtube className="w-5 h-5 text-neutral-500" />
              </div>
            )}

            <div className="flex-1 min-w-0">
              <h4 className="font-normal text-white truncate text-sm">{track.title}</h4>
              <p className="text-xs text-neutral-400 truncate">{track.channel}</p>
            </div>

            <div className="text-xs text-neutral-500 group-hover:text-neutral-400 transition-colors tabular-nums">
              {formatTime(track.duration)}
            </div>

            <button
              type="button"
              aria-label={`Add ${track.title}`}
              className="h-6 w-6 flex items-center justify-center rounded opacity-0 group-hover:opacity-100 transition-all duration-200 text-neutral-400 hover:text-white hover:bg-neutral-700"
              onClick={(event) => {
                event.stopPropagation();
                handleAddTrack(track);
              }}
            >
              <Plus className="h-3 w-3" />
            </button>
          </motion.div>
        ))}
      </AnimatePresence>
    </motion.div>
  );
}

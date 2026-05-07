import type { ExtractWSRequestFrom } from "@beatsync/shared";
import { IS_DEMO_MODE } from "@/demo";
import { recordPlaybackTransition } from "@/lib/playbackAnalytics";
import { IS_YTDLP_ENABLED } from "@/lib/ytdlp";
import { requireCanMutate } from "@/websocket/middlewares";
import type { HandlerFunction } from "@/websocket/types";
import { ensureYtQueueAhead } from "./handleYtStream";

export const handlePlay: HandlerFunction<ExtractWSRequestFrom["PLAY"]> = ({ ws, message, server }) => {
  const { room } = requireCanMutate(ws);
  const source = room.getAudioSources().find((audioSource) => audioSource.url === message.audioSource);

  if (source) {
    recordPlaybackTransition({
      room,
      roomId: ws.data.roomId,
      clientId: ws.data.clientId,
      nextSource: source,
      isAutoplay: !!message.isAutoplay,
    });
  }

  if (message.isAutoplay) {
    // Autoplay: next track is already preloaded on all clients (via preloadNextAudioSource).
    // Skip audio loading coordination to eliminate the 1-2s gap between songs.
    console.log(`[Autoplay] Skipping audio load coordination for ${message.audioSource}`);
    room.executeImmediatePlay(message, server);
  } else if (IS_DEMO_MODE) {
    // Demo audio is lazy-loaded, so coordinate the selected track before playback.
    room.initiateAudioSourceLoad(message, ws.data.clientId, server, { assumeInitiatorLoaded: false });
  } else {
    // Initiate audio loading for all clients. The play executes after all clients load or timeout.
    room.initiateAudioSourceLoad(message, ws.data.clientId, server);
  }

  if (IS_YTDLP_ENABLED) {
    if (source?.provider === "youtube" && source.externalId && source.externalUrl) {
      void ensureYtQueueAhead({
        room,
        roomId: ws.data.roomId,
        server,
        currentAudioUrl: source.url,
        clientId: ws.data.clientId,
        track: {
          id: source.externalId,
          title: source.title ?? "YouTube audio",
          channel: source.artist ?? "YouTube",
          duration: source.duration ?? 0,
          thumbnail: source.thumbnail ?? "",
          url: source.externalUrl,
        },
        target: 10,
      }).catch((error) => console.error("[yt-dlp] Autoplay queue replenish failed:", error));
    }
  }
};

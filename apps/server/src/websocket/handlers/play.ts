import type { ExtractWSRequestFrom } from "@beatsync/shared";
import { IS_DEMO_MODE } from "@/demo";
import { requireCanMutate } from "@/websocket/middlewares";
import type { HandlerFunction } from "@/websocket/types";

export const handlePlay: HandlerFunction<ExtractWSRequestFrom["PLAY"]> = ({ ws, message, server }) => {
  const { room } = requireCanMutate(ws);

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
};

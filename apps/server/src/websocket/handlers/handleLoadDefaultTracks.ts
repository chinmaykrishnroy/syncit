import { getLocalAudioSources, HAS_LOCAL_AUDIO_LIBRARY } from "@/demo";
import { listObjectsWithPrefix } from "@/lib/r2";
import { sendBroadcast } from "@/utils/responses";
import { requireCanMutate } from "@/websocket/middlewares";
import type { HandlerFunction } from "@/websocket/types";
import type { ExtractWSRequestFrom } from "@beatsync/shared";

export const handleLoadDefaultTracks: HandlerFunction<ExtractWSRequestFrom["LOAD_DEFAULT_TRACKS"]> = async ({
  ws,
  server,
}) => {
  const { room } = requireCanMutate(ws);

  let defaultSources = getLocalAudioSources();

  if (!HAS_LOCAL_AUDIO_LIBRARY) {
    // List default objects from R2 and map to public URLs
    const objects = await listObjectsWithPrefix("default/");
    defaultSources =
      objects?.filter((obj) => !!obj.Key).map((obj) => ({ url: `${process.env.S3_PUBLIC_URL}/${obj.Key}` })) ?? [];
  }

  if (defaultSources.length === 0) return;

  // Existing room sources and simple URL set for dedupe
  const existingUrlSet = new Set(room.getAudioSources().map((s) => s.url));

  // Filter out any defaults already present in the room
  const toAdd = defaultSources.filter((u) => !existingUrlSet.has(u.url));

  if (toAdd.length === 0) {
    console.log(`[${ws.data.roomId}] No new default tracks to add (all already present).`);
    return;
  }

  // Append only new sources
  for (const src of toAdd) {
    room.addAudioSource(src);
  }

  const updated = room.getAudioSources();

  sendBroadcast({
    server,
    roomId: ws.data.roomId,
    message: {
      type: "ROOM_EVENT",
      event: { type: "SET_AUDIO_SOURCES", sources: updated },
    },
  });
};

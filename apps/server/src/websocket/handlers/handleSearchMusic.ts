import { IS_DEMO_MODE } from "@/demo";
import { searchLocalAudioSources } from "@/lib/localSearch";
import { globalManager } from "@/managers";
import { MUSIC_PROVIDER_MANAGER } from "@/managers/MusicProviderManager";
import { sendUnicast } from "@/utils/responses";
import type { HandlerFunction } from "@/websocket/types";
import type { ExtractWSRequestFrom } from "@beatsync/shared";

export const handleSearchMusic: HandlerFunction<ExtractWSRequestFrom["SEARCH_MUSIC"]> = async ({ ws, message }) => {
  try {
    const room = globalManager.getRoom(ws.data.roomId);
    const localData = searchLocalAudioSources({ room, query: message.query, offset: message.offset ?? 0 });

    if (localData.data.tracks.total > 0 || IS_DEMO_MODE || !MUSIC_PROVIDER_MANAGER.isConfigured()) {
      sendUnicast({
        ws,
        message: {
          type: "SEARCH_RESPONSE",
          response: {
            type: "success",
            response: localData,
          },
        },
      });
      return;
    }

    const data = await MUSIC_PROVIDER_MANAGER.search(message.query, message.offset ?? 0);

    sendUnicast({
      ws,
      message: {
        type: "SEARCH_RESPONSE",
        response: {
          type: "success",
          response: data,
        },
      },
    });
  } catch (error) {
    console.error(error);
    sendUnicast({
      ws,
      message: {
        type: "SEARCH_RESPONSE",
        response: {
          type: "error",
          message: "An error occurred while searching",
        },
      },
    });
  }
};

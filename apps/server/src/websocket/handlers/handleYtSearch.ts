import { IS_DEMO_MODE } from "@/demo";
import { IS_YTDLP_ENABLED, YTDLP_SEARCH_LIMIT, isYtDlpAvailable, ytDlpSearch } from "@/lib/ytdlp";
import { sendUnicast } from "@/utils/responses";
import type { HandlerFunction } from "@/websocket/types";
import type { ExtractWSRequestFrom } from "@beatsync/shared";

let availabilityPromise: Promise<boolean> | null = null;

async function getYtDlpAvailability(): Promise<boolean> {
  availabilityPromise ??= isYtDlpAvailable();
  return await availabilityPromise;
}

export const handleYtSearch: HandlerFunction<ExtractWSRequestFrom["YT_SEARCH"]> = async ({ ws, message }) => {
  try {
    if (IS_DEMO_MODE) {
      throw new Error("YouTube search is disabled in demo mode");
    }

    if (!IS_YTDLP_ENABLED) {
      throw new Error("YouTube search is disabled. Set YTDLP_ENABLED=1 to enable it.");
    }

    if (!(await getYtDlpAvailability())) {
      throw new Error("yt-dlp is not installed or is not available on PATH");
    }

    const tracks = await ytDlpSearch(message.query, YTDLP_SEARCH_LIMIT);

    sendUnicast({
      ws,
      message: {
        type: "YT_SEARCH_RESPONSE",
        response: {
          type: "success",
          response: {
            query: message.query,
            tracks,
          },
        },
      },
    });
  } catch (error) {
    console.error("[yt-dlp] Search failed:", error);
    sendUnicast({
      ws,
      message: {
        type: "YT_SEARCH_RESPONSE",
        response: {
          type: "error",
          message: error instanceof Error ? error.message : "YouTube search failed",
        },
      },
    });
  }
};

import { IS_DEMO_MODE } from "@/demo";
import { IS_YTDLP_ENABLED, YTDLP_SEARCH_LIMIT, isYtDlpAvailable, ytDlpSearch } from "@/lib/ytdlp";
import { sendUnicast } from "@/utils/responses";
import type { HandlerFunction } from "@/websocket/types";
import type { ExtractWSRequestFrom, YtTrackType } from "@beatsync/shared";

let availabilityPromise: Promise<boolean> | null = null;
const SEARCH_CACHE_TTL_MS = 5 * 60 * 1000;
const SEARCH_CACHE_MAX_SIZE = 100;
const searchCache = new Map<string, { expiresAt: number; tracks: YtTrackType[] }>();
const inFlightSearches = new Map<string, Promise<YtTrackType[]>>();

async function getYtDlpAvailability(): Promise<boolean> {
  availabilityPromise ??= isYtDlpAvailable().finally(() => {
    availabilityPromise = null;
  });
  const isAvailable = await availabilityPromise;
  if (isAvailable) {
    availabilityPromise = Promise.resolve(true);
  }
  return isAvailable;
}

function normalizeSearchQuery(query: string): string {
  return query.trim().replace(/\s+/g, " ");
}

async function searchWithCache(query: string): Promise<YtTrackType[]> {
  const key = query.toLowerCase();
  const cached = searchCache.get(key);
  const now = Date.now();

  if (cached && cached.expiresAt > now) {
    return cached.tracks;
  }

  const inFlight = inFlightSearches.get(key);
  if (inFlight) return await inFlight;

  const searchPromise = ytDlpSearch(query, YTDLP_SEARCH_LIMIT)
    .then((tracks) => {
      if (searchCache.size >= SEARCH_CACHE_MAX_SIZE) {
        const oldestKey = searchCache.keys().next().value;
        if (oldestKey) searchCache.delete(oldestKey);
      }
      searchCache.set(key, { expiresAt: Date.now() + SEARCH_CACHE_TTL_MS, tracks });
      return tracks;
    })
    .finally(() => {
      inFlightSearches.delete(key);
    });

  inFlightSearches.set(key, searchPromise);
  return await searchPromise;
}

export const handleYtSearch: HandlerFunction<ExtractWSRequestFrom["YT_SEARCH"]> = async ({ ws, message }) => {
  const query = normalizeSearchQuery(message.query);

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

    const tracks = query.length < 2 ? [] : await searchWithCache(query);

    sendUnicast({
      ws,
      message: {
        type: "YT_SEARCH_RESPONSE",
        response: {
          type: "success",
          response: {
            query,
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
          query,
          message: error instanceof Error ? error.message : "YouTube search failed",
        },
      },
    });
  }
};

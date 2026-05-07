import type { AudioSourceType, YtTrackType } from "@beatsync/shared";
import type { ClientDataType } from "@beatsync/shared";

const RECOMMENDER_URL = process.env.RECOMMENDER_URL?.trim() ?? "";
const RECOMMENDER_TIMEOUT_MS = readNumberEnv("RECOMMENDER_TIMEOUT_MS", 2500, 500, 15000);
const HAS_RECOMMENDER = RECOMMENDER_URL.length > 0;

function readNumberEnv(name: string, fallback: number, min: number, max: number): number {
  const parsed = Number(process.env[name]);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.min(max, Math.max(min, Math.floor(parsed)));
}

async function postJson<T>(path: string, body: unknown): Promise<T> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), RECOMMENDER_TIMEOUT_MS);

  try {
    const response = await fetch(`${RECOMMENDER_URL}${path}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
      signal: controller.signal,
    });

    if (!response.ok) {
      throw new Error(`Recommender returned ${response.status}`);
    }

    return (await response.json()) as T;
  } finally {
    clearTimeout(timeout);
  }
}

interface RecommenderContext {
  roomId: string;
  source: AudioSourceType;
  client?: ClientDataType;
}

function getLocation(client?: ClientDataType): ClientDataType["location"] | undefined {
  return client?.location;
}

export function recordPlaybackEvent({
  roomId,
  source,
  client,
  isAutoplay = false,
  startedAtMs,
}: {
  roomId: string;
  source: AudioSourceType;
  client?: ClientDataType;
  isAutoplay?: boolean;
  startedAtMs?: number;
}): void {
  if (!HAS_RECOMMENDER) return;

  void postJson("/events/play", {
    roomId,
    source,
    isAutoplay,
    startedAtMs,
    location: getLocation(client),
  }).catch((error) => {
    console.warn("[recommender] Failed to record playback event:", error);
  });
}

export function recordSkipEvent({
  roomId,
  source,
  client,
  playedMs,
  durationMs,
}: RecommenderContext & { playedMs: number; durationMs?: number }): void {
  if (!HAS_RECOMMENDER) return;

  void postJson("/events/skip", {
    roomId,
    source,
    playedMs,
    durationMs,
    location: getLocation(client),
  }).catch((error) => {
    console.warn("[recommender] Failed to record skip event:", error);
  });
}

export function recordCompleteEvent({
  roomId,
  source,
  client,
  playedMs,
  durationMs,
}: RecommenderContext & { playedMs: number; durationMs?: number }): void {
  if (!HAS_RECOMMENDER) return;

  void postJson("/events/complete", {
    roomId,
    source,
    playedMs,
    durationMs,
    location: getLocation(client),
  }).catch((error) => {
    console.warn("[recommender] Failed to record completion event:", error);
  });
}

function toYtCandidateSource(track: YtTrackType): AudioSourceType {
  return {
    url: track.url,
    provider: "youtube",
    title: track.title,
    artist: track.channel,
    duration: track.duration,
    thumbnail: track.thumbnail,
    externalId: track.id,
    externalUrl: track.url,
  };
}

function toYtTrack(source: AudioSourceType): YtTrackType | null {
  if (source.provider !== "youtube") return null;
  const url = source.externalUrl ?? source.url;
  const id = source.externalId ?? url;
  if (!id || !url) return null;

  return {
    id,
    title: source.title ?? "YouTube audio",
    channel: source.artist ?? "YouTube",
    duration: source.duration ?? 0,
    thumbnail: source.thumbnail ?? "",
    url,
  };
}

export async function rankYtRecommendations({
  seed,
  candidates,
  limit,
  client,
}: {
  seed: AudioSourceType;
  candidates: YtTrackType[];
  limit: number;
  client?: ClientDataType;
}): Promise<YtTrackType[]> {
  if (!HAS_RECOMMENDER || candidates.length <= 1) return candidates.slice(0, limit);

  try {
    const response = await postJson<{ recommendations?: AudioSourceType[] }>("/recommend", {
      seed,
      candidates: candidates.map(toYtCandidateSource),
      provider: "youtube",
      limit,
      location: getLocation(client),
    });

    const ranked = (response.recommendations ?? []).map(toYtTrack).filter((track): track is YtTrackType => !!track);

    return ranked.length > 0 ? ranked.slice(0, limit) : candidates.slice(0, limit);
  } catch (error) {
    console.warn("[recommender] Failed to rank YouTube suggestions:", error);
    return candidates.slice(0, limit);
  }
}

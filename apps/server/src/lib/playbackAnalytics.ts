import { epochNow, type AudioSourceType } from "@beatsync/shared";
import type { RoomManager } from "@/managers/RoomManager";
import { recordCompleteEvent, recordPlaybackEvent, recordSkipEvent } from "@/lib/recommenderClient";

const MIN_SKIP_PLAYED_MS = 10_000;
const COMPLETION_RATIO = 0.8;
const COMPLETION_FALLBACK_MS = 180_000;

function getPlayedMs({
  startedAtMs,
  trackPositionSeconds,
}: {
  startedAtMs: number;
  trackPositionSeconds: number;
}): number {
  const elapsedMs = Math.max(0, epochNow() - startedAtMs);
  return Math.max(0, Math.round(trackPositionSeconds * 1000 + elapsedMs));
}

function shouldCountAsCompletion(playedMs: number, durationMs?: number): boolean {
  if (durationMs && durationMs > 0) {
    return playedMs >= durationMs * COMPLETION_RATIO;
  }

  return playedMs >= COMPLETION_FALLBACK_MS;
}

export function recordPlaybackTransition({
  room,
  roomId,
  clientId,
  nextSource,
  isAutoplay = false,
  startedAtMs,
}: {
  room: RoomManager;
  roomId: string;
  clientId: string;
  nextSource: AudioSourceType;
  isAutoplay?: boolean;
  startedAtMs?: number;
}): void {
  const client = room.getClient(clientId);
  const previousPlayback = room.getPlaybackState();
  const previousSource = room.getAudioSources().find((source) => source.url === previousPlayback.audioSource);

  if (previousPlayback.type === "playing" && previousSource && previousSource.url !== nextSource.url) {
    const playedMs = getPlayedMs({
      startedAtMs: previousPlayback.serverTimeToExecute,
      trackPositionSeconds: previousPlayback.trackPositionSeconds,
    });
    const durationMs = previousSource.duration ? Math.round(previousSource.duration * 1000) : undefined;

    if (isAutoplay || shouldCountAsCompletion(playedMs, durationMs)) {
      recordCompleteEvent({ roomId, source: previousSource, client, playedMs, durationMs });
    } else if (playedMs >= MIN_SKIP_PLAYED_MS) {
      recordSkipEvent({ roomId, source: previousSource, client, playedMs, durationMs });
    }
  }

  recordPlaybackEvent({
    roomId,
    source: nextSource,
    client,
    isAutoplay,
    startedAtMs,
  });
}

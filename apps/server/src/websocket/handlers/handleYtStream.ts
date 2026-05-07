import { IS_DEMO_MODE } from "@/demo";
import {
  createLocalUploadUrls,
  generateHashedAudioFileName,
  getLocalUploadFilePath,
  HAS_LOCAL_UPLOAD_STORAGE,
  saveLocalFile,
} from "@/lib/localUpload";
import { recordPlaybackTransition } from "@/lib/playbackAnalytics";
import { rankYtRecommendations } from "@/lib/recommenderClient";
import { uploadFile, validateR2Config } from "@/lib/r2";
import {
  IS_YTDLP_ENABLED,
  IS_YTDLP_PREFETCH_ENABLED,
  YTDLP_MAX_PREFETCH,
  YTDLP_SUGGESTION_TARGET,
  ytDlpDownload,
  ytDlpSuggestions,
} from "@/lib/ytdlp";
import { globalManager } from "@/managers";
import type { RoomManager } from "@/managers/RoomManager";
import { sendBroadcast } from "@/utils/responses";
import type { BunServer } from "@/utils/websocket";
import type { HandlerFunction } from "@/websocket/types";
import type { AudioSourceType, ExtractWSRequestFrom, PlayActionType, YtTrackType } from "@beatsync/shared";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

interface DownloadContext {
  room: RoomManager;
  roomId: string;
  server: BunServer;
  track: YtTrackType;
}

interface DownloadResult {
  added: boolean;
  audioUrl: string;
  source: AudioSourceType;
}

type StreamJobStatus = "started" | "ready" | "error";

interface StreamJobDetails {
  status?: StreamJobStatus;
  message?: string;
  trackTitle?: string;
}

function sendStreamJobUpdate(
  room: RoomManager,
  roomId: string,
  server: BunServer,
  details: StreamJobDetails = {}
): void {
  sendBroadcast({
    server,
    roomId,
    message: {
      type: "STREAM_JOB_UPDATE",
      activeJobCount: room.getActiveStreamJobCount(),
      ...details,
    },
  });
}

function getPublicYtErrorMessage(error: unknown): string {
  const message = error instanceof Error ? error.message : "";
  if (/no audio|private|unavailable|copyright|sign in|age/i.test(message)) {
    return "This YouTube result cannot be downloaded. Try another result.";
  }

  if (/timed out/i.test(message)) {
    return "YouTube download timed out. Try again or choose another result.";
  }

  return "Could not download this YouTube track. Try another result.";
}

function sendAudioSources(room: RoomManager, roomId: string, server: BunServer): void {
  sendBroadcast({
    server,
    roomId,
    message: {
      type: "ROOM_EVENT",
      event: {
        type: "SET_AUDIO_SOURCES",
        sources: room.getAudioSources(),
      },
    },
  });
}

function toYtAudioSource(track: YtTrackType, audioUrl: string): AudioSourceType {
  return {
    url: audioUrl,
    provider: "youtube",
    title: track.title,
    artist: track.channel,
    duration: track.duration,
    thumbnail: track.thumbnail,
    externalId: track.id,
    externalUrl: track.url,
  };
}

function isYtSource(source: AudioSourceType): boolean {
  return source.provider === "youtube" || source.url.includes("___yt-");
}

function addSourceIfMissing(room: RoomManager, roomId: string, server: BunServer, source: AudioSourceType): boolean {
  if (room.getAudioSources().some((existing) => existing.url === source.url)) {
    return false;
  }

  room.addAudioSource(source);
  sendAudioSources(room, roomId, server);
  return true;
}

async function storeDownloadedTrack({
  roomId,
  track,
  downloadedPath,
}: {
  roomId: string;
  track: YtTrackType;
  downloadedPath: string;
}): Promise<string> {
  const fileName = generateHashedAudioFileName(`${track.title || "youtube-audio"}.mp3`, track.url || track.id);

  if (HAS_LOCAL_UPLOAD_STORAGE) {
    const bytes = await Bun.file(downloadedPath).arrayBuffer();
    return await saveLocalFile(bytes, roomId, fileName);
  }

  const r2Validation = validateR2Config();
  if (!r2Validation.isValid) {
    throw new Error("No audio storage configured. Set LOCAL_UPLOAD_DIR or R2 credentials.");
  }

  return await uploadFile(downloadedPath, roomId, fileName);
}

async function getExistingLocalTrackUrl(roomId: string, track: YtTrackType): Promise<string | null> {
  if (!HAS_LOCAL_UPLOAD_STORAGE) return null;

  const fileName = generateHashedAudioFileName(`${track.title || "youtube-audio"}.mp3`, track.url || track.id);
  const filePath = getLocalUploadFilePath(roomId, fileName);

  if (!(await Bun.file(filePath).exists())) return null;
  return createLocalUploadUrls(roomId, fileName).publicUrl;
}

async function downloadAndAddYtTrack({ room, roomId, server, track }: DownloadContext): Promise<DownloadResult | null> {
  const jobKey = `yt:${track.id || track.url}`;

  if (room.hasActiveStreamJob(jobKey)) {
    console.log(`[yt-dlp] Job already active for ${jobKey} in room ${roomId}`);
    return null;
  }

  const existingLocalUrl = await getExistingLocalTrackUrl(roomId, track);
  if (existingLocalUrl) {
    const source = toYtAudioSource(track, existingLocalUrl);
    const added = addSourceIfMissing(room, roomId, server, source);
    return { added, audioUrl: existingLocalUrl, source };
  }

  let downloadDir: string | null = null;
  room.addStreamJob(jobKey);
  sendStreamJobUpdate(room, roomId, server, { status: "started", trackTitle: track.title });

  try {
    downloadDir = await mkdtemp(path.join(tmpdir(), `beatsync-yt-${roomId}-`));
    console.log(`[yt-dlp] Downloading ${track.title}: ${track.url}`);

    const download = await ytDlpDownload(track.url, downloadDir);
    const hydratedTrack = {
      ...track,
      title: track.title || download.title,
      channel: track.channel || download.channel,
      duration: track.duration || download.duration,
    };
    const audioUrl = await storeDownloadedTrack({
      roomId,
      track: hydratedTrack,
      downloadedPath: download.filePath,
    });

    const source = toYtAudioSource(hydratedTrack, audioUrl);
    console.log(`[yt-dlp] Added ${track.title} to room ${roomId}: ${audioUrl}`);
    const added = addSourceIfMissing(room, roomId, server, source);
    return { added, audioUrl, source };
  } finally {
    if (downloadDir) {
      await rm(downloadDir, { force: true, recursive: true });
    }

    room.removeStreamJob(jobKey);
    sendStreamJobUpdate(room, roomId, server);
  }
}

export async function ensureYtQueueAhead({
  room,
  roomId,
  server,
  track,
  clientId,
  currentAudioUrl,
  target = YTDLP_SUGGESTION_TARGET,
}: DownloadContext & { clientId?: string; currentAudioUrl: string; target?: number }): Promise<void> {
  if (!IS_YTDLP_PREFETCH_ENABLED || YTDLP_SUGGESTION_TARGET <= 0 || YTDLP_MAX_PREFETCH <= 0) return;

  const sources = room.getAudioSources();
  const currentIndex = sources.findIndex((source) => source.url === currentAudioUrl);
  const ytAfterCurrent =
    currentIndex >= 0 ? sources.slice(currentIndex + 1).filter(isYtSource).length : sources.filter(isYtSource).length;
  const missing = Math.max(0, Math.min(target, YTDLP_MAX_PREFETCH) - ytAfterCurrent);
  if (missing <= 0) return;

  const existingKeys = new Set(
    sources.flatMap((source) => [source.url, source.externalId ?? "", source.externalUrl ?? ""]).filter(Boolean)
  );
  const seedSource =
    sources.find((source) => source.url === currentAudioUrl) ?? toYtAudioSource(track, currentAudioUrl);
  const candidates = await ytDlpSuggestions(track, Math.min(25, missing + 10));
  const rankedCandidates = await rankYtRecommendations({
    seed: seedSource,
    candidates,
    limit: Math.min(25, missing + 10),
    client: clientId ? room.getClient(clientId) : undefined,
  });
  let queued = 0;

  for (const candidate of rankedCandidates) {
    if (queued >= missing) break;
    if (existingKeys.has(candidate.id) || existingKeys.has(candidate.url)) continue;

    try {
      const result = await downloadAndAddYtTrack({ room, roomId, server, track: candidate });
      if (result?.added) {
        existingKeys.add(candidate.id);
        existingKeys.add(candidate.url);
        existingKeys.add(result.audioUrl);
        queued++;
      }
    } catch (error) {
      console.error(`[yt-dlp] Failed to prefetch suggestion ${candidate.title}:`, error);
    }
  }
}

function autoplayDownloadedTrack({
  room,
  server,
  audioUrl,
}: {
  room: RoomManager;
  server: BunServer;
  audioUrl: string;
}): void {
  const playAction: PlayActionType = {
    type: "PLAY",
    trackTimeSeconds: 0,
    audioSource: audioUrl,
  };

  room.initiateAudioSourceLoad(playAction, "", server, { assumeInitiatorLoaded: false });
}

export const handleYtStream: HandlerFunction<ExtractWSRequestFrom["YT_STREAM"]> = async ({ ws, message, server }) => {
  if (IS_DEMO_MODE || !IS_YTDLP_ENABLED) return;

  const roomId = ws.data.roomId;
  const room = globalManager.getRoom(roomId);
  if (!room) {
    console.error(`[yt-dlp] Stream failed: Room ${roomId} not found`);
    return;
  }

  try {
    const result = await downloadAndAddYtTrack({ room, roomId, server, track: message.track });
    if (!result) return;

    recordPlaybackTransition({
      room,
      roomId,
      clientId: ws.data.clientId,
      nextSource: result.source,
    });
    autoplayDownloadedTrack({ room, server, audioUrl: result.audioUrl });

    void ensureYtQueueAhead({
      room,
      roomId,
      server,
      track: message.track,
      clientId: ws.data.clientId,
      currentAudioUrl: result.audioUrl,
    }).catch((error) => {
      console.error("[yt-dlp] Suggestion prefetch failed:", error);
    });
  } catch (error) {
    console.error("[yt-dlp] Stream failed:", error);
    sendStreamJobUpdate(room, roomId, server, {
      status: "error",
      trackTitle: message.track.title,
      message: getPublicYtErrorMessage(error),
    });
  }
};

import { IS_DEMO_MODE } from "@/demo";
import {
  createLocalUploadUrls,
  generateHashedAudioFileName,
  getLocalUploadFilePath,
  HAS_LOCAL_UPLOAD_STORAGE,
  saveLocalFile,
} from "@/lib/localUpload";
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
import type { ExtractWSRequestFrom, YtTrackType } from "@beatsync/shared";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

interface DownloadContext {
  room: RoomManager;
  roomId: string;
  server: BunServer;
  track: YtTrackType;
}

function sendStreamJobUpdate(room: RoomManager, roomId: string, server: BunServer): void {
  sendBroadcast({
    server,
    roomId,
    message: {
      type: "STREAM_JOB_UPDATE",
      activeJobCount: room.getActiveStreamJobCount(),
    },
  });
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

function addSourceIfMissing(room: RoomManager, roomId: string, server: BunServer, audioUrl: string): boolean {
  if (room.getAudioSources().some((source) => source.url === audioUrl)) {
    return false;
  }

  room.addAudioSource({ url: audioUrl });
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

async function downloadAndAddYtTrack({ room, roomId, server, track }: DownloadContext): Promise<boolean> {
  const jobKey = `yt:${track.id || track.url}`;

  if (room.hasActiveStreamJob(jobKey)) {
    console.log(`[yt-dlp] Job already active for ${jobKey} in room ${roomId}`);
    return false;
  }

  const existingLocalUrl = await getExistingLocalTrackUrl(roomId, track);
  if (existingLocalUrl) {
    return addSourceIfMissing(room, roomId, server, existingLocalUrl);
  }

  let downloadDir: string | null = null;
  room.addStreamJob(jobKey);
  sendStreamJobUpdate(room, roomId, server);

  try {
    downloadDir = await mkdtemp(path.join(tmpdir(), `beatsync-yt-${roomId}-`));
    console.log(`[yt-dlp] Downloading ${track.title}: ${track.url}`);

    const download = await ytDlpDownload(track.url, downloadDir);
    const audioUrl = await storeDownloadedTrack({
      roomId,
      track: {
        ...track,
        title: track.title || download.title,
        channel: track.channel || download.channel,
        duration: track.duration || download.duration,
      },
      downloadedPath: download.filePath,
    });

    console.log(`[yt-dlp] Added ${track.title} to room ${roomId}: ${audioUrl}`);
    return addSourceIfMissing(room, roomId, server, audioUrl);
  } finally {
    if (downloadDir) {
      await rm(downloadDir, { force: true, recursive: true });
    }

    room.removeStreamJob(jobKey);
    sendStreamJobUpdate(room, roomId, server);
  }
}

async function prefetchYtSuggestions({ room, roomId, server, track }: DownloadContext): Promise<void> {
  if (!IS_YTDLP_PREFETCH_ENABLED || YTDLP_SUGGESTION_TARGET <= 0 || YTDLP_MAX_PREFETCH <= 0) return;

  const target = Math.min(YTDLP_SUGGESTION_TARGET, YTDLP_MAX_PREFETCH);
  const candidates = await ytDlpSuggestions(track, Math.min(25, target + 5));
  let queued = 0;

  for (const candidate of candidates) {
    if (queued >= target) break;

    try {
      const added = await downloadAndAddYtTrack({ room, roomId, server, track: candidate });
      if (added || room.getAudioSources().some((source) => source.url.includes(candidate.id))) {
        queued++;
      }
    } catch (error) {
      console.error(`[yt-dlp] Failed to prefetch suggestion ${candidate.title}:`, error);
    }
  }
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
    await downloadAndAddYtTrack({ room, roomId, server, track: message.track });

    void prefetchYtSuggestions({ room, roomId, server, track: message.track }).catch((error) => {
      console.error("[yt-dlp] Suggestion prefetch failed:", error);
    });
  } catch (error) {
    console.error("[yt-dlp] Stream failed:", error);
  }
};

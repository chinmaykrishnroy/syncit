import { createHash } from "node:crypto";
import { mkdir, rm } from "node:fs/promises";
import path from "node:path";
import { R2_AUDIO_FILE_NAME_DELIMITER } from "@beatsync/shared";
import sanitize from "sanitize-filename";

export const LOCAL_UPLOAD_DIR = process.env.LOCAL_UPLOAD_DIR?.trim() ?? "";
export const HAS_LOCAL_UPLOAD_STORAGE = LOCAL_UPLOAD_DIR.length > 0;

const LOCAL_UPLOAD_ROOT = HAS_LOCAL_UPLOAD_STORAGE ? path.resolve(LOCAL_UPLOAD_DIR) : "";

interface LocalUploadParts {
  roomId: string;
  fileName: string;
}

const AUDIO_CONTENT_TYPES: Record<string, string> = {
  ".flac": "audio/flac",
  ".m4a": "audio/mp4",
  ".mp3": "audio/mpeg",
  ".ogg": "audio/ogg",
  ".wav": "audio/wav",
  ".webm": "video/webm",
};

function ensureLocalUploadStorage(): void {
  if (!HAS_LOCAL_UPLOAD_STORAGE) {
    throw new Error("LOCAL_UPLOAD_DIR is not configured");
  }
}

function assertSafeRoomId(roomId: string): void {
  if (!/^[A-Za-z0-9_-]+$/.test(roomId)) {
    throw new Error(`Invalid room id: ${roomId}`);
  }
}

function assertSafeFileName(fileName: string): void {
  const baseName = path.basename(fileName);
  if (!fileName || fileName !== baseName || fileName.includes("\\") || fileName === "." || fileName === "..") {
    throw new Error(`Invalid file name: ${fileName}`);
  }
}

function ensureWithinRoot(targetPath: string): void {
  const relative = path.relative(LOCAL_UPLOAD_ROOT, targetPath);
  if (relative.startsWith("..") || path.isAbsolute(relative)) {
    throw new Error(`Path escapes LOCAL_UPLOAD_DIR: ${targetPath}`);
  }
}

export function createLocalUploadUrls(roomId: string, fileName: string): { uploadUrl: string; publicUrl: string } {
  assertSafeRoomId(roomId);
  assertSafeFileName(fileName);

  const encodedFileName = encodeURIComponent(fileName);
  const encodedRoomId = encodeURIComponent(roomId);

  return {
    uploadUrl: `/upload/local/room-${encodedRoomId}/${encodedFileName}`,
    publicUrl: `/uploads/room-${encodedRoomId}/${encodedFileName}`,
  };
}

export function parseLocalUploadPath(
  pathname: string,
  prefix: "/upload/local/" | "/uploads/"
): LocalUploadParts | null {
  if (!pathname.startsWith(prefix)) return null;

  const rest = pathname.slice(prefix.length);
  const slashIndex = rest.indexOf("/");
  if (slashIndex <= 0) return null;

  const roomPart = rest.slice(0, slashIndex);
  const encodedFileName = rest.slice(slashIndex + 1);
  if (!roomPart.startsWith("room-") || !encodedFileName) return null;

  try {
    const roomId = decodeURIComponent(roomPart.slice("room-".length));
    const fileName = decodeURIComponent(encodedFileName);

    assertSafeRoomId(roomId);
    assertSafeFileName(fileName);

    return { roomId, fileName };
  } catch {
    return null;
  }
}

export function parseLocalUploadPublicUrl(urlOrPath: string): LocalUploadParts | null {
  try {
    const pathname = urlOrPath.startsWith("/") ? urlOrPath : new URL(urlOrPath).pathname;
    return parseLocalUploadPath(pathname, "/uploads/");
  } catch {
    return null;
  }
}

export function isLocalUploadUrlForRoom(urlOrPath: string, roomId: string): boolean {
  const parts = parseLocalUploadPublicUrl(urlOrPath);
  return parts?.roomId === roomId;
}

export function getLocalUploadRoomDir(roomId: string): string {
  ensureLocalUploadStorage();
  assertSafeRoomId(roomId);

  const roomDir = path.resolve(LOCAL_UPLOAD_ROOT, `room-${roomId}`);
  ensureWithinRoot(roomDir);
  return roomDir;
}

export function getLocalUploadFilePath(roomId: string, fileName: string): string {
  const roomDir = getLocalUploadRoomDir(roomId);
  assertSafeFileName(fileName);

  const filePath = path.resolve(roomDir, fileName);
  const relative = path.relative(roomDir, filePath);
  if (relative.startsWith("..") || path.isAbsolute(relative)) {
    throw new Error(`Path escapes room upload directory: ${filePath}`);
  }

  return filePath;
}

export async function ensureLocalUploadRoomDir(roomId: string): Promise<string> {
  const roomDir = getLocalUploadRoomDir(roomId);
  await mkdir(roomDir, { recursive: true });
  return roomDir;
}

export function generateHashedAudioFileName(originalName: string, hashInput: string): string {
  const extensionRaw = path.extname(originalName).replace(".", "").toLowerCase();
  const extension = extensionRaw || "mp3";
  const nameWithoutExt = originalName.replace(/\.[^/.]+$/, "").replace(/[/\\]/g, "-");
  const hash = createHash("sha256").update(hashInput).digest("hex").slice(0, 16);

  let safeName = sanitize(nameWithoutExt, { replacement: "-" })
    .replace(/\.+/g, "-")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/[. ]+$/g, "");
  if (safeName.length > 180)
    safeName = safeName
      .slice(0, 180)
      .trim()
      .replace(/[. ]+$/g, "");
  if (!safeName) safeName = "audio";

  return `${safeName}${R2_AUDIO_FILE_NAME_DELIMITER}yt-${hash}.${extension}`;
}

export function getLocalUploadContentType(fileName: string): string {
  return AUDIO_CONTENT_TYPES[path.extname(fileName).toLowerCase()] ?? "application/octet-stream";
}

export async function saveLocalFile(
  bytes: Uint8Array | ArrayBuffer,
  roomId: string,
  fileName: string
): Promise<string> {
  await ensureLocalUploadRoomDir(roomId);
  const filePath = getLocalUploadFilePath(roomId, fileName);
  await Bun.write(filePath, bytes);
  return createLocalUploadUrls(roomId, fileName).publicUrl;
}

export async function deleteLocalUploadByPublicUrl(urlOrPath: string, roomId: string): Promise<void> {
  const parts = parseLocalUploadPublicUrl(urlOrPath);
  if (parts?.roomId !== roomId) {
    throw new Error(`Not a local upload for room ${roomId}: ${urlOrPath}`);
  }

  await rm(getLocalUploadFilePath(parts.roomId, parts.fileName), { force: true });
}

export async function deleteLocalRoomUploads(roomId: string): Promise<void> {
  if (!HAS_LOCAL_UPLOAD_STORAGE) return;

  await rm(getLocalUploadRoomDir(roomId), { force: true, recursive: true });
}

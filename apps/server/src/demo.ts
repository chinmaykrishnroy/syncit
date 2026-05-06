import { readdirSync } from "fs";
import { basename, relative, resolve, sep } from "path";
import type { AudioSourceType } from "@beatsync/shared";

export const IS_DEMO_MODE = process.env.DEMO === "1";
export const DEMO_ROOM_ID = "000000";

const AUDIO_DIR_RAW = process.env.LOCAL_AUDIO_DIR ?? process.env.DEMO_AUDIO_DIR ?? (IS_DEMO_MODE ? "./demo-audio" : "");
const AUDIO_DIR = AUDIO_DIR_RAW ? resolve(AUDIO_DIR_RAW) : "";
export const ADMIN_SECRET = process.env.DEMO_ADMIN_SECRET ?? "beatsync";
const AUDIO_EXTENSIONS = new Set([".mp3", ".wav", ".flac", ".ogg", ".m4a"]);
export const HAS_LOCAL_AUDIO_LIBRARY = AUDIO_DIR !== "";

function toAudioId(filePath: string): string {
  return relative(AUDIO_DIR, filePath).split(sep).join("/");
}

function scanAudioFiles(dir: string): string[] {
  const files: string[] = [];

  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const filePath = resolve(dir, entry.name);

    if (entry.isDirectory()) {
      files.push(...scanAudioFiles(filePath));
      continue;
    }

    if (!entry.isFile()) continue;

    const ext = entry.name.slice(entry.name.lastIndexOf(".")).toLowerCase();
    if (AUDIO_EXTENSIONS.has(ext)) {
      files.push(toAudioId(filePath));
    }
  }

  return files.sort((a, b) => a.localeCompare(b));
}

// Local audio is indexed once, then streamed from disk on demand.
export const AUDIO_FILENAMES: string[] = HAS_LOCAL_AUDIO_LIBRARY
  ? (() => {
      try {
        return scanAudioFiles(AUDIO_DIR);
      } catch {
        console.error(`Failed to read local audio directory: ${AUDIO_DIR}`);
        console.error(`Create the directory or set LOCAL_AUDIO_DIR to an existing path.`);
        process.exit(1);
      }
    })()
  : [];

export const AUDIO_DIR_PATH = AUDIO_DIR;
export const AUDIO_FILE_SET = new Set(AUDIO_FILENAMES);

export function getDemoAudioUrl(filename: string): string {
  return `/audio/${encodeURIComponent(filename)}`;
}

export function getDemoAudioSources(): AudioSourceType[] {
  return AUDIO_FILENAMES.map((filename) => ({
    url: getDemoAudioUrl(filename),
    provider: "library",
    title: basename(filename).replace(/\.[^/.]+$/, ""),
  }));
}

export function getLocalAudioSources(): AudioSourceType[] {
  return getDemoAudioSources();
}

export function resolveDemoAudioFilePath(filename: string): string | null {
  const normalized = filename.replace(/\\/g, "/");
  if (!AUDIO_FILE_SET.has(normalized)) return null;
  return resolve(AUDIO_DIR_PATH, ...normalized.split("/"));
}

export function resolveLocalAudioFilePath(filename: string): string | null {
  return resolveDemoAudioFilePath(filename);
}

if (HAS_LOCAL_AUDIO_LIBRARY) {
  console.log(`Local audio library enabled - serving ${AUDIO_FILENAMES.length} files from ${AUDIO_DIR}`);
}

export function isValidAdminSecret(secret: string | null): boolean {
  return ADMIN_SECRET !== "" && secret === ADMIN_SECRET;
}

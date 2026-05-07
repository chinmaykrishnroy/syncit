import { spawn } from "node:child_process";
import { readdir } from "node:fs/promises";
import path from "node:path";
import type { YtTrackType } from "@beatsync/shared";

const YTDLP_BIN_ENV = process.env.YTDLP_BIN?.trim();
const YTDLP_BIN = YTDLP_BIN_ENV && YTDLP_BIN_ENV.length > 0 ? YTDLP_BIN_ENV : "yt-dlp";
const YTDLP_SEARCH_TIMEOUT_MS = readNumberEnv("YTDLP_SEARCH_TIMEOUT_MS", 20_000, 5_000, 120_000);
const YTDLP_DOWNLOAD_TIMEOUT_MS = readNumberEnv("YTDLP_DOWNLOAD_TIMEOUT_MS", 180_000, 30_000, 900_000);

export const IS_YTDLP_ENABLED = readBooleanEnv("YTDLP_ENABLED", false);
export const IS_YTDLP_PREFETCH_ENABLED = readBooleanEnv("YTDLP_PREFETCH_ENABLED", true);
export const YTDLP_SEARCH_LIMIT = readNumberEnv("YTDLP_SEARCH_LIMIT", 10, 1, 25);
export const YTDLP_SUGGESTION_TARGET = readNumberEnv("YTDLP_SUGGESTION_TARGET", 10, 0, 25);
export const YTDLP_MAX_PREFETCH = readNumberEnv("YTDLP_MAX_PREFETCH", 10, 0, 25);

export interface YtDlpDownloadResult {
  filePath: string;
  title: string;
  channel: string;
  duration: number;
}

const DUPLICATE_TITLE_WORDS = new Set([
  "audio",
  "feat",
  "ft",
  "full",
  "hd",
  "hq",
  "karaoke",
  "lyric",
  "lyrical",
  "lyrics",
  "official",
  "song",
  "video",
  "visualizer",
]);

const NON_ARTIST_CHANNEL_WORDS = new Set([
  "channel",
  "entertainment",
  "films",
  "label",
  "lyrics",
  "media",
  "movie",
  "music",
  "official",
  "records",
  "songs",
  "topic",
  "tv",
  "vevo",
]);

const NON_MUSIC_TITLE_WORDS = new Set(["episode", "film", "movie", "scene", "shorts", "trailer"]);

const INDIAN_MEDIA_WORDS = new Set([
  "akshay",
  "arijit",
  "bollywood",
  "hindi",
  "ishtar",
  "katrina",
  "punjabi",
  "shreya",
  "sonymusicsouth",
  "tamil",
  "telugu",
  "tseries",
  "yrf",
  "zee",
]);

interface TrackAnalysis {
  artist: string;
  title: string;
  artistWords: string[];
  titleWords: string[];
  allWords: string[];
  hasIndianMediaSignal: boolean;
}

function readBooleanEnv(name: string, fallback: boolean): boolean {
  const value = process.env[name]?.trim().toLowerCase();
  if (!value) return fallback;
  return ["1", "true", "yes", "on"].includes(value);
}

function readNumberEnv(name: string, fallback: number, min: number, max: number): number {
  const parsed = Number(process.env[name]);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.min(max, Math.max(min, Math.floor(parsed)));
}

async function runYtDlp(args: string[], timeoutMs: number): Promise<{ stdout: string; stderr: string }> {
  return await new Promise((resolve, reject) => {
    const proc = spawn(YTDLP_BIN, args, {
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });

    let stdout = "";
    let stderr = "";
    let settled = false;

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      proc.kill("SIGKILL");
      reject(new Error(`yt-dlp timed out after ${timeoutMs}ms`));
    }, timeoutMs);

    proc.stdout.on("data", (data: Buffer) => {
      stdout += data.toString();
    });

    proc.stderr.on("data", (data: Buffer) => {
      stderr += data.toString();
    });

    proc.on("error", (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(new Error(`yt-dlp is not available: ${error.message}`));
    });

    proc.on("close", (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);

      if (code !== 0) {
        reject(new Error(`yt-dlp exited with code ${code}: ${stderr.trim()}`));
        return;
      }

      resolve({ stdout, stderr });
    });
  });
}

function parseJsonLines(stdout: string): Record<string, unknown>[] {
  const parsed: Record<string, unknown>[] = [];
  for (const line of stdout.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed.startsWith("{")) continue;

    try {
      const value: unknown = JSON.parse(trimmed);
      if (isRecord(value)) parsed.push(value);
    } catch {
      // yt-dlp can mix progress/plain output in rare cases; skip non-JSON lines.
    }
  }
  return parsed;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function asString(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function asNumber(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

function getBestThumbnail(data: Record<string, unknown>): string {
  const direct = asString(data.thumbnail);
  if (direct) return direct;

  if (!Array.isArray(data.thumbnails)) return "";

  const thumbnails = data.thumbnails
    .filter((thumb): thumb is { url: string; height?: number } => {
      return !!thumb && typeof thumb === "object" && typeof (thumb as { url?: unknown }).url === "string";
    })
    .sort((a, b) => (a.height ?? 0) - (b.height ?? 0));

  return thumbnails.length > 0 ? thumbnails[thumbnails.length - 1].url : "";
}

function normalizeVideoUrl(data: Record<string, unknown>): string {
  const webpageUrl = asString(data.webpage_url);
  if (webpageUrl) return webpageUrl;

  const url = asString(data.url);
  if (url.startsWith("http://") || url.startsWith("https://")) return url;

  const id = asString(data.id) || url;
  return id ? `https://www.youtube.com/watch?v=${encodeURIComponent(id)}` : "";
}

function toYtTrack(data: Record<string, unknown>): YtTrackType | null {
  const id = asString(data.id) || asString(data.url);
  const url = normalizeVideoUrl(data);
  const title = asString(data.title) || "Unknown title";

  if (!id || !url) return null;

  return {
    id,
    title,
    channel: asString(data.channel) || asString(data.uploader) || "YouTube",
    duration: asNumber(data.duration),
    thumbnail: getBestThumbnail(data),
    url,
  };
}

function uniqueTracks(tracks: YtTrackType[]): YtTrackType[] {
  const seen = new Set<string>();
  const unique: YtTrackType[] = [];

  for (const track of tracks) {
    const key = track.id || track.url;
    if (seen.has(key)) continue;
    seen.add(key);
    unique.push(track);
  }

  return unique;
}

function normalizeWords(value: string): string[] {
  return value
    .toLowerCase()
    .replace(/\([^)]*\)|\[[^\]]*\]/g, " ")
    .replace(/&/g, " and ")
    .replace(/[^a-z0-9\s]/g, " ")
    .split(/\s+/)
    .map((word) => word.trim())
    .filter((word) => word.length > 1 && !DUPLICATE_TITLE_WORDS.has(word) && !/^\d+$/.test(word));
}

function stripTitleNoise(value: string): string {
  return value
    .replace(/\([^)]*\b(official|audio|video|lyrics?|lyrical|visualizer|hd|hq|remaster(?:ed)?)\b[^)]*\)/gi, " ")
    .replace(/\[[^\]]*\b(official|audio|video|lyrics?|lyrical|visualizer|hd|hq|remaster(?:ed)?)\b[^\]]*\]/gi, " ")
    .replace(/\b(official|full)\s+(music\s+)?(video|audio|song)\b/gi, " ")
    .replace(/\b(lyrics?|lyrical|visualizer|remaster(?:ed)?|hd|hq|4k)\b/gi, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function getTitleParts(value: string): string[] {
  return stripTitleNoise(value)
    .split(/\s+-\s+|\s+\|\s+|\s+:\s+/)
    .map((part) => part.trim())
    .filter(Boolean);
}

function isLikelyLabelChannel(value: string): boolean {
  const words = normalizeWords(value);
  if (words.length === 0) return true;
  if (words.some((word) => NON_ARTIST_CHANNEL_WORDS.has(word))) return true;
  return words.length === 1 && value.length <= 16;
}

function parseArtistAndTitle(value: string): { artist: string; title: string } {
  const parts = getTitleParts(value);
  if (parts.length >= 2) {
    const [artist, ...titleParts] = parts;
    if (artist && !normalizeWords(artist).some((word) => NON_MUSIC_TITLE_WORDS.has(word))) {
      return { artist, title: titleParts.join(" - ") };
    }
  }

  return { artist: "", title: stripTitleNoise(value) || value.trim() };
}

function getPrimaryTitle(value: string): string {
  return parseArtistAndTitle(value).title || value.trim();
}

function getLikelyArtist(seed: YtTrackType): string {
  const parsed = parseArtistAndTitle(seed.title);
  if (parsed.artist) return parsed.artist;

  const channel = seed.channel.replace(/\s+-\s+Topic$/i, "").trim();
  if (channel && channel.length <= 40 && !/youtube/i.test(channel) && !isLikelyLabelChannel(channel)) return channel;

  return "";
}

function analyzeTrack(track: YtTrackType): TrackAnalysis {
  const parsed = parseArtistAndTitle(track.title);
  const artist = parsed.artist || getLikelyArtist(track);
  const title = parsed.title || track.title;
  const artistWords = normalizeWords(artist);
  const titleWords = normalizeWords(title);
  const allWords = normalizeWords(`${artist} ${title} ${track.channel}`);
  const hasIndianMediaSignal = allWords.some((word) => INDIAN_MEDIA_WORDS.has(word));

  return { artist, title, artistWords, titleWords, allWords, hasIndianMediaSignal };
}

function isNearDuplicate(seed: YtTrackType, candidate: YtTrackType): boolean {
  if (seed.id === candidate.id || seed.url === candidate.url) return true;

  const seedPrimary = normalizeWords(getPrimaryTitle(seed.title));
  const candidatePrimary = normalizeWords(getPrimaryTitle(candidate.title));
  if (seedPrimary.length === 0 || candidatePrimary.length === 0) return false;

  const seedPhrase = seedPrimary.join(" ");
  const candidatePhrase = candidatePrimary.join(" ");
  if (seedPhrase.length > 4 && (candidatePhrase.includes(seedPhrase) || seedPhrase.includes(candidatePhrase))) {
    return true;
  }

  const seedSet = new Set(seedPrimary);
  const candidateSet = new Set(candidatePrimary);
  let overlap = 0;
  for (const word of candidateSet) {
    if (seedSet.has(word)) overlap++;
  }

  const overlapRatio = overlap / Math.min(seedSet.size, candidateSet.size);
  return overlapRatio >= 0.75;
}

function wordOverlapScore(a: string[], b: string[]): number {
  if (a.length === 0 || b.length === 0) return 0;
  const bSet = new Set(b);
  return a.filter((word) => bSet.has(word)).length / Math.min(a.length, b.length);
}

function isLikelyMusicResult(track: YtTrackType): boolean {
  const words = normalizeWords(`${track.title} ${track.channel}`);
  return !words.some((word) => NON_MUSIC_TITLE_WORDS.has(word));
}

function scoreSuggestion(seed: TrackAnalysis, candidate: YtTrackType): number {
  if (!isLikelyMusicResult(candidate)) return -100;

  const candidateAnalysis = analyzeTrack(candidate);
  let score = 0;

  score += wordOverlapScore(seed.artistWords, candidateAnalysis.artistWords) * 5;
  score += wordOverlapScore(seed.artistWords, candidateAnalysis.allWords) * 3;
  score += wordOverlapScore(seed.titleWords, candidateAnalysis.titleWords) * 1.5;

  if (candidate.duration >= 90 && candidate.duration <= 600) score += 1;
  if (candidate.channel && !isLikelyLabelChannel(candidate.channel)) score += 0.5;
  if (!seed.hasIndianMediaSignal && candidateAnalysis.hasIndianMediaSignal) score -= 5;

  return score;
}

export async function isYtDlpAvailable(): Promise<boolean> {
  try {
    await runYtDlp(["--version"], 5_000);
    return true;
  } catch {
    return false;
  }
}

export async function ytDlpSearch(query: string, limit = YTDLP_SEARCH_LIMIT): Promise<YtTrackType[]> {
  const { stdout } = await runYtDlp(
    [
      `ytsearch${limit}:${query}`,
      "--dump-json",
      "--flat-playlist",
      "--skip-download",
      "--ignore-errors",
      "--socket-timeout",
      "10",
      "--no-warnings",
      "--quiet",
    ],
    YTDLP_SEARCH_TIMEOUT_MS
  );

  return uniqueTracks(
    parseJsonLines(stdout)
      .map(toYtTrack)
      .filter((track): track is YtTrackType => !!track)
  ).slice(0, limit);
}

export async function ytDlpSuggestions(seed: YtTrackType, limit = YTDLP_SUGGESTION_TARGET): Promise<YtTrackType[]> {
  if (limit <= 0) return [];

  const analysis = analyzeTrack(seed);
  const primaryTitle = analysis.title;
  const artist = getLikelyArtist(seed);
  const queries = [
    artist && primaryTitle ? `${artist} ${primaryTitle} radio` : "",
    artist ? `${artist} top songs` : "",
    artist ? `${artist} official audio` : "",
    artist ? `${artist} hits playlist` : "",
    primaryTitle ? `${primaryTitle} similar songs` : "",
    seed.channel && seed.channel !== "YouTube" && !isLikelyLabelChannel(seed.channel) ? `${seed.channel} songs` : "",
  ].filter(Boolean);

  const tracks: YtTrackType[] = [];
  const exclude = new Set([seed.id, seed.url]);

  for (const query of queries) {
    const results = await ytDlpSearch(query, 25);
    for (const result of results) {
      if (exclude.has(result.id) || exclude.has(result.url)) continue;
      if (isNearDuplicate(seed, result)) continue;
      tracks.push(result);
    }
    if (uniqueTracks(tracks).length >= limit * 3) break;
  }

  return uniqueTracks(tracks)
    .map((track) => ({ track, score: scoreSuggestion(analysis, track) }))
    .filter(({ score }) => score > -2)
    .sort((a, b) => b.score - a.score)
    .map(({ track }) => track)
    .slice(0, limit);
}

async function findDownloadedAudioFile(outputDir: string, expectedPath: string): Promise<string> {
  const candidates = [
    expectedPath.replace(/\.[^.]+$/, ".mp3"),
    expectedPath,
    path.join(outputDir, path.basename(expectedPath).replace(/\.[^.]+$/, ".mp3")),
  ];

  for (const candidate of candidates) {
    if (candidate && (await Bun.file(candidate).exists())) return candidate;
  }

  const files = await readdir(outputDir);
  const audioFile = files.find((file) =>
    [".flac", ".m4a", ".mp3", ".ogg", ".wav", ".webm"].includes(path.extname(file))
  );
  if (audioFile) return path.join(outputDir, audioFile);

  throw new Error("yt-dlp completed without producing an audio file");
}

export async function ytDlpDownload(videoUrl: string, outputDir: string): Promise<YtDlpDownloadResult> {
  const outputTemplate = path.join(outputDir, "%(title).180B-%(id)s.%(ext)s");
  const { stdout } = await runYtDlp(
    [
      videoUrl,
      "--extract-audio",
      "--audio-format",
      "mp3",
      "--audio-quality",
      "0",
      "--output",
      outputTemplate,
      "--no-playlist",
      "--no-warnings",
      "--print-json",
      "--quiet",
    ],
    YTDLP_DOWNLOAD_TIMEOUT_MS
  );

  const jsonLines = parseJsonLines(stdout);
  const json = jsonLines.length > 0 ? jsonLines[jsonLines.length - 1] : undefined;
  const expectedPath = asString(json?._filename) || asString(json?.filename) || path.join(outputDir, "audio.mp3");
  const filePath = await findDownloadedAudioFile(outputDir, expectedPath);

  return {
    filePath,
    title: asString(json?.title) || "YouTube audio",
    channel: asString(json?.channel) || asString(json?.uploader) || "YouTube",
    duration: asNumber(json?.duration),
  };
}

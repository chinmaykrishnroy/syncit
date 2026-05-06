import { getLocalAudioSources, HAS_LOCAL_AUDIO_LIBRARY } from "@/demo";
import type { RoomManager } from "@/managers/RoomManager";
import {
  R2_AUDIO_FILE_NAME_DELIMITER,
  type AudioSourceType,
  type RawSearchResponseSchema,
  type TrackType,
} from "@beatsync/shared";
import type { z } from "zod";

const LOCAL_SEARCH_LIMIT = 25;
const LOCAL_RESULT_IMAGE =
  "data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='80' height='80' viewBox='0 0 80 80'%3E%3Crect width='80' height='80' fill='%23262626'/%3E%3Ccircle cx='40' cy='40' r='18' fill='%23373737'/%3E%3Ccircle cx='40' cy='40' r='5' fill='%237a7a7a'/%3E%3C/svg%3E";

const localTrackIds = new Map<string, number>();
const localTracksById = new Map<number, AudioSourceType>();

interface LocalSearchCandidate {
  source: AudioSourceType;
  title: string;
  collection: string;
  searchText: string;
}

function createLocalTrackId(source: AudioSourceType): number {
  const existing = localTrackIds.get(source.url);
  if (existing !== undefined) return existing;

  let hash = 0x811c9dc5;
  for (let i = 0; i < source.url.length; i++) {
    hash ^= source.url.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }

  let id = -((hash >>> 0) + 1);
  while (localTracksById.has(id) && localTracksById.get(id)?.url !== source.url) {
    id--;
  }

  localTrackIds.set(source.url, id);
  localTracksById.set(id, source);
  return id;
}

function trimAudioExtension(value: string): string {
  return value.replace(/\.[^/.]+$/, "");
}

function cleanUploadedFileName(value: string): string {
  const delimiterIndex = value.indexOf(R2_AUDIO_FILE_NAME_DELIMITER);
  const originalName = delimiterIndex >= 0 ? value.slice(0, delimiterIndex) : value;
  return trimAudioExtension(originalName);
}

function decodePathSegment(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

function getSourceLabels(url: string): { title: string; collection: string; searchText: string } {
  let decodedPath = url;

  try {
    decodedPath = new URL(url).pathname;
  } catch {
    // Same-origin paths are expected in local mode.
  }

  if (decodedPath.startsWith("/audio/")) {
    const localPath = decodePathSegment(decodedPath.slice("/audio/".length));
    const parts = localPath.split("/").filter(Boolean);
    const fileName = parts.length > 0 ? parts[parts.length - 1] : localPath;
    const folder = parts.length > 1 ? parts.slice(0, -1).join(" / ") : "Local library";
    const title = trimAudioExtension(fileName);
    return { title, collection: folder, searchText: `${title} ${folder} ${localPath}` };
  }

  if (decodedPath.startsWith("/uploads/")) {
    const pathParts = decodedPath.split("/");
    const fileName = decodePathSegment(pathParts.length > 0 ? pathParts[pathParts.length - 1] : decodedPath);
    const title = cleanUploadedFileName(fileName);
    return { title, collection: "Room uploads", searchText: `${title} Room uploads ${fileName}` };
  }

  const pathParts = decodedPath.split("/");
  const fileName = decodePathSegment(pathParts.length > 0 ? pathParts[pathParts.length - 1] : decodedPath);
  const title = cleanUploadedFileName(fileName);
  return { title, collection: "Room queue", searchText: `${title} Room queue ${decodedPath}` };
}

function toCandidate(source: AudioSourceType): LocalSearchCandidate {
  const labels = source.title
    ? {
        title: source.title,
        collection: source.artist ?? source.provider ?? "Room queue",
        searchText: `${source.title} ${source.artist ?? ""} ${source.provider ?? ""} ${source.url}`,
      }
    : getSourceLabels(source.url);
  return {
    source,
    ...labels,
    searchText: labels.searchText.toLowerCase(),
  };
}

function matchesQuery(candidate: LocalSearchCandidate, query: string): boolean {
  const terms = query
    .toLowerCase()
    .split(/\s+/)
    .map((term) => term.trim())
    .filter(Boolean);

  return terms.every((term) => candidate.searchText.includes(term));
}

function toTrack(candidate: LocalSearchCandidate): TrackType {
  const id = createLocalTrackId(candidate.source);
  return {
    id,
    isrc: null,
    performer: {
      id,
      name: candidate.collection,
    },
    album: {
      id: `local-${Math.abs(id)}`,
      title: candidate.collection,
      image: {
        small: LOCAL_RESULT_IMAGE,
        thumbnail: LOCAL_RESULT_IMAGE,
        large: LOCAL_RESULT_IMAGE,
      },
      artists: [
        {
          id,
          name: candidate.collection,
          roles: ["MainArtist"],
        },
      ],
      duration: 0,
      parental_warning: false,
      release_date_original: "",
    },
    track_number: 1,
    title: candidate.title,
    version: null,
    duration: 0,
    parental_warning: false,
  };
}

export function searchLocalAudioSources({
  room,
  query,
  offset = 0,
}: {
  room?: RoomManager;
  query: string;
  offset?: number;
}): z.infer<typeof RawSearchResponseSchema> {
  const sources = new Map<string, AudioSourceType>();

  if (HAS_LOCAL_AUDIO_LIBRARY) {
    for (const source of getLocalAudioSources()) {
      sources.set(source.url, source);
    }
  }

  for (const source of room?.getAudioSources() ?? []) {
    sources.set(source.url, source);
  }

  const matches = Array.from(sources.values())
    .map(toCandidate)
    .filter((candidate) => matchesQuery(candidate, query))
    .sort((a, b) => a.title.localeCompare(b.title));

  const items = matches.slice(offset, offset + LOCAL_SEARCH_LIMIT).map(toTrack);

  return {
    data: {
      tracks: {
        limit: LOCAL_SEARCH_LIMIT,
        offset,
        total: matches.length,
        items,
      },
    },
  };
}

export function resolveLocalSearchAudioSource(trackId: number): AudioSourceType | null {
  return localTracksById.get(trackId) ?? null;
}

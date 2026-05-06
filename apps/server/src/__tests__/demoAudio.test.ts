import { afterEach, beforeEach, describe, expect, it, mock } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "fs";
import { join } from "path";
import { tmpdir } from "os";

let audioPath = "";

void mock.module("@/demo", () => ({
  resolveLocalAudioFilePath: (filename: string) => (filename === "demo.mp3" ? audioPath : null),
}));

void mock.module("@/utils/responses", () => ({
  corsHeaders: {},
  errorResponse: (message: string, status = 400) => new Response(message, { status }),
}));

const { handleServeAudio } = await import("@/routes/demoAudio");

describe("demo audio route", () => {
  let tempDir = "";

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), "beatsync-demo-audio-"));
    audioPath = join(tempDir, "demo.mp3");
    writeFileSync(audioPath, "demo-bytes");
  });

  afterEach(() => {
    rmSync(tempDir, { recursive: true, force: true });
    audioPath = "";
  });

  it("streams an indexed local audio file", async () => {
    const response = handleServeAudio("/audio/demo.mp3");

    expect(response.status).toBe(200);
    expect(response.headers.get("Content-Length")).toBe("10");
    expect(await response.text()).toBe("demo-bytes");
  });

  it("rejects files that are not in the demo index", () => {
    const response = handleServeAudio("/audio/missing.mp3");

    expect(response.status).toBe(404);
  });
});

import { resolveLocalAudioFilePath } from "@/demo";
import { corsHeaders, errorResponse } from "@/utils/responses";

export function handleServeAudio(pathname: string): Response {
  const filename = decodeURIComponent(pathname.slice("/audio/".length));

  const filePath = resolveLocalAudioFilePath(filename);
  if (!filePath) {
    return errorResponse("File not found", 404);
  }

  const file = Bun.file(filePath);

  return new Response(file, {
    headers: {
      ...corsHeaders,
      "Content-Type": file.type || "application/octet-stream",
      "Content-Length": file.size.toString(),
      "Cache-Control": "public, max-age=3600, immutable",
    },
  });
}

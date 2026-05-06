import type { UploadCompleteResponseType, UploadUrlResponseType } from "@beatsync/shared";
import { GetUploadUrlSchema, UploadCompleteSchema } from "@beatsync/shared";
import {
  createLocalUploadUrls,
  ensureLocalUploadRoomDir,
  getLocalUploadContentType,
  getLocalUploadFilePath,
  HAS_LOCAL_UPLOAD_STORAGE,
  parseLocalUploadPath,
} from "@/lib/localUpload";
import type { BunServer } from "@/utils/websocket";
import {
  createKey,
  generateAudioFileName,
  generatePresignedUploadUrl,
  getPublicAudioUrl,
  validateR2Config,
} from "@/lib/r2";
import { globalManager } from "@/managers";
import { corsHeaders, errorResponse, jsonResponse, sendBroadcast } from "@/utils/responses";

// New endpoint to get presigned upload URL
export const handleGetPresignedURL = async (req: Request) => {
  try {
    if (req.method !== "POST") {
      return errorResponse("Method not allowed", 405);
    }

    const body: unknown = await req.json();
    const parseResult = GetUploadUrlSchema.safeParse(body);

    if (!parseResult.success) {
      return errorResponse(`Invalid request data: ${parseResult.error.message}`, 400);
    }

    const { roomId, fileName, contentType } = parseResult.data;

    // Check if room exists
    const room = globalManager.getRoom(roomId);
    if (!room) {
      return errorResponse("Room not found. Please join the room before uploading files.", 404);
    }

    // Generate unique filename
    const uniqueFileName = generateAudioFileName(fileName);

    if (HAS_LOCAL_UPLOAD_STORAGE) {
      const response: UploadUrlResponseType = createLocalUploadUrls(roomId, uniqueFileName);
      console.log(`Generated local upload URL for room ${roomId}: ${response.publicUrl}`);
      return jsonResponse(response);
    }

    // Validate R2 configuration when local upload storage is not configured.
    const r2Validation = validateR2Config();
    if (!r2Validation.isValid) {
      console.error("R2 configuration errors:", r2Validation.errors);
      return errorResponse("R2 configuration not complete", 500);
    }

    const r2Key = createKey(roomId, uniqueFileName);

    // Generate presigned URL for upload
    const uploadUrl = await generatePresignedUploadUrl(roomId, uniqueFileName, contentType);
    const publicUrl = getPublicAudioUrl(roomId, uniqueFileName);

    console.log(`Generated presigned URL for upload - R2 key: (${r2Key})`);

    const response: UploadUrlResponseType = {
      uploadUrl,
      publicUrl,
    };

    return jsonResponse(response);
  } catch (error) {
    console.error("Error generating upload URL:", error);
    return errorResponse("Failed to generate upload URL", 500);
  }
};

export const handleLocalUpload = async (req: Request, pathname: string) => {
  try {
    if (!HAS_LOCAL_UPLOAD_STORAGE) {
      return errorResponse("Local upload storage not configured", 500);
    }

    if (req.method !== "PUT") {
      return errorResponse("Method not allowed", 405);
    }

    const upload = parseLocalUploadPath(pathname, "/upload/local/");
    if (!upload) {
      return errorResponse("Invalid upload path", 400);
    }

    const room = globalManager.getRoom(upload.roomId);
    if (!room) {
      return errorResponse("Room not found. The room may have been closed during upload.", 404);
    }

    const contentType = req.headers.get("content-type") ?? "";
    if (!contentType.startsWith("audio/") && contentType !== "video/webm") {
      return errorResponse("Content type must be an audio mime type or video/webm", 400);
    }

    await ensureLocalUploadRoomDir(upload.roomId);
    const filePath = getLocalUploadFilePath(upload.roomId, upload.fileName);
    await Bun.write(filePath, await req.arrayBuffer());

    return new Response(null, { status: 204, headers: corsHeaders });
  } catch (error) {
    console.error("Error storing local upload:", error);
    return errorResponse("Failed to store local upload", 500);
  }
};

export const handleServeLocalUpload = async (req: Request, pathname: string) => {
  try {
    if (!HAS_LOCAL_UPLOAD_STORAGE) {
      return errorResponse("Local upload storage not configured", 500);
    }

    if (req.method !== "GET" && req.method !== "HEAD") {
      return errorResponse("Method not allowed", 405);
    }

    const upload = parseLocalUploadPath(pathname, "/uploads/");
    if (!upload) {
      return errorResponse("Invalid upload path", 400);
    }

    const filePath = getLocalUploadFilePath(upload.roomId, upload.fileName);
    const file = Bun.file(filePath);

    if (!(await file.exists())) {
      return errorResponse("Audio file not found", 404);
    }

    const headers = {
      ...corsHeaders,
      "Cache-Control": "private, max-age=3600",
      "Content-Type": file.type || getLocalUploadContentType(upload.fileName),
    };

    if (req.method === "HEAD") {
      return new Response(null, { headers });
    }

    return new Response(file, { headers });
  } catch (error) {
    console.error("Error serving local upload:", error);
    return errorResponse("Failed to serve local upload", 500);
  }
};

// Endpoint to confirm successful upload and broadcast to room
export const handleUploadComplete = async (req: Request, server: BunServer) => {
  try {
    if (req.method !== "POST") {
      return errorResponse("Method not allowed", 405);
    }

    const body: unknown = await req.json();
    const parseResult = UploadCompleteSchema.safeParse(body);

    if (!parseResult.success) {
      return errorResponse(`Invalid request data: ${parseResult.error.message}`, 400);
    }

    const { roomId, publicUrl } = parseResult.data;

    // Check if room exists
    const room = globalManager.getRoom(roomId);
    if (!room) {
      return errorResponse("Room not found. The room may have been closed during upload.", 404);
    }

    const sources = room.addAudioSource({ url: publicUrl, provider: "upload" });

    console.log(`✅ Audio upload completed - broadcasting to room ${roomId} new sources: ${JSON.stringify(sources)}`);

    // Broadcast to room that new audio is available
    sendBroadcast({
      server,
      roomId,
      message: {
        type: "ROOM_EVENT",
        event: {
          type: "SET_AUDIO_SOURCES",
          sources,
        },
      },
    });

    const response: UploadCompleteResponseType = { success: true };
    return jsonResponse(response);
  } catch (error) {
    console.error("Error confirming upload:", error);
    return errorResponse("Failed to confirm upload", 500);
  }
};

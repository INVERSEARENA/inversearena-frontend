import { createHmac, timingSafeEqual } from "crypto";
import { env } from "../config/env";
import { UserModel, type UserAvatar } from "../repositories/mongoModels";
import { AuditLogModel } from "../repositories/mongoModels";
import { apiError } from "../utils/apiError";

export const AVATAR_MAX_BYTES = 2 * 1024 * 1024;
export const AVATAR_MAX_DIMENSION = 1024;
export const AVATAR_UPLOAD_TTL_MS = 5 * 60 * 1000;

export type AvatarContentType = "image/jpeg" | "image/png";

export interface AvatarUploadIntent {
  contentType: AvatarContentType;
  size: number;
  width: number;
  height: number;
}

export interface SignedAvatarUpload extends AvatarUploadIntent {
  token: string;
  expiresAt: string;
  maxBytes: number;
}

function signature(payload: string): string {
  return createHmac("sha256", env.JWT_SECRET).update(payload).digest("base64url");
}

export function signAvatarUpload(userId: string, intent: AvatarUploadIntent): SignedAvatarUpload {
  if (intent.contentType !== "image/jpeg" && intent.contentType !== "image/png") {
    throw apiError(415, "AVATAR_TYPE_UNSUPPORTED", "Upload a JPEG or PNG image");
  }
  if (intent.size <= 0 || intent.size > AVATAR_MAX_BYTES) {
    throw apiError(413, "AVATAR_TOO_LARGE", "Avatar must be 2 MB or smaller");
  }
  if (
    !Number.isInteger(intent.width) ||
    !Number.isInteger(intent.height) ||
    intent.width < 1 ||
    intent.height < 1 ||
    intent.width > AVATAR_MAX_DIMENSION ||
    intent.height > AVATAR_MAX_DIMENSION
  ) {
    throw apiError(422, "AVATAR_DIMENSIONS_INVALID", "Avatar dimensions are invalid");
  }

  const expiresAt = new Date(Date.now() + AVATAR_UPLOAD_TTL_MS);
  const payload = [
    userId,
    intent.contentType,
    String(expiresAt.getTime()),
    String(intent.size),
    String(intent.width),
    String(intent.height),
  ].join(".");

  return {
    ...intent,
    token: `${payload}.${signature(payload)}`,
    expiresAt: expiresAt.toISOString(),
    maxBytes: AVATAR_MAX_BYTES,
  };
}

function verifyToken(userId: string, token: string): AvatarUploadIntent {
  const parts = token.split(".");
  if (parts.length !== 7) throw apiError(400, "AVATAR_UPLOAD_TOKEN_INVALID", "Invalid upload token");

  const [tokenUserId, contentType, expiresAt, size, width, height, suppliedSignature] = parts;
  const payload = parts.slice(0, 6).join(".");
  const expected = Buffer.from(signature(payload));
  const supplied = Buffer.from(suppliedSignature ?? "");
  if (expected.length !== supplied.length || !timingSafeEqual(expected, supplied)) {
    throw apiError(403, "AVATAR_UPLOAD_TOKEN_INVALID", "Invalid upload token");
  }
  if (tokenUserId !== userId) throw apiError(403, "AVATAR_UPLOAD_TOKEN_INVALID", "Invalid upload token");
  if (!expiresAt || Number(expiresAt) < Date.now()) {
    throw apiError(410, "AVATAR_UPLOAD_TOKEN_EXPIRED", "Upload token expired");
  }
  if (!size || !Number.isSafeInteger(Number(size)) || Number(size) <= 0 || Number(size) > AVATAR_MAX_BYTES) {
    throw apiError(400, "AVATAR_UPLOAD_TOKEN_INVALID", "Invalid upload token");
  }
  if (contentType !== "image/jpeg" && contentType !== "image/png") {
    throw apiError(415, "AVATAR_TYPE_UNSUPPORTED", "Upload a JPEG or PNG image");
  }

  return {
    contentType,
    size: Number(size),
    width: Number(width),
    height: Number(height),
  };
}

function readUint16(bytes: Buffer, offset: number): number {
  return bytes.readUInt16BE(offset);
}

function stripJpegMetadata(bytes: Buffer): { data: Buffer; width: number; height: number } {
  if (bytes[0] !== 0xff || bytes[1] !== 0xd8) {
    throw apiError(415, "AVATAR_TYPE_MISMATCH", "File is not a JPEG image");
  }

  const out: Buffer[] = [bytes.subarray(0, 2)];
  let offset = 2;
  let width = 0;
  let height = 0;

  while (offset < bytes.length) {
    if (bytes[offset] !== 0xff) throw apiError(415, "AVATAR_IMAGE_INVALID", "Malformed JPEG image");
    while (bytes[offset] === 0xff) offset += 1;
    const marker = bytes[offset];
    offset += 1;
    if (marker === undefined) throw apiError(415, "AVATAR_IMAGE_INVALID", "Malformed JPEG image");
    out.push(Buffer.from([0xff, marker]));

    if (marker === 0xd9) break;
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) continue;

    if (offset + 2 > bytes.length) throw apiError(415, "AVATAR_IMAGE_INVALID", "Malformed JPEG image");
    const length = readUint16(bytes, offset);
    const segmentStart = offset;
    const segmentEnd = offset + 1 + length;
    if (length < 2 || segmentEnd > bytes.length) {
      throw apiError(415, "AVATAR_IMAGE_INVALID", "Malformed JPEG image");
    }

    const isApp = marker >= 0xe0 && marker <= 0xef;
    if (!isApp || marker === 0xe0) {
      out.push(bytes.subarray(segmentStart, segmentEnd));
    } else {
      out.push(Buffer.alloc(0));
    }

    const isSof =
      (marker >= 0xc0 && marker <= 0xc3) ||
      (marker >= 0xc5 && marker <= 0xc7) ||
      (marker >= 0xc9 && marker <= 0xcb) ||
      (marker >= 0xcd && marker <= 0xcf);
    if (isSof) {
      height = readUint16(bytes, offset + 4);
      width = readUint16(bytes, offset + 6);
    }

    offset = segmentEnd;
    if (marker === 0xda) {
      out.push(bytes.subarray(offset));
      break;
    }
  }

  if (!width || !height) throw apiError(415, "AVATAR_IMAGE_INVALID", "JPEG dimensions are missing");
  return { data: Buffer.concat(out), width, height };
}

function stripPngMetadata(bytes: Buffer): { data: Buffer; width: number; height: number } {
  const signature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  if (!bytes.subarray(0, 8).equals(signature)) {
    throw apiError(415, "AVATAR_TYPE_MISMATCH", "File is not a PNG image");
  }

  const out: Buffer[] = [bytes.subarray(0, 8)];
  const droppedTypes = new Set(["eXIf", "tEXt", "iTXt", "zTXt"]);
  let offset = 8;
  let width = 0;
  let height = 0;

  while (offset + 8 <= bytes.length) {
    const length = bytes.readUInt32BE(offset);
    const type = bytes.subarray(offset + 4, offset + 8).toString("ascii");
    const chunkEnd = offset + 12 + length;
    if (chunkEnd > bytes.length) throw apiError(415, "AVATAR_IMAGE_INVALID", "Malformed PNG image");

    if (type === "acTL") throw apiError(415, "AVATAR_ANIMATED", "Animated images are not allowed");
    if (type === "IHDR") {
      width = bytes.readUInt32BE(offset + 8);
      height = bytes.readUInt32BE(offset + 12);
    }
    if (!droppedTypes.has(type)) out.push(bytes.subarray(offset, chunkEnd));

    offset = chunkEnd;
    if (type === "IEND") break;
  }

  if (!width || !height) throw apiError(415, "AVATAR_IMAGE_INVALID", "PNG dimensions are missing");
  return { data: Buffer.concat(out), width, height };
}

function processImage(bytes: Buffer, contentType: AvatarContentType) {
  if (bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46) {
    throw apiError(415, "AVATAR_ANIMATED", "Animated images are not allowed");
  }
  const text = bytes.subarray(0, 256).toString("utf8").trimStart().toLowerCase();
  if (text.startsWith("<svg") || text.startsWith("<?xml")) {
    throw apiError(415, "AVATAR_TYPE_UNSUPPORTED", "SVG images are not allowed");
  }
  if (bytes.subarray(0, 3).equals(Buffer.from([0xff, 0xd8, 0xff])) && contentType !== "image/jpeg") {
    throw apiError(415, "AVATAR_TYPE_MISMATCH", "Content type does not match file");
  }
  if (bytes.subarray(1, 4).equals(Buffer.from("PNG")) && contentType !== "image/png") {
    throw apiError(415, "AVATAR_TYPE_MISMATCH", "Content type does not match file");
  }

  const processed = contentType === "image/jpeg" ? stripJpegMetadata(bytes) : stripPngMetadata(bytes);
  if (processed.width > AVATAR_MAX_DIMENSION || processed.height > AVATAR_MAX_DIMENSION) {
    throw apiError(422, "AVATAR_DIMENSIONS_INVALID", "Avatar must be 1024px or smaller");
  }
  return processed;
}

export async function storeAvatar(
  userId: string,
  token: string,
  base64Data: string,
): Promise<string> {
  const intent = verifyToken(userId, token);
  const bytes = Buffer.from(base64Data, "base64");
  if (bytes.length === 0 || bytes.length > AVATAR_MAX_BYTES) {
    throw apiError(413, "AVATAR_TOO_LARGE", "Avatar must be 2 MB or smaller");
  }
  if (bytes.length !== intent.size) {
    throw apiError(400, "AVATAR_UPLOAD_SIZE_MISMATCH", "Upload size does not match the signed intent");
  }

  const processed = processImage(bytes, intent.contentType);
  if (processed.width !== intent.width || processed.height !== intent.height) {
    throw apiError(422, "AVATAR_DIMENSIONS_INVALID", "Avatar dimensions do not match the signed upload");
  }
  if (processed.data.length > AVATAR_MAX_BYTES) {
    throw apiError(413, "AVATAR_TOO_LARGE", "Avatar must be 2 MB or smaller");
  }

  const avatar: UserAvatar = {
    contentType: intent.contentType,
    data: `data:${intent.contentType};base64,${processed.data.toString("base64")}`,
    width: processed.width,
    height: processed.height,
    updatedAt: new Date().toISOString(),
  };

  const user = await UserModel.findByIdAndUpdate(userId, { $set: { avatar } }, { new: true }).lean();
  if (!user) throw apiError(404, "USER_NOT_FOUND", "User not found");

  await AuditLogModel.create({
    adminId: userId,
    actor: { type: "user", id: userId },
    action: "profile.avatar.updated",
    resourceType: "user_profile",
    resourceId: userId,
    status: "success",
    metadata: { contentType: avatar.contentType, width: avatar.width, height: avatar.height },
  });

  return `/api/users/avatar/${userId}`;
}

export async function removeAvatar(userId: string): Promise<void> {
  const user = await UserModel.findByIdAndUpdate(userId, { $unset: { avatar: 1 } }, { new: true }).lean();
  if (!user) throw apiError(404, "USER_NOT_FOUND", "User not found");
  await AuditLogModel.create({
    adminId: userId,
    actor: { type: "user", id: userId },
    action: "profile.avatar.removed",
    resourceType: "user_profile",
    resourceId: userId,
    status: "success",
  });
}

export async function getAvatar(userId: string): Promise<UserAvatar> {
  const user = await UserModel.findById(userId).lean();
  if (!user?.avatar) throw apiError(404, "AVATAR_NOT_FOUND", "Avatar not found");
  return user.avatar;
}

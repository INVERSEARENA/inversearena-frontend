import { apiClient } from "@/shared/lib/api/client";

export interface EditableProfile {
  id: string;
  displayName: string | null;
  bio: string | null;
  avatarUrl: string | null;
  nameChangedAt?: string | null;
}

export interface UpdateProfilePayload {
  displayName?: string | null;
  bio?: string | null;
}

interface AvatarSignResponse {
  token: string;
  expiresAt: string;
  maxBytes: number;
  contentType: "image/jpeg" | "image/png";
  width: number;
  height: number;
}

export async function getEditableProfile(): Promise<EditableProfile> {
  const data = await apiClient.get<{
    id: string;
    displayName?: string | null;
    bio?: string | null;
    avatarUrl?: string | null;
  }>("/api/users/me");
  return {
    id: data.id,
    displayName: data.displayName ?? null,
    bio: data.bio ?? null,
    avatarUrl: data.avatarUrl ?? null,
  };
}

export async function updateProfile(payload: UpdateProfilePayload): Promise<EditableProfile> {
  return apiClient.patch<EditableProfile>("/api/users/me/profile", payload);
}

export async function uploadAvatar(file: File): Promise<string> {
  const resized = await resizeAvatar(file);
  const base64 = resized.dataUrl.slice(resized.dataUrl.indexOf(",") + 1);
  const bytes = atob(base64);
  const buffer = new Uint8Array(bytes.length);
  for (let i = 0; i < bytes.length; i += 1) buffer[i] = bytes.charCodeAt(i);

  const signed = await apiClient.post<AvatarSignResponse>("/api/users/me/avatar/sign", {
    contentType: resized.contentType,
    size: buffer.byteLength,
    width: resized.width,
    height: resized.height,
  });

  const result = await apiClient.put<{ avatarUrl: string }>("/api/users/me/avatar", {
    token: signed.token,
    data: base64,
  });
  return `${result.avatarUrl}?v=${Date.now()}`;
}

export async function deleteAvatar(): Promise<void> {
  await apiClient.delete<void>("/api/users/me/avatar");
}

async function resizeAvatar(file: File): Promise<{
  dataUrl: string;
  contentType: "image/jpeg" | "image/png";
  width: number;
  height: number;
}> {
  if (!["image/jpeg", "image/png", "image/webp"].includes(file.type)) {
    throw new Error("Choose a JPEG, PNG, or WebP image");
  }
  if (file.size > 2 * 1024 * 1024) throw new Error("Avatar must be 2 MB or smaller");

  const bitmap = await createImageBitmap(file);
  try {
    if (bitmap.width > 1024 || bitmap.height > 1024) {
      throw new Error("Avatar must be 1024px or smaller");
    }
    const scale = Math.min(1, 512 / Math.max(bitmap.width, bitmap.height));
    const width = Math.max(1, Math.round(bitmap.width * scale));
    const height = Math.max(1, Math.round(bitmap.height * scale));
    const canvas = document.createElement("canvas");
    canvas.width = width;
    canvas.height = height;
    const context = canvas.getContext("2d");
    if (!context) throw new Error("Image processing is unavailable in this browser");
    context.drawImage(bitmap, 0, 0, width, height);
    const type = file.type === "image/png" ? "image/png" : "image/jpeg";
    const blob = await new Promise<Blob | null>((resolve) =>
      canvas.toBlob(resolve, type, 0.85),
    );
    if (!blob) throw new Error("Could not process this image");

    const base64 = await new Promise<string>((resolve, reject) => {
      const reader = new FileReader();
      reader.onerror = () => reject(new Error("Could not read this image"));
      reader.onload = () => resolve(String(reader.result).split(",")[1] ?? "");
      reader.readAsDataURL(blob);
    });
    return {
      dataUrl: `data:${type};base64,${base64}`,
      contentType: type,
      width,
      height,
    };
  } finally {
    bitmap.close();
  }
}

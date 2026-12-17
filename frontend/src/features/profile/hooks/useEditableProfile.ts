"use client";

import { useCallback, useEffect, useState } from "react";
import {
  deleteAvatar,
  getEditableProfile,
  updateProfile,
  uploadAvatar,
  type EditableProfile,
  type UpdateProfilePayload,
} from "../api/profileEditApi";

export function useEditableProfile() {
  const [profile, setProfile] = useState<EditableProfile | null>(null);
  const [status, setStatus] = useState<"idle" | "loading" | "success" | "error">("idle");
  const [error, setError] = useState<string | null>(null);

  const refetch = useCallback(async () => {
    setStatus("loading");
    setError(null);
    try {
      setProfile(await getEditableProfile());
      setStatus("success");
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not load profile");
      setStatus("error");
    }
  }, []);

  useEffect(() => {
    void refetch();
  }, [refetch]);

  const save = useCallback(async (payload: UpdateProfilePayload) => {
    const previous = profile;
    if (previous) {
      setProfile({
        ...previous,
        ...(payload.displayName !== undefined ? { displayName: payload.displayName } : {}),
        ...(payload.bio !== undefined ? { bio: payload.bio } : {}),
      });
    }
    try {
      const updated = await updateProfile(payload);
      setProfile({ ...updated, avatarUrl: updated.avatarUrl ?? previous?.avatarUrl ?? null });
      setStatus("success");
      return updated;
    } catch (cause) {
      if (previous) setProfile(previous);
      const message = cause instanceof Error ? cause.message : "Could not save profile";
      setError(message);
      setStatus("error");
      throw cause;
    }
  }, [profile]);

  const saveAvatar = useCallback(async (file: File) => {
    const previous = profile;
    try {
      const avatarUrl = await uploadAvatar(file);
      setProfile((current) => ({ ...(current ?? previous!), avatarUrl }));
      setStatus("success");
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : "Could not upload avatar";
      setError(message);
      setStatus("error");
      throw cause;
    }
  }, [profile]);

  const removeAvatar = useCallback(async () => {
    try {
      await deleteAvatar();
      setProfile((current) => (current ? { ...current, avatarUrl: null } : current));
      setStatus("success");
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : "Could not remove avatar";
      setError(message);
      setStatus("error");
      throw cause;
    }
  }, []);

  return { profile, status, error, refetch, save, saveAvatar, removeAvatar };
}

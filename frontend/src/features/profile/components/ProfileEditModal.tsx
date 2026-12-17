"use client";

import { useEffect, useState, type FormEvent } from "react";
import { Modal } from "@/components/ui/Modal";
import { Button } from "@/components/ui/Button";
import { Skeleton } from "@/components/ui/Skeleton";
import { useEditableProfile } from "../hooks/useEditableProfile";

interface ProfileEditModalProps {
  isOpen: boolean;
  onClose: () => void;
  onSaved?: () => void;
}

const NAME_COOLDOWN_MS = 30 * 24 * 60 * 60 * 1000;

export function ProfileEditModal({ isOpen, onClose, onSaved }: ProfileEditModalProps) {
  const { profile, status, error, refetch, save, saveAvatar, removeAvatar } = useEditableProfile();
  const [displayName, setDisplayName] = useState("");
  const [bio, setBio] = useState("");
  const [fieldError, setFieldError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (!profile) return;
    setDisplayName(profile.displayName ?? "");
    setBio(profile.bio ?? "");
  }, [profile?.id, profile?.displayName, profile?.bio]);

  const changedRecently =
    profile?.nameChangedAt !== undefined &&
    profile?.nameChangedAt !== null &&
    Date.now() - new Date(profile.nameChangedAt).getTime() < NAME_COOLDOWN_MS;

  const handleSubmit = async (event: FormEvent) => {
    event.preventDefault();
    setFieldError(null);
    if (displayName.trim().length < 3 || displayName.trim().length > 32) {
      setFieldError("Display name must be 3–32 characters");
      return;
    }
    if (bio.length > 280) {
      setFieldError("Bio must be 280 characters or fewer");
      return;
    }

    setBusy(true);
    try {
      await save({ displayName: displayName.trim(), bio: bio.trim() || null });
      onSaved?.();
      onClose();
    } catch (cause) {
      setFieldError(cause instanceof Error ? cause.message : "Could not save profile");
    } finally {
      setBusy(false);
    }
  };

  const handleAvatar = async (file: File | undefined) => {
    if (!file) return;
    setBusy(true);
    setFieldError(null);
    try {
      await saveAvatar(file);
    } catch (cause) {
      setFieldError(cause instanceof Error ? cause.message : "Could not upload avatar");
    } finally {
      setBusy(false);
    }
  };

  const handleRemoveAvatar = async () => {
    setBusy(true);
    setFieldError(null);
    try {
      await removeAvatar();
    } catch (cause) {
      setFieldError(cause instanceof Error ? cause.message : "Could not remove avatar");
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal isOpen={isOpen} onClose={onClose} ariaLabel="Edit profile" size="md">
      <div className="space-y-5 p-6">
        <div className="flex items-start justify-between gap-4">
          <div>
            <h2 className="text-xl font-mono uppercase tracking-widest text-white">Edit profile</h2>
            <p className="mt-1 text-xs text-zinc-400">Your display name is unique and moderated.</p>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close profile editor"
            className="flex h-10 w-10 items-center justify-center rounded-full text-zinc-400 transition-colors hover:bg-white/10 hover:text-white focus-visible:ring-2 focus-visible:ring-neon-green focus-visible:ring-offset-2 focus-visible:ring-offset-black"
          >
            ×
          </button>
        </div>

        {status === "loading" && !profile ? (
          <div className="space-y-4" aria-busy="true">
            <Skeleton className="h-32 w-full" />
            <Skeleton className="h-10 w-full" />
            <Skeleton className="h-24 w-full" />
          </div>
        ) : status === "error" && !profile ? (
          <div className="space-y-3 border border-neon-pink/40 bg-neon-pink/5 p-4">
            <p className="text-sm text-neon-pink">Could not load your profile.</p>
            <Button type="button" variant="secondary" onClick={() => void refetch()}>
              Retry
            </Button>
          </div>
        ) : (
          <form onSubmit={handleSubmit} className="space-y-5" aria-busy={busy}>
            <div className="space-y-2">
              <span className="block text-[10px] font-bold uppercase tracking-[0.2em] text-zinc-400">
                Avatar
              </span>
              <div className="flex flex-wrap items-center gap-4">
                <img
                  src={profile?.avatarUrl ?? undefined}
                  alt="Current profile avatar"
                  className="h-16 w-16 rounded-full border border-white/10 bg-zinc-900 object-cover"
                />
                <div className="min-w-0 flex-1 space-y-2">
                  <input
                    id="profile-avatar"
                    type="file"
                    accept="image/jpeg,image/png,image/webp"
                    disabled={busy}
                    onChange={(event) => void handleAvatar(event.target.files?.[0])}
                    className="block w-full text-xs text-zinc-300 file:mr-3 file:h-10 file:rounded-full file:border file:border-neon-green/50 file:bg-transparent file:px-4 file:font-mono file:text-[10px] file:uppercase file:tracking-widest file:text-neon-green focus-visible:ring-2 focus-visible:ring-neon-green focus-visible:ring-offset-2 focus-visible:ring-offset-black"
                  />
                  <p className="text-[10px] text-zinc-500">JPEG or PNG, 2 MB max. Resized to 512px.</p>
                  {profile?.avatarUrl && (
                    <button
                      type="button"
                      onClick={() => void handleRemoveAvatar()}
                      disabled={busy}
                      className="h-10 rounded-full px-3 text-[10px] font-bold uppercase tracking-widest text-zinc-400 transition-colors hover:text-neon-pink focus-visible:ring-2 focus-visible:ring-neon-pink focus-visible:ring-offset-2 focus-visible:ring-offset-black"
                    >
                      Remove avatar
                    </button>
                  )}
                </div>
              </div>
            </div>

            <div className="space-y-1.5">
              <label htmlFor="profile-display-name" className="block text-[10px] font-bold uppercase tracking-[0.2em] text-zinc-400">
                Display name
              </label>
              <input
                id="profile-display-name"
                type="text"
                value={displayName}
                onChange={(event) => setDisplayName(event.target.value)}
                disabled={busy || changedRecently}
                autoComplete="nickname"
                spellCheck={false}
                aria-invalid={fieldError ? "true" : undefined}
                aria-describedby={fieldError ? "profile-error" : "profile-name-hint"}
                className="h-12 w-full rounded-lg border border-white/10 bg-black/40 px-4 font-mono text-sm text-white placeholder:text-zinc-600 focus-visible:ring-2 focus-visible:ring-neon-green focus-visible:ring-offset-2 focus-visible:ring-offset-black disabled:opacity-50"
              />
              <div id="profile-name-hint" className="flex justify-between text-[10px] text-zinc-500">
                <span>{changedRecently ? "Name changed recently; try again after 30 days." : "3–32 characters. Reserved names are blocked."}</span>
                <span className="font-mono tabular-nums">{displayName.length}/32</span>
              </div>
            </div>

            <div className="space-y-1.5">
              <label htmlFor="profile-bio" className="block text-[10px] font-bold uppercase tracking-[0.2em] text-zinc-400">
                Bio
              </label>
              <textarea
                id="profile-bio"
                value={bio}
                onChange={(event) => setBio(event.target.value)}
                disabled={busy}
                rows={3}
                aria-invalid={fieldError ? "true" : undefined}
                aria-describedby={fieldError ? "profile-error" : "profile-bio-hint"}
                className="w-full rounded-lg border border-white/10 bg-black/40 p-4 text-sm text-white placeholder:text-zinc-600 focus-visible:ring-2 focus-visible:ring-neon-green focus-visible:ring-offset-2 focus-visible:ring-offset-black"
              />
              <div id="profile-bio-hint" className="text-right text-[10px] text-zinc-500">
                <span className="font-mono tabular-nums">{bio.length}/280</span>
              </div>
            </div>

            {(fieldError ?? error) && (
              <p id="profile-error" role="alert" className="border border-neon-pink/40 bg-neon-pink/5 p-3 text-xs text-neon-pink">
                {fieldError ?? error}
              </p>
            )}

            <div className="flex flex-wrap justify-end gap-3">
              <Button type="button" variant="secondary" onClick={onClose} disabled={busy}>
                Cancel
              </Button>
              <Button type="submit" disabled={busy} aria-busy={busy}>
                {busy ? "Saving…" : "Save changes"}
              </Button>
            </div>
          </form>
        )}
      </div>
    </Modal>
  );
}

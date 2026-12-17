import { UserModel, type ProfileNameHistoryEntry } from "../db/models/user.model";
import { apiError } from "../utils/apiError";
import { logger } from "../utils/logger";
import { AuditLogModel } from "../db/models/auditLog.model";
import { ProfileNameClaimModel } from "../db/models/profileNameClaim.model";
import { isModeratedTextBlocked, moderationKey, normalizeModeratedText } from "./textModeration";

export const PROFILE_DISPLAY_NAME_MIN = 3;
export const PROFILE_DISPLAY_NAME_MAX = 32;
export const PROFILE_BIO_MAX = 280;
export const PROFILE_NAME_CHANGE_COOLDOWN_DAYS = 30;
const PROFILE_NAME_HISTORY_MAX = 50;

export interface EditableProfile {
  displayName: string | null;
  bio: string | null;
  avatarUrl: string | null;
  nameChangedAt: string | null;
}

export interface UpdateProfileInput {
  displayName?: string | null;
  bio?: string | null;
}

function validateDisplayName(raw: string): string {
  const displayName = normalizeModeratedText(raw);
  if (displayName.length < PROFILE_DISPLAY_NAME_MIN || displayName.length > PROFILE_DISPLAY_NAME_MAX) {
    throw apiError(422, "PROFILE_NAME_LENGTH", `Display name must be ${PROFILE_DISPLAY_NAME_MIN}-${PROFILE_DISPLAY_NAME_MAX} characters`);
  }
  if (!/^[\p{L}\p{N} _-]+$/u.test(displayName)) {
    throw apiError(422, "PROFILE_NAME_INVALID", "Display name may only contain letters, numbers, spaces, underscores, and hyphens");
  }
  if (isModeratedTextBlocked(displayName)) {
    throw apiError(422, "PROFILE_NAME_MODERATED", "Display name contains reserved or prohibited content");
  }
  return displayName;
}

function validateBio(raw: string | null): string | null {
  if (raw === null) return null;
  const bio = normalizeModeratedText(raw);
  if (bio.length > PROFILE_BIO_MAX) {
    throw apiError(422, "PROFILE_BIO_LENGTH", `Bio must be at most ${PROFILE_BIO_MAX} characters`);
  }
  if (isModeratedTextBlocked(bio)) {
    throw apiError(422, "PROFILE_BIO_MODERATED", "Bio contains prohibited content");
  }
  return bio || null;
}

async function assertNameAvailable(userId: string, displayName: string): Promise<string> {
  const nameKey = moderationKey(displayName);
  const user = await UserModel.findById(userId).lean();
  if (!user) throw apiError(404, "USER_NOT_FOUND", "User not found");

  const cutoff = new Date(Date.now() - PROFILE_NAME_CHANGE_COOLDOWN_DAYS * 86_400_000);
  const conflicts = await UserModel.find({
    _id: { $ne: userId },
    $or: [
      { "profileNameHistory.nameKey": nameKey },
      { "aliasHistory.alias": { $regex: `^${displayName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`, "i": true } },
    ],
  }).lean();

  const blocked = conflicts.some((candidate) => {
    const profileEntries = ((candidate as any).profileNameHistory ?? []) as ProfileNameHistoryEntry[];
    const profileMatch = profileEntries.some(
      (entry) =>
        entry.nameKey === nameKey &&
        (entry.retiredAt === null || new Date(entry.retiredAt).getTime() >= cutoff.getTime()),
    );
    const aliasMatch = ((candidate as any).aliasHistory ?? []).some(
      (entry: { alias: string; retiredAt: string | null }) =>
        moderationKey(entry.alias) === nameKey &&
        (entry.retiredAt === null || new Date(entry.retiredAt).getTime() >= cutoff.getTime()),
    );
    return profileMatch || aliasMatch;
  });

  if (blocked) {
    throw apiError(409, "DISPLAY_NAME_TAKEN", "Display name is already in use or was recently retired");
  }

  const ownRecentChange = ((user as any).profileNameHistory ?? []).some(
    (entry: ProfileNameHistoryEntry) => new Date(entry.setAt).getTime() >= cutoff.getTime(),
  );
  if (ownRecentChange && moderationKey((user as any).displayName ?? "") !== nameKey) {
    throw apiError(429, "DISPLAY_NAME_CHANGE_COOLDOWN", "Display name can be changed once every 30 days");
  }

  try {
    await ProfileNameClaimModel.findOneAndUpdate(
      {
        nameKey,
        $or: [
          { userId },
          { reservedUntil: { $lte: new Date() } },
        ],
      },
      { $set: { userId, displayName, reservedUntil: null } },
      { upsert: true, new: true, setDefaultsOnInsert: true },
    );
  } catch (error) {
    if ((error as { code?: number }).code === 11000) {
      throw apiError(409, "DISPLAY_NAME_TAKEN", "Display name is already in use or was recently retired");
    }
    throw error;
  }

  return nameKey;
}

function avatarUrl(userId: string, hasAvatar: boolean): string | null {
  return hasAvatar ? `/api/users/avatar/${userId}` : null;
}

export function toEditableProfile(user: {
  _id: { toString(): string };
  displayName?: string;
  bio?: string;
  avatar?: unknown;
  profileNameHistory?: ProfileNameHistoryEntry[];
}): EditableProfile {
  const latest = [...(user.profileNameHistory ?? [])].sort((a, b) => b.setAt.localeCompare(a.setAt))[0];
  return {
    displayName: user.displayName ?? null,
    bio: user.bio ?? null,
    avatarUrl: avatarUrl(user._id.toString(), Boolean(user.avatar)),
    nameChangedAt: latest?.setAt ?? null,
  };
}

export async function updateUserProfile(
  userId: string,
  input: UpdateProfileInput,
): Promise<EditableProfile> {
  const user = await UserModel.findById(userId);
  if (!user) throw apiError(404, "USER_NOT_FOUND", "User not found");

  const changes: Record<string, unknown> = {};
  const now = new Date().toISOString();

  if (input.displayName !== undefined) {
    const nextName = input.displayName === null ? null : validateDisplayName(input.displayName);
    if (nextName === null) {
      throw apiError(422, "PROFILE_NAME_REQUIRED", "Display name cannot be cleared");
    }
    const currentName = user.displayName ?? null;
    if (nextName !== currentName) {
      const nameKey = await assertNameAvailable(userId, nextName);
      const history: ProfileNameHistoryEntry[] = [
        ...((user as any).profileNameHistory ?? []).map((entry: ProfileNameHistoryEntry) =>
          entry.retiredAt === null ? { ...entry, retiredAt: now } : entry,
        ),
        { name: nextName, nameKey, setAt: now, retiredAt: null },
      ].slice(-PROFILE_NAME_HISTORY_MAX);
      if (currentName) {
        await ProfileNameClaimModel.updateOne(
          { userId, nameKey: moderationKey(currentName) },
          { $set: { reservedUntil: new Date(Date.now() + PROFILE_NAME_CHANGE_COOLDOWN_DAYS * 86_400_000) } },
        );
      }
      const aliasHistory = ((user as any).aliasHistory ?? []).map((entry: any) =>
        entry.retiredAt === null ? { ...entry, retiredAt: now } : entry,
      );
      aliasHistory.push({ alias: nextName, setAt: now, retiredAt: null });
      changes.displayName = nextName;
      changes.profileNameHistory = history;
      changes.aliasHistory = aliasHistory.slice(-PROFILE_NAME_HISTORY_MAX);
    }
  }

  if (input.bio !== undefined) {
    changes.bio = validateBio(input.bio);
  }

  if (Object.keys(changes).length === 0) {
    return toEditableProfile(user);
  }

  const updated = await UserModel.findByIdAndUpdate(userId, { $set: changes }, { new: true }).lean();
  if (!updated) throw apiError(404, "USER_NOT_FOUND", "User not found");

  await AuditLogModel.create({
    adminId: userId,
    actor: { type: "user", id: userId },
    action: "profile.updated",
    resourceType: "user_profile",
    resourceId: userId,
    status: "success",
    metadata: { fields: Object.keys(changes) },
  });

  logger.info({ userId, fields: Object.keys(changes) }, "profile_updated");
  return toEditableProfile(updated);
}

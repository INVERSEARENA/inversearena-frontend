import { Schema, model, type Document } from "mongoose";

// ── Alias history entry (#1414) ──────────────────────────────────────────────

export interface AliasHistoryEntry {
  alias: string;
  setAt: string;       // ISO date string
  retiredAt: string | null; // ISO date string, null if currently active
}

// ── User document ─────────────────────────────────────────────────────────────

export interface UserPrivacySettings {
  hideHistory: boolean;
  hideFromSearch: boolean;
}

export interface ProfileNameHistoryEntry {
  name: string;
  nameKey: string;
  setAt: string;
  retiredAt: string | null;
}

export interface UserAvatar {
  contentType: "image/jpeg" | "image/png";
  data: string;
  width: number;
  height: number;
  updatedAt: string;
}

export interface UserDocument extends Document {
  walletAddress: string;
  displayName?: string;
  bio?: string;
  avatar?: UserAvatar;
  profileNameHistory: ProfileNameHistoryEntry[];
  /** Rotation history of public aliases. Wallet address is never stored here. */
  aliasHistory: AliasHistoryEntry[];
  /**
   * Arena watchlist (#1402): Prisma arena ids (Postgres `arenas.id`) the
   * user has bookmarked. Stored as plain strings — this document has no
   * foreign-key relationship to Postgres, so a watched arena that is
   * later deleted upstream just becomes a dangling id, resolved (or
   * dropped) by the caller when reading arena details, not by this model.
   */
  watchedArenaIds: string[];
  privacySettings?: UserPrivacySettings;
  isBanned?: boolean;
  joinedAt: Date;
  lastLoginAt: Date;
}

const AliasHistoryEntrySchema = new Schema<AliasHistoryEntry>(
  {
    alias:      { type: String, required: true },
    setAt:      { type: String, required: true },
    retiredAt:  { type: String, default: null },
  },
  { _id: false },
);

const ProfileNameHistoryEntrySchema = new Schema<ProfileNameHistoryEntry>(
  {
    name:      { type: String, required: true },
    nameKey:   { type: String, required: true },
    setAt:     { type: String, required: true },
    retiredAt: { type: String, default: null },
  },
  { _id: false },
);

const UserAvatarSchema = new Schema<UserAvatar>(
  {
    contentType: { type: String, enum: ["image/jpeg", "image/png"], required: true },
    data:        { type: String, required: true },
    width:       { type: Number, required: true },
    height:      { type: Number, required: true },
    updatedAt:   { type: String, required: true },
  },
  { _id: false },
);

const UserSchema = new Schema<UserDocument>(
  {
    walletAddress: { type: String, required: true, unique: true },
    displayName:   { type: String, default: undefined },
    bio:           { type: String, default: undefined },
    avatar:        { type: UserAvatarSchema, default: undefined },
    profileNameHistory: { type: [ProfileNameHistoryEntrySchema], default: [] },
    aliasHistory:  { type: [AliasHistoryEntrySchema], default: [] },
    watchedArenaIds: { type: [String], default: [] },
    privacySettings: {
      hideHistory: { type: Boolean, default: false },
      hideFromSearch: { type: Boolean, default: false },
    },
    isBanned:      { type: Boolean, default: false },
    joinedAt:      { type: Date, required: true },
    lastLoginAt:   { type: Date, required: true },
  },
  { timestamps: false },
);

// Sparse index on active alias for fast uniqueness checks (#1414).
// Only documents with at least one active alias entry are indexed.
UserSchema.index(
  { "aliasHistory.alias": 1 },
  { sparse: true, collation: { locale: "en", strength: 2 } },
);
UserSchema.index({ "profileNameHistory.nameKey": 1 });

export const UserModel = model<UserDocument>("User", UserSchema);

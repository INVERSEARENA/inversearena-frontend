import { Schema, model, type Document } from "mongoose";

export interface ProfileNameClaimDocument extends Document {
  nameKey: string;
  userId: string;
  displayName: string;
  reservedUntil: Date | null;
}

const ProfileNameClaimSchema = new Schema<ProfileNameClaimDocument>(
  {
    nameKey: { type: String, required: true, unique: true },
    userId: { type: String, required: true, index: true },
    displayName: { type: String, required: true },
    reservedUntil: { type: Date, default: null, index: true },
  },
  { timestamps: true },
);

export const ProfileNameClaimModel = model<ProfileNameClaimDocument>(
  "ProfileNameClaim",
  ProfileNameClaimSchema,
);

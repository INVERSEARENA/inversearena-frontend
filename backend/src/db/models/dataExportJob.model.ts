import { Schema, model, type Document } from "mongoose";

/** One row per data export, so a failed export leaves a trace (#1927). */
export interface DataExportJobDocument extends Document {
  userId: string;
  status: "running" | "completed" | "failed";
  /** Section being read when the export failed. */
  failedSection: string | null;
  error: string | null;
  /** Rows written per section. */
  counts: Record<string, number> | null;
  startedAt: Date;
  finishedAt: Date | null;
}

const DataExportJobSchema = new Schema<DataExportJobDocument>({
  userId: { type: String, required: true },
  status: { type: String, enum: ["running", "completed", "failed"], required: true, default: "running" },
  failedSection: { type: String, default: null },
  error: { type: String, default: null },
  counts: { type: Schema.Types.Mixed, default: null },
  startedAt: { type: Date, required: true, default: Date.now },
  finishedAt: { type: Date, default: null },
});

DataExportJobSchema.index({ userId: 1, startedAt: -1 });

export const DataExportJobModel = model<DataExportJobDocument>("DataExportJob", DataExportJobSchema);

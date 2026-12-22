import { z } from "zod";

/** Wire shape of `GET /api/dashboard/bootstrap` (only the fields rendered). */
function section<T extends z.ZodTypeAny>(data: T) {
  return z.object({
    state: z.enum(["ok", "unavailable", "stale"]),
    data: data.nullable(),
    pending: z.boolean(),
  });
}

export const sectionSchemas = {
  profile: section(z.object({ gamesPlayed: z.number(), gamesWon: z.number() })),
  watchlist: section(z.object({ watchedArenaIds: z.array(z.string()) })),
  portfolio: section(z.object({ totalExposure: z.number(), totalPendingClaims: z.number() })),
  notifications: section(z.object({ inAppEnabled: z.boolean() })),
  platform: section(z.object({ active: z.boolean() })),
};

export const bootstrapSchema = z.object({ sections: z.object(sectionSchemas) });

export type BootstrapSections = z.infer<typeof bootstrapSchema>["sections"];
export type SectionName = keyof BootstrapSections;

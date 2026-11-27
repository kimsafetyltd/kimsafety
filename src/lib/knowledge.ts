import { guides } from "@/lib/data/content";
import { listAdminGuides } from "@/lib/db";
import { sanitizePostHtml } from "@/lib/blog";
import type { Guide } from "@/lib/types";

export async function mergedGuides(): Promise<Guide[]> {
  // Build-safe: when the DB is unreachable (no DATABASE_URL at build time,
  // suspended Neon compute), serve the static guides so prerendering never
  // fails. The next ISR revalidation picks up admin edits once DB is back.
  let rows: Awaited<ReturnType<typeof listAdminGuides>>;
  try {
    rows = await listAdminGuides();
  } catch (err) {
    console.error("[knowledge] admin guides fetch failed, serving static guides:", (err as Error).message);
    return [...guides];
  }
  const overrides = rows.reduce<Record<string, Record<string, unknown>>>((acc, row) => {
    acc[row.slug] = JSON.parse(String(row.data)) as Record<string, unknown>;
    return acc;
  }, {});

  const merged = guides.map((g) => ({ ...g, ...(overrides[g.slug] ?? {}) }));

  const custom = rows
    .filter((row) => !(JSON.parse(String(row.data)) as { static?: boolean }).static)
    .map((row) => JSON.parse(String(row.data)) as Guide);
  return [...merged, ...custom];
}

export function sanitizeGuideHtml(html: string): string {
  return sanitizePostHtml(html);
}

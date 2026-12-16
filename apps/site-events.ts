export const siteOrigin = "https://shoalow.nheer.io";
export const legacySiteOrigin = "https://shoalow.niklas-heer.workers.dev";
export const siteOrigins = [siteOrigin, legacySiteOrigin] as const;
export const isSiteOrigin = (origin: string): boolean => siteOrigins.some((allowed) => allowed === origin);
export const siteEvents = [
  "view",
  "practice",
  "create-table",
  "join-table",
  "play-table",
  "round-end",
  "game-end",
] as const;
export type SiteEvent = (typeof siteEvents)[number];

export const siteOrigin = "https://shoalow.niklas-heer.workers.dev";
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

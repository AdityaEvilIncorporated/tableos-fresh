/**
 * Monthly list-price assumptions in US$ for asia-south1 (Mumbai), checked against the public
 * Google Cloud price pages in December 2026. They are estimates for a small deployment:
 * a handful of outlets, light traffic, no free-tier credits counted except where noted.
 */
export const COSTS = {
  free: { usd: 0, basis: 'No charge' },
  artifactRegistry: { usd: 0.1, basis: 'about 1 GB of images at USD 0.10 per GB-month' },
  cloudBuild: { usd: 0, basis: 'a few builds a month fit in the free 2,500 build-minutes' },
  cloudSql: { usd: 29.5, basis: 'db-g1-small shared core, zonal, about USD 27.60 plus 10 GB SSD at about USD 0.19 per GB-month' },
  secret: { usd: 0.06, basis: 'one active secret version at USD 0.06 per month; access charges are negligible' },
  migrationJob: { usd: 0.1, basis: 'a few one-minute job runs a month' },
  pitr: { usd: 1.5, basis: 'point-in-time recovery logs, about 7 days of write-ahead log at USD 0.08 per GB-month; 30 backups mostly incremental' },
  backupBucket: { usd: 0.5, basis: 'about 35 daily and 13 monthly compressed exports (a few GB) in Standard storage, second region' },
  backupJob: { usd: 0.3, basis: 'one 5–15 minute job run a night' },
  cloudRun: { usd: 6, basis: 'scales to zero; about 50 vCPU-hours and 25 GiB-hours of request time a month' },
} as const;

export type CostKey = keyof typeof COSTS;

export const usd = (n: number) => `US$${n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

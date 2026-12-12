import { existsSync, mkdirSync, readdirSync, unlinkSync } from 'node:fs';
import path from 'node:path';
import type { SqliteDb } from '../db/sqlite.ts';

export const KEEP_BACKUPS = 14;
const NAME = /^tableos-(\d{8})-(\d{6})(?:-(\d{3}))?(?:-(\d+))?\.db$/;

const two = (n: number) => String(n).padStart(2, '0');
function stamp(d: Date) {
  return `${d.getFullYear()}${two(d.getMonth() + 1)}${two(d.getDate())}-${two(d.getHours())}${two(d.getMinutes())}${two(d.getSeconds())}-${String(d.getMilliseconds()).padStart(3, '0')}`;
}

export const backupDir = (dataDir: string) => path.join(dataDir, 'backups');

/** Backups, oldest first. */
export function listBackups(dataDir: string): string[] {
  const dir = backupDir(dataDir);
  if (!existsSync(dir)) return [];
  return readdirSync(dir).filter((f) => NAME.test(f)).sort();
}

/** "12-12-2026 14:30" for a backup file name, in the PC's local time. */
export function backupLabel(name: string) {
  const m = NAME.exec(name);
  if (!m) return name;
  const [d, t] = [m[1], m[2]];
  return `${d.slice(6, 8)}-${d.slice(4, 6)}-${d.slice(0, 4)} ${t.slice(0, 2)}:${t.slice(2, 4)}`;
}

export const restoreWarning = (name: string) =>
  `Restoring replaces the data on this PC with the backup from ${backupLabel(name)}. Changes made after that time that were not synced are lost.`;

/** Online backup of the live database, then keep only the newest 14. */
export async function backupNow(db: SqliteDb, dataDir: string, now = new Date()) {
  const dir = backupDir(dataDir);
  mkdirSync(dir, { recursive: true });
  let name = `tableos-${stamp(now)}.db`;
  for (let i = 1; existsSync(path.join(dir, name)); i++) name = `tableos-${stamp(now)}-${i}.db`;
  await db.backup(path.join(dir, name));
  const all = listBackups(dataDir);
  for (const old of all.slice(0, Math.max(0, all.length - KEEP_BACKUPS))) unlinkSync(path.join(dir, old));
  return name;
}

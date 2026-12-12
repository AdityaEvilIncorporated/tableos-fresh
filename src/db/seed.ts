import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { migrate } from './migrate.ts';

export async function seed(databaseUrl?: string): Promise<void> {
  await migrate({ databaseUrl });
}

function isMainModule(): boolean {
  if (!process.argv[1]) return false;
  return import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
}

if (isMainModule()) {
  seed()
    .then(() => {
      console.log('Seed complete.');
    })
    .catch((err) => {
      console.error('Seed failed:', err);
      process.exit(1);
    });
}

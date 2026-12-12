import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { migrate } from './migrate.ts';

/** Seed: migrate, then load the seed contract (added by the schema-seed task). */
export async function seed(url = process.env.DATABASE_URL) {
  await migrate(url);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  seed()
    .then(() => console.log('Seed complete.'))
    .catch((e) => {
      console.error(e.message);
      process.exit(1);
    });
}

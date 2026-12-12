import path from 'node:path';
import { fileURLToPath } from 'node:url';

/** Repository root, resolved from this file (never from the working directory). */
export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
export const fromRoot = (...p: string[]) => path.join(ROOT, ...p);

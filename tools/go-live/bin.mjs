#!/usr/bin/env node
// Entry for `npx go-live`: runs the TypeScript CLI through tsx.
import { tsImport } from 'tsx/esm/api';

const { main } = await tsImport('./cli.ts', import.meta.url);
process.exit(await main(process.argv.slice(2)));

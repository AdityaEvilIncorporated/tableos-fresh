import { AsyncLocalStorage } from 'node:async_hooks';
import type { Transport } from '../escpos/transports.ts';
import type { SqliteStore } from './sqlite-adapter.ts';
import type { HubEntitlements } from '../shared/entitlements.ts';

/**
 * Set for every request the outlet hub serves. Several hubs can run in one process (tests do),
 * so the database, printer and keys travel with the request instead of living in module state.
 */
export interface HubContext {
  store: SqliteStore;
  localKey: string;
  transport: Transport;
  /** True while a restore from backup waits for its first sync. */
  billingBlocked: () => boolean;
  /** Features from the signed entitlement snapshot (src/hub/entitlements.ts). */
  features: (now: Date) => HubEntitlements;
}

const als = new AsyncLocalStorage<HubContext>();
export const runInHub = <T>(ctx: HubContext, fn: () => T) => als.run(ctx, fn);
export const hubContext = () => als.getStore();

import { conflict, invalid, notFound } from '../core/errors.ts';
import type pg from 'pg';
import {
  IPV4_MESSAGE, PrintError, createTransport, encodeDocument, isIPv4, renderEscpos,
  type PrintDoc, type PrinterSettings, type Transport,
} from '../escpos/index.ts';
import { hubContext } from '../db/context.ts';
import { billToDoc } from '../shared/bill-doc.ts';
import { readBill } from './billing.ts';
import { readTicket, type TicketView } from './orders.ts';

/** Who prints: the outlet the job belongs to. */
export interface PrintScope {
  restaurantId: string;
  outletId: string;
  now: Date;
}
export type JobKind = 'kot' | 'cancel' | 'bill' | 'test';
type Db = Pick<pg.PoolClient, 'query'>;

// The cloud never opens printer sockets; the hub swaps in a transport that can.
let cloudTransport: Transport = createTransport({ allowNetwork: false });
export function setPrintTransport(t: Transport) {
  cloudTransport = t;
}
const transport = () => hubContext()?.transport ?? cloudTransport;

const isUuid = (v: unknown): v is string => typeof v === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(v);

function istParts(d: Date) {
  const ist = new Date(d.getTime() + 330 * 60_000).toISOString();
  return { date: `${ist.slice(8, 10)}-${ist.slice(5, 7)}-${ist.slice(0, 4)}`, time: ist.slice(11, 16) };
}

export function ticketDoc(t: TicketView): PrintDoc {
  const base = {
    number: t.number,
    table: t.table,
    ...istParts(new Date(t.createdAt)),
    staff: t.staff,
    station: t.stationName ?? null,
    lines: t.lines.map((l) => ({ qty: l.qty, name: l.name, variant: l.variant, addons: l.addons, note: l.note || null })),
  };
  return t.kind === 'cancel' ? { type: 'cancel', ...base, reason: t.reason ?? '' } : { type: 'kot', ...base };
}

export async function printerSettings(db: Db, outletId: string) {
  const r = await db.query(`SELECT name, printer_mode, printer_ip, printer_port, printer_tested_at FROM outlets WHERE id = $1`, [outletId]);
  const o = r.rows[0];
  return {
    outlet: o.name as string,
    mode: o.printer_mode as 'virtual' | 'network',
    ip: (o.printer_ip as string | null) ?? null,
    port: o.printer_port as number,
    testedAt: o.printer_tested_at ? new Date(o.printer_tested_at).toISOString() : null,
  };
}

function target(s: Awaited<ReturnType<typeof printerSettings>>): PrinterSettings {
  return s.mode === 'network' && s.ip ? { mode: 'network', host: s.ip, port: s.port } : { mode: 'virtual' };
}

/** Try to deliver one job with the outlet's current settings. A failure is recorded, never thrown. */
async function deliver(db: Db, outletId: string, id: string, bytes: Uint8Array) {
  const settings = await printerSettings(db, outletId);
  let error: string | null = null;
  try {
    await transport().deliver({ id, bytes }, target(settings));
  } catch (e) {
    error = e instanceof PrintError || e instanceof Error ? e.message : 'The printer did not accept the job. Press Retry.';
  }
  await db.query(
    `UPDATE print_jobs SET status = $2, error = $3, attempts = attempts + 1, updated_at = now() WHERE id = $1`,
    [id, error ? 'failed' : 'printed', error],
  );
  return !error;
}

/** Create a job for a document and print it at once. The order or bill stays whatever happens. */
export async function printDoc(db: Db, s: PrintScope, kind: JobKind, refId: string | null, doc: PrintDoc, opts: { reprint?: boolean; inline?: boolean } = {}) {
  const bytes = encodeDocument(doc, { reprint: opts.reprint });
  const r = await db.query(
    `INSERT INTO print_jobs(restaurant_id, outlet_id, kind, ref_id, is_reprint, escpos, created_at, updated_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $7) RETURNING id`,
    [s.restaurantId, s.outletId, kind, refId, Boolean(opts.reprint), Buffer.from(bytes), s.now],
  );
  const id = r.rows[0].id as string;
  const after = (db as { afterCommit?: (() => Promise<void>)[] }).afterCommit;
  if (after && !opts.inline) {
    // Hub: talk to the printer after COMMIT so a slow printer never holds the write lock.
    // The request still waits for it, so the caller sees the job's final status.
    const hub = hubContext()!;
    after.push(async () => {
      await hub.store.tx((tx) => deliver(tx as unknown as Db, s.outletId, id, bytes));
    });
    return readJob(db, id);
  }
  await deliver(db, s.outletId, id, bytes);
  return readJob(db, id);
}

export const printTicket = (db: Db, s: PrintScope, t: TicketView, opts: { reprint?: boolean } = {}) =>
  printDoc(db, s, t.kind === 'cancel' ? 'cancel' : 'kot', t.id, ticketDoc(t), opts);

export async function printBill(db: Db, s: PrintScope, billId: string, opts: { reprint?: boolean } = {}) {
  const bill = await readBill(db, s.outletId, billId);
  return printDoc(db, s, 'bill', bill.id, { ...billToDoc(bill) }, opts);
}

function jobView(j: Record<string, unknown>) {
  const bytes = j.escpos ? new Uint8Array(j.escpos as Buffer) : new Uint8Array();
  const lines = renderEscpos(bytes);
  return {
    id: j.id as string,
    type: j.kind as JobKind,
    refId: (j.ref_id as string | null) ?? null,
    reprint: j.is_reprint as boolean,
    status: j.status as 'queued' | 'printed' | 'failed',
    error: (j.error as string | null) ?? null,
    attempts: j.attempts as number,
    createdAt: new Date(j.created_at as string).toISOString(),
    title: jobTitle(j.kind as JobKind, lines),
    preview: { lines },
  };
}
export type PrintJobView = ReturnType<typeof jobView>;

function jobTitle(kind: JobKind, lines: string[]) {
  const find = (re: RegExp) => lines.map((l) => l.trim()).find((l) => re.test(l));
  if (kind === 'test') return 'Test print';
  if (kind === 'bill') return `Bill ${find(/^Invoice/)?.replace(/^Invoice( No\.?)?:?\s*/, '') ?? ''}`.trim();
  return (find(/^(KOT|CANCELLED)/) ?? 'Kitchen ticket').replace(/\s{2,}/g, ' · ');
}

export async function readJob(db: Db, id: string) {
  if (!isUuid(id)) throw notFound('This print job does not exist. Reload Prints to see the current list.');
  const r = await db.query(`SELECT * FROM print_jobs WHERE id = $1`, [id]);
  if (!r.rowCount) throw notFound('This print job does not exist. Reload Prints to see the current list.');
  return jobView(r.rows[0]);
}

export async function jobBytes(db: Db, id: string) {
  if (!isUuid(id)) throw notFound('This print job does not exist. Reload Prints to see the current list.');
  const r = await db.query(`SELECT escpos FROM print_jobs WHERE id = $1`, [id]);
  if (!r.rowCount) throw notFound('This print job does not exist. Reload Prints to see the current list.');
  return new Uint8Array(r.rows[0].escpos as Buffer);
}

export async function listJobs(db: Db, outletId: string, opts: { status?: string } = {}) {
  const r = await db.query(
    `SELECT * FROM print_jobs WHERE outlet_id = $1 AND ($2::text IS NULL OR status = $2) ORDER BY created_at DESC, id DESC LIMIT 100`,
    [outletId, opts.status ?? null],
  );
  return r.rows.map(jobView);
}

/** Retry uses the outlet's current printer settings. */
export async function retryJob(db: Db, s: PrintScope, id: string) {
  const job = await readJob(db, id);
  if (job.status === 'printed') throw conflict('This job is already printed. Use Reprint for another copy.', 'already_printed');
  await db.query(`SELECT 1 FROM print_jobs WHERE id = $1 FOR UPDATE`, [id]);
  await deliver(db, s.outletId, id, await jobBytes(db, id));
  return readJob(db, id);
}

/** A new job for the same document, marked *** REPRINT ***. */
export async function reprintJob(db: Db, s: PrintScope, id: string) {
  const job = await readJob(db, id);
  if (job.type === 'test') return testPrint(db, s);
  if (!job.refId) throw conflict('This job cannot be reprinted. Reprint the KOT or bill it came from instead.', 'not_reprintable');
  return job.type === 'bill' ? printBill(db, s, job.refId, { reprint: true }) : reprintTicket(db, s, job.refId);
}

export async function reprintTicket(db: Db, s: PrintScope, ticketId: string) {
  return printTicket(db, s, await readTicket(db, ticketId), { reprint: true });
}

export async function testPrint(db: Db, s: PrintScope) {
  const settings = await printerSettings(db, s.outletId);
  const job = await printDoc(db, s, 'test', null, { type: 'test', outlet: settings.outlet, ...istParts(s.now) }, { inline: true });
  if (job.status === 'printed') await db.query(`UPDATE outlets SET printer_tested_at = $2, updated_at = now() WHERE id = $1`, [s.outletId, s.now]);
  return job;
}

export async function savePrinterSettings(db: Db, outletId: string, body: Record<string, unknown>) {
  const mode = body.mode;
  if (mode !== 'virtual' && mode !== 'network') throw invalid({ mode: 'Choose Virtual or Network.' });
  const current = await printerSettings(db, outletId);
  let ip = current.ip;
  let port = current.port;
  if (mode === 'network') {
    ip = typeof body.ip === 'string' ? body.ip.trim() : '';
    if (!isIPv4(ip)) throw invalid({ ip: IPV4_MESSAGE }, IPV4_MESSAGE);
    port = body.port === undefined || body.port === null || body.port === '' ? 9100 : Number(body.port);
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw invalid({ port: 'Enter a port from 1 to 65535.' });
  }
  await db.query(`UPDATE outlets SET printer_mode = $2, printer_ip = $3, printer_port = $4, updated_at = now() WHERE id = $1`, [outletId, mode, ip, port]);
  return printerSettings(db, outletId);
}

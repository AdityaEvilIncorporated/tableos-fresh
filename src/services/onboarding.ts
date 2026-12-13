import type pg from 'pg';
import { conflict, invalid, notFound } from '../core/errors.ts';
import type { AdminActor } from './admin-audit.ts';
import { getRestaurant, insertRestaurant, issueInvite, type NewRestaurant } from './restaurants.ts';
import { applyTemplate, getTemplate } from './templates.ts';
import { lockPrice } from './pricing.ts';

type Db = Pick<pg.PoolClient, 'query'>;

/** Onboarding stages in order (docs/onboarding-plan.md 4). `blocked` is a flag, not a stage. */
export const STAGES = ['draft', 'created', 'owner_joined', 'setup', 'test_bill_done', 'live', 'confirmed'] as const;
export type Stage = (typeof STAGES)[number];
export const STAGE_NAMES: Record<Stage, string> = {
  draft: 'Draft',
  created: 'Invite sent',
  owner_joined: 'Owner joined',
  setup: 'Setting up',
  test_bill_done: 'Test bill done',
  live: 'Live',
  confirmed: 'Go-live confirmed',
};

/** Move a restaurant's onboarding forward to `stage` (never backwards unless `force`). Records when each stage started. */
export async function setStage(db: Db, restaurantId: string, stage: Stage, now: Date, opts: { force?: boolean } = {}) {
  const r = await db.query(`SELECT stage FROM onboarding WHERE restaurant_id = $1 FOR UPDATE`, [restaurantId]);
  if (!r.rowCount) return false;
  const cur = r.rows[0].stage as Stage;
  if (!opts.force && STAGES.indexOf(stage) <= STAGES.indexOf(cur)) return false;
  await db.query(
    `UPDATE onboarding SET stage = $2, stage_started_at = $3::timestamptz, stage_times = stage_times || jsonb_build_object($2::text, $3::text), updated_at = now()
      WHERE restaurant_id = $1`,
    [restaurantId, stage, now.toISOString()],
  );
  return true;
}

async function checkPlan(db: Db, planId: string) {
  const p = await db.query(`SELECT id, trial_days FROM plans WHERE id = $1 AND active AND kind = 'legacy'`, [planId]);
  if (!p.rowCount) throw invalid({ planId: 'Choose a plan from the list.' });
  return p.rows[0] as { id: string; trial_days: number };
}

/**
 * One-click create (docs/onboarding-plan.md 7.1): restaurant, outlet, plan (trial starts at go-live), onboarding row,
 * template menu and tables, and the owner invite with QR and WhatsApp link. A draft gets everything but the invite.
 */
export async function quickCreate(
  db: Db, input: NewRestaurant, actor: AdminActor & { role: string }, baseUrl: string, now: Date, requestId?: string,
) {
  await checkPlan(db, input.planId);
  const template = input.templateKey ? await getTemplate(db, input.templateKey) : null;
  if (template && !template.active) throw invalid({ templateKey: 'This template is turned off. Choose another.' });
  const created = await insertRestaurant(db, input, requestId);
  if (created.repeated) {
    // A retried create: the first call made everything; only a new invite link is issued (the first one is kept only as a hash).
    const rest = await getRestaurant(db, created.id);
    const invite = rest.status === 'draft' ? null : await issueInvite(db, { id: created.id, name: rest.name, ownerPhone: input.ownerPhone }, input.ownerEmail, baseUrl, now);
    return { restaurant: rest, invite, applied: { items: 0, tables: 0 }, template: null, repeated: true };
  }
  await db.query(`INSERT INTO subscriptions(restaurant_id, plan_id, status) VALUES ($1, $2, 'trial')`, [created.id, input.planId]);
  await lockPrice(db, created.id, input.planId, now, 'onboarding');
  const stage: Stage = input.draft ? 'draft' : 'created';
  await db.query(
    `INSERT INTO onboarding(restaurant_id, stage, stage_started_at, stage_times, template_key, template_version, template_data, assigned_agent_id, created_by_email, created_at)
     VALUES ($1, $2, $3::timestamptz, jsonb_build_object($2::text, $3::text), $4, $5, $6, $7, $8, $3::timestamptz)`,
    [
      created.id, stage, now.toISOString(), template?.key ?? null, template?.version ?? null,
      JSON.stringify(template ? { stations: template.data.stations, printerWidth: template.data.printerWidth, staffRoles: template.data.staffRoles, outsideGst: template.data.outsideGst } : {}),
      actor.role === 'agent' ? actor.id : null, actor.email,
    ],
  );
  const applied = template ? await applyTemplate(db, { restaurantId: created.id, outletId: created.outletId, outletCode: created.outletCode }, template) : { items: 0, tables: 0 };
  const invite = input.draft ? null : await issueInvite(db, { id: created.id, name: input.name, ownerPhone: input.ownerPhone }, input.ownerEmail, baseUrl, now);
  return { restaurant: await getRestaurant(db, created.id), invite, applied, template: template ? { key: template.key, name: template.name, version: template.version } : null, repeated: false };
}

/** `Create restaurant` on a draft: it becomes active and the owner is invited. */
export async function finishDraft(db: Db, id: string, baseUrl: string, now: Date) {
  const rest = await getRestaurant(db, id);
  if (rest.status !== 'draft') throw conflict('This restaurant is already created. Use New invite link to invite the owner again.', 'not_draft');
  const contact = await db.query(`SELECT owner_email, owner_phone FROM restaurants WHERE id = $1`, [id]);
  const { owner_email: email, owner_phone: phone } = contact.rows[0];
  if (email && (await db.query(`SELECT 1 FROM "user" WHERE lower(email) = lower($1)`, [email])).rowCount) {
    throw conflict('An account with this email already exists. Change the owner email on the draft first.', 'email_taken');
  }
  await db.query(`UPDATE restaurants SET status = 'active', status_seq = status_seq + 1, updated_at = now() WHERE id = $1`, [id]);
  await setStage(db, id, 'created', now);
  const invite = await issueInvite(db, { id, name: rest.name, ownerPhone: phone }, email, baseUrl, now);
  return { restaurant: await getRestaurant(db, id), invite };
}

export interface OnboardingView {
  stage: Stage;
  stageName: string;
  stageStartedAt: string;
  stageTimes: Partial<Record<Stage | 'first_bill', string>>;
  templateKey: string | null;
  templateVersion: number | null;
  templateData: Record<string, unknown>;
  assignedAgentId: string | null;
  createdByEmail: string | null;
  blockedReason: string | null;
  steps: Record<string, string>;
  planId: string | null;
}

export async function onboardingOf(db: Db, restaurantId: string): Promise<OnboardingView | null> {
  const r = await db.query(
    `SELECT o.*, s.plan_id FROM onboarding o LEFT JOIN subscriptions s ON s.restaurant_id = o.restaurant_id WHERE o.restaurant_id = $1`,
    [restaurantId],
  );
  const o = r.rows[0];
  if (!o) return null;
  return {
    stage: o.stage,
    stageName: STAGE_NAMES[o.stage as Stage],
    stageStartedAt: new Date(o.stage_started_at).toISOString(),
    stageTimes: o.stage_times,
    templateKey: o.template_key,
    templateVersion: o.template_version,
    templateData: o.template_data,
    assignedAgentId: o.assigned_agent_id,
    createdByEmail: o.created_by_email,
    blockedReason: o.blocked_reason,
    steps: o.steps,
    planId: o.plan_id ?? null,
  };
}

/** Edit a draft's details before the owner is invited (agent prepares it before the visit). */
export async function updateDraft(db: Db, id: string, input: NewRestaurant) {
  const rest = await getRestaurant(db, id);
  if (rest.status !== 'draft') throw conflict('Only drafts can be changed here. The owner edits details in their setup wizard.', 'not_draft');
  if (input.gstin && (await db.query(`SELECT 1 FROM restaurants WHERE gstin = $1 AND id <> $2`, [input.gstin, id])).rowCount) {
    throw conflict('A restaurant with this GSTIN already exists.', 'gstin_taken');
  }
  if (input.ownerEmail && (await db.query(`SELECT 1 FROM "user" WHERE lower(email) = $1`, [input.ownerEmail])).rowCount) {
    throw conflict('An account with this email already exists. Use another email for the owner.', 'email_taken');
  }
  await db.query(
    `UPDATE restaurants SET name = $2, address = $3, gstin = $4, fssai = $5, city = $6, owner_name = $7, owner_phone = $8, owner_email = $9, updated_at = now()
      WHERE id = $1`,
    [id, input.name, input.address, input.gstin, input.fssai, input.city, input.ownerName, input.ownerPhone, input.ownerEmail],
  );
  await checkPlan(db, input.planId);
  await db.query(`UPDATE subscriptions SET plan_id = $2, updated_at = now() WHERE restaurant_id = $1`, [id, input.planId]);
  return getRestaurant(db, id);
}

export function requireOnboarding<T>(o: T | null): T {
  if (!o) throw notFound('This restaurant was set up before onboarding tracking. There is no onboarding record for it.', 'no_onboarding');
  return o;
}

/**
 * Menu photo or PDF to draft rows (docs/onboarding-plan.md 7.3, path 4). Runs only when ANTHROPIC_API_KEY is set on the
 * server; no key lives in the repo. The rows always go to the review screen, which will not save until a person ticks
 * "I checked every row".
 */
import type Anthropic from '@anthropic-ai/sdk';
import type { DraftRow } from '../shared/menu-rows.ts';

export const PHOTO_NOT_SET_UP = 'Photo import is not set up on this server. Paste or upload a file instead.';
export const PHOTO_TYPES: Record<string, 'image/jpeg' | 'image/png' | 'image/webp' | 'application/pdf'> = {
  'image/jpeg': 'image/jpeg', 'image/jpg': 'image/jpeg', 'image/png': 'image/png', 'image/webp': 'image/webp', 'application/pdf': 'application/pdf',
};
export const MAX_PHOTO_BYTES = 10 * 1024 * 1024;

export type Extractor = (data: Buffer, mediaType: string) => Promise<DraftRow[]>;

const SCHEMA = {
  type: 'object',
  properties: {
    rows: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          category: { type: 'string' },
          item: { type: 'string' },
          variant: { type: 'string' },
          price: { type: 'string' },
        },
        required: ['category', 'item', 'variant', 'price'],
        additionalProperties: false,
      },
    },
  },
  required: ['rows'],
  additionalProperties: false,
} as const;

const PROMPT = `This is a restaurant menu from India. List every dish with its price, in menu order.
- category: the section heading the dish is under (like Starters, Main Course, Beverages). Use "Menu" if there is none.
- item: the dish name as printed, without the price or description.
- variant: the size or portion when the dish has several prices (Half, Full, Small, Large, 6 pcs). Otherwise empty.
  A dish with two prices gets one row per price.
- price: the price in rupees as digits only, like 250 or 250.50. Empty if no price is printed.
Do not invent dishes or prices. If a price is hard to read, give your best reading; a person checks every row.`;

/** The real extractor: one Messages API call with structured output. */
function claudeExtractor(apiKey: string): Extractor {
  let client: Anthropic | null = null;
  return async (data, mediaType) => {
    // Loaded on first use, so the outlet's Windows app never loads it.
    if (!client) client = new (await import('@anthropic-ai/sdk')).default({ apiKey, timeout: 120_000 });
    const source = { type: 'base64' as const, media_type: mediaType as 'image/png', data: data.toString('base64') };
    const fileBlock = mediaType === 'application/pdf'
      ? { type: 'document' as const, source: { ...source, media_type: 'application/pdf' as const } }
      : { type: 'image' as const, source };
    const res = await client.beta.messages.create({
      model: process.env.MENU_EXTRACT_MODEL || 'claude-opus-5-5',
      max_tokens: 16000,
      betas: ['server-side-fallback-2026-07-01'],
      fallbacks: 'default',
      output_config: { effort: 'low', format: { type: 'json_schema', schema: SCHEMA } },
      messages: [{ role: 'user', content: [fileBlock, { type: 'text', text: PROMPT }] }],
    } as unknown as Parameters<Anthropic['beta']['messages']['create']>[0]) as Anthropic.Beta.BetaMessage;
    if (res.stop_reason === 'refusal') throw new Error('The menu could not be read from this file.');
    const text = res.content.map((b) => (b.type === 'text' ? b.text : '')).join('');
    const parsed = JSON.parse(text) as { rows: { category: string; item: string; variant: string; price: string }[] };
    return parsed.rows.map((r) => ({ category: r.category, item: r.item, variant: r.variant, price: r.price, gst_rate: '', addons: '' }));
  };
}

/** Rows a test can rely on (non-production only, asked for with the X-TableOS-Fake-Extract header). */
export const fakeExtractor: Extractor = async () => [
  { category: 'Starters', item: 'Corn Cheese Balls', variant: 'Half', price: '180', gst_rate: '', addons: '' },
  { category: 'Starters', item: 'Corn Cheese Balls', variant: 'Full', price: '320', gst_rate: '', addons: '' },
  { category: 'Starters', item: 'Hara Bhara Kabab', variant: '', price: '210', gst_rate: '', addons: '' },
  { category: 'Main Course', item: 'Kadai Mushroom', variant: '', price: '2600', gst_rate: '', addons: '' },
  { category: 'Main Course', item: 'Jeera Pulao', variant: '', price: '150', gst_rate: '', addons: '' },
  { category: 'Main Course', item: 'Lachha Paratha', variant: '', price: '60', gst_rate: '', addons: '' },
  { category: 'Main Course', item: 'Kaju Curry', variant: '', price: '240', gst_rate: '', addons: '' },
];

let override: Extractor | null = null;
/** Unit tests swap the extractor. */
export function setExtractor(e: Extractor | null) {
  override = e;
}

export function photoExtractor(): Extractor | null {
  if (override) return override;
  const key = process.env.ANTHROPIC_API_KEY;
  return key ? claudeExtractor(key) : null;
}

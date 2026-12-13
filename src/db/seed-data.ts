import { createHash } from 'node:crypto';
import { base32Encode } from '../core/totp.ts';

/**
 * The seed contract: fixed demo data the tests and demos rely on. Ids are derived from
 * stable keys, so PostgreSQL and the SQLite hub get the same ids and re-seeding is a no-op.
 * Documented in docs/seed.md.
 */
export function seedId(key: string): string {
  const h = createHash('sha256').update(`tableos-seed:${key}`).digest('hex');
  const variant = ((parseInt(h[16], 16) & 0x3) | 0x8).toString(16);
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-5${h.slice(13, 16)}-${variant}${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

/**
 * Admin TOTP key. Better Auth uses the raw key text; authenticator apps take its base32 form,
 * ADMIN_TOTP_BASE32 (SHA-1, 6 digits, 30 s).
 */
export const ADMIN_TOTP_RAW = 'tableos-demo-admin-totp-key-0001';
export const ADMIN_TOTP_BASE32 = base32Encode(Buffer.from(ADMIN_TOTP_RAW, 'utf8'));

export const SEED_ADMIN = { email: 'admin@tableos.test', password: 'demo-admin-pass', name: 'TableOS Admin' };
/** A support admin (control center v2): same authenticator key as the super admin. */
export const SEED_SUPPORT_ADMIN = { email: 'support@tableos.test', password: 'demo-support-pass', name: 'TableOS Support' };
export const SEED_AGENT_ADMIN = { email: 'agent@tableos.test', password: 'demo-agent-pass', name: 'TableOS Onboarding' };

export type Role = 'owner' | 'manager' | 'cashier' | 'waiter' | 'kitchen';

export interface SeedItem {
  name: string;
  category: string;
  pricePaise: number;
  gstRate: 0 | 5 | 12 | 18;
  outOfStock?: boolean;
  variants?: { name: string; pricePaise: number }[];
  addons?: { name: string; pricePaise: number }[];
}

export interface SeedOutlet {
  key: string;
  /** Outlets of one restaurant share the key of its first outlet here (the max features demo). */
  restaurantKey?: string;
  restaurant: { name: string; address: string; gstin: string; fssai: string };
  outlet: { code: string; name: string };
  owner?: { email: string; password: string; name: string; staffName: string; pin: string };
  staff: { name: string; role: Role; pin: string }[];
  tables: { label: string; seats: number }[];
  categories: string[];
  items: SeedItem[];
  invitations: { email: string; token: string; expiresAt: string }[];
}

const range = (n: number, f: (i: number) => { label: string; seats: number }) => Array.from({ length: n }, (_, i) => f(i + 1));

export const SEED: SeedOutlet[] = [
  {
    key: 'DEMO',
    restaurant: { name: 'Demo Dhaba', address: '12 MG Road, Bengaluru 560001', gstin: '29ABCDE1234F1Z5', fssai: '11223344556677' },
    outlet: { code: 'DEMO', name: 'Demo Dhaba' },
    owner: { email: 'owner@demo.test', password: 'demo-owner-pass', name: 'Priya', staffName: 'Priya', pin: '9999' },
    staff: [
      { name: 'Arjun', role: 'cashier', pin: '1111' },
      { name: 'Meera', role: 'manager', pin: '2222' },
      { name: 'Ravi', role: 'waiter', pin: '3333' },
    ],
    tables: range(30, (i) => ({ label: `T${i}`, seats: 4 })),
    categories: ['Starters', 'Main Course', 'Breads', 'Desserts', 'Beverages'],
    items: [
      { name: 'Paneer Tikka', category: 'Starters', pricePaise: 25000, gstRate: 5 },
      {
        name: 'Dal Makhani',
        category: 'Main Course',
        pricePaise: 18000,
        gstRate: 5,
        variants: [
          { name: 'Half', pricePaise: 18000 },
          { name: 'Full', pricePaise: 30000 },
        ],
      },
      { name: 'Veg Biryani', category: 'Main Course', pricePaise: 28000, gstRate: 5 },
      { name: 'Butter Naan', category: 'Breads', pricePaise: 6000, gstRate: 5, addons: [{ name: 'Extra butter', pricePaise: 1500 }] },
      { name: 'Gulab Jamun', category: 'Desserts', pricePaise: 12000, gstRate: 5, outOfStock: true },
      { name: 'Fresh Lime Soda', category: 'Beverages', pricePaise: 9000, gstRate: 18 },
    ],
    invitations: [],
  },
  {
    key: 'CAFE',
    restaurant: { name: 'Second Cafe', address: '5 Park Street, Mumbai 400001', gstin: '27FGHIJ5678K1Z3', fssai: '99887766554433' },
    outlet: { code: 'CAFE', name: 'Second Cafe' },
    owner: { email: 'cafe-owner@demo.test', password: 'cafe-owner-pass', name: 'Kabir', staffName: 'Kabir', pin: '8888' },
    staff: [],
    tables: range(5, (i) => ({ label: `C${i}`, seats: 4 })),
    categories: ['Beverages'],
    items: [{ name: 'Cold Coffee', category: 'Beverages', pricePaise: 15000, gstRate: 5 }],
    invitations: [],
  },
  {
    key: 'FRSH',
    restaurant: { name: 'Fresh Bowl', address: '3 Lodhi Road, New Delhi 110003', gstin: '07KLMNO9012P1Z1', fssai: '12345678901234' },
    outlet: { code: 'FRSH', name: 'Fresh Bowl' },
    staff: [],
    tables: [],
    categories: [],
    items: [],
    invitations: [
      { email: 'new-owner@fresh.test', token: 'seed-invite-token-0001', expiresAt: '2099-12-31T23:59:59Z' },
      { email: 'late-owner@fresh.test', token: 'seed-invite-token-expired', expiresAt: '2026-01-01T00:00:00Z' },
    ],
  },
];

/** Ids for one outlet's seed rows. */
export const ids = {
  restaurant: (o: string) => seedId(`${o}:restaurant`),
  outlet: (o: string) => seedId(`${o}:outlet`),
  user: (email: string) => seedId(`user:${email}`),
  staff: (o: string, name: string) => seedId(`${o}:staff:${name}`),
  category: (o: string, name: string) => seedId(`${o}:category:${name}`),
  item: (o: string, name: string) => seedId(`${o}:item:${name}`),
  variant: (o: string, item: string, name: string) => seedId(`${o}:variant:${item}:${name}`),
  addon: (o: string, item: string, name: string) => seedId(`${o}:addon:${item}:${name}`),
  table: (o: string, label: string) => seedId(`${o}:table:${label}`),
  invitation: (o: string, email: string) => seedId(`${o}:invitation:${email}`),
};

/** Fixed per-outlet PIN keys for seeded outlets, so re-seeding keeps the same pin_lookup values. */
export const seedPinKey = (o: string) => createHash('sha256').update(`tableos-seed-pin-key:${o}`).digest('hex');

export const sha256 = (s: string) => createHash('sha256').update(s).digest('hex');

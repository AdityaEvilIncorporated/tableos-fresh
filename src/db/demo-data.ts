import type { SeedItem, SeedOutlet } from './seed-data.ts';

/**
 * The sample restaurant for demos (`npm run db:demo`), documented in docs/DEMO.md.
 * Separate from the seed contract (docs/seed.md), which tests rely on and which stays unchanged.
 */
export const SAMPLE_KEY = 'SRK';

const item = (name: string, category: string, rupees: number, extra: Partial<SeedItem> = {}): SeedItem => ({
  name, category, pricePaise: rupees * 100, gstRate: 5, ...extra,
});

export const SAMPLE: SeedOutlet = {
  key: SAMPLE_KEY,
  restaurant: {
    name: 'Spice Route Kitchen',
    address: '42 FC Road, Shivajinagar, Pune 411005',
    gstin: '27AAPFS4821K1Z6',
    fssai: '11522998000123',
  },
  outlet: { code: 'SRK', name: 'Spice Route Kitchen' },
  owner: { email: 'owner@spiceroute.test', password: 'spice-owner-pass', name: 'Kavya Kulkarni', staffName: 'Kavya', pin: '4321' },
  staff: [
    { name: 'Rohan', role: 'manager', pin: '2468' },
    { name: 'Sneha', role: 'cashier', pin: '1357' },
    { name: 'Imran', role: 'waiter', pin: '8642' },
    { name: 'Lata', role: 'waiter', pin: '9753' },
  ],
  tables: [
    ...Array.from({ length: 10 }, (_, i) => ({ label: `T${i + 1}`, seats: i < 6 ? 4 : 2 })),
    { label: 'F1', seats: 6 },
    { label: 'F2', seats: 6 },
    { label: 'P1', seats: 8 },
    { label: 'P2', seats: 8 },
  ],
  categories: ['Starters', 'Tandoor', 'Main Course', 'Rice and Biryani', 'Breads', 'South Indian', 'Desserts', 'Beverages'],
  items: [
    item('Veg Spring Roll', 'Starters', 180),
    item('Chilli Paneer', 'Starters', 240, { variants: [{ name: 'Dry', pricePaise: 24000 }, { name: 'Gravy', pricePaise: 26000 }] }),
    item('Crispy Corn', 'Starters', 190),
    item('Masala Papad', 'Starters', 70),
    item('Paneer Tikka', 'Tandoor', 260),
    item('Tandoori Chicken', 'Tandoor', 320, { variants: [{ name: 'Half', pricePaise: 32000 }, { name: 'Full', pricePaise: 560_00 }] }),
    item('Chicken Malai Tikka', 'Tandoor', 340),
    item('Paneer Butter Masala', 'Main Course', 280),
    item('Dal Tadka', 'Main Course', 190),
    item('Kadai Chicken', 'Main Course', 330),
    item('Butter Chicken', 'Main Course', 360, { addons: [{ name: 'Extra gravy', pricePaise: 6000 }] }),
    item('Veg Kolhapuri', 'Main Course', 240),
    item('Chicken Dum Biryani', 'Rice and Biryani', 340, { variants: [{ name: 'Regular', pricePaise: 34000 }, { name: 'Family', pricePaise: 89000 }] }),
    item('Veg Biryani', 'Rice and Biryani', 260),
    item('Jeera Rice', 'Rice and Biryani', 160),
    item('Butter Naan', 'Breads', 60, { addons: [{ name: 'Garlic', pricePaise: 1500 }, { name: 'Cheese', pricePaise: 4000 }] }),
    item('Tandoori Roti', 'Breads', 35),
    item('Laccha Paratha', 'Breads', 70),
    item('Masala Dosa', 'South Indian', 150),
    item('Idli Sambar', 'South Indian', 90),
    item('Gulab Jamun', 'Desserts', 90),
    item('Rasmalai', 'Desserts', 140, { outOfStock: true }),
    item('Masala Chaas', 'Beverages', 70),
    item('Sweet Lassi', 'Beverages', 110),
    item('Fresh Lime Soda', 'Beverages', 90, { gstRate: 18 }),
    item('Cold Coffee', 'Beverages', 160, { gstRate: 18 }),
    item('Packaged Water', 'Beverages', 20, { gstRate: 18 }),
  ],
  invitations: [],
};

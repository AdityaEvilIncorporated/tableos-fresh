/**
 * Built-in onboarding templates (docs/onboarding-plan.md 7.2). Menus use the CSV import format
 * (category,item,variant,price,gst_rate,addons), so applying a template goes through the same checks as an import.
 * GST rates are defaults for the owner to review, not tax advice.
 */
export interface TemplateData {
  /** Menu in the CSV import format. */
  menuCsv: string;
  /** Table ranges like "T1-T10, P1-P4". */
  tables: string;
  seats: number;
  stations: string[];
  /** Receipt width in mm. */
  printerWidth: 58 | 80;
  /** Suggested staff by role (people are added in bulk staff). */
  staffRoles: { manager: number; cashier: number; waiter: number };
  /** Items sold outside GST (alcohol, state VAT); flagged for owner review. */
  outsideGst: string[];
}

export interface BuiltinTemplate {
  key: string;
  name: string;
  description: string;
  position: number;
  data: TemplateData;
}

const H = 'category,item,variant,price,gst_rate,addons';
const csv = (lines: string[]) => [H, ...lines].join('\n') + '\n';

const CAFE = csv([
  'Coffee,Espresso,,120,5,',
  'Coffee,Cappuccino,Regular,160,5,Extra shot:40; Oat milk:50',
  'Coffee,Cappuccino,Large,200,5,Extra shot:40; Oat milk:50',
  'Coffee,Cafe Latte,Regular,170,5,Extra shot:40; Hazelnut syrup:40',
  'Coffee,Cafe Latte,Large,210,5,Extra shot:40; Hazelnut syrup:40',
  'Coffee,Cold Coffee,,180,5,Ice cream:50',
  'Coffee,Americano,,140,5,',
  'Tea,Masala Chai,,60,5,',
  'Tea,Green Tea,,90,5,',
  'Tea,Lemon Iced Tea,,130,5,',
  'Shakes,Chocolate Shake,,190,5,',
  'Shakes,Strawberry Shake,,190,5,',
  'Shakes,Oreo Shake,,210,5,',
  'Sandwiches,Veg Grilled Sandwich,,160,5,Cheese:30',
  'Sandwiches,Paneer Tikka Sandwich,,190,5,Cheese:30',
  'Sandwiches,Chicken Club Sandwich,,230,5,Egg:20',
  'Sandwiches,Corn and Cheese Toast,,150,5,',
  'Bakes,Butter Croissant,,110,5,',
  'Bakes,Blueberry Muffin,,120,5,',
  'Bakes,Garlic Bread,,140,5,Cheese:30',
  'Desserts,Chocolate Brownie,,140,5,Ice cream:50',
  'Desserts,New York Cheesecake,,220,5,',
  'Desserts,Tiramisu,,240,5,',
  'Packaged,Mineral Water 500 ml,,30,18,',
  'Packaged,Soft Drink Can,,60,18,',
]);

const DHABA = csv([
  'Tandoor,Paneer Tikka,Half,180,5,',
  'Tandoor,Paneer Tikka,Full,320,5,',
  'Tandoor,Tandoori Chicken,Half,240,5,',
  'Tandoor,Tandoori Chicken,Full,440,5,',
  'Tandoor,Chicken Tikka,,320,5,',
  'Tandoor,Seekh Kebab,,300,5,',
  'Tandoor,Tandoori Aloo,,200,5,',
  'Tandoor,Malai Soya Chaap,,240,5,',
  'Curries,Dal Makhani,Half,150,5,Extra butter:20',
  'Curries,Dal Makhani,Full,260,5,Extra butter:20',
  'Curries,Dal Tadka,Half,120,5,',
  'Curries,Dal Tadka,Full,210,5,',
  'Curries,Shahi Paneer,Half,180,5,',
  'Curries,Shahi Paneer,Full,320,5,',
  'Curries,Kadai Paneer,Half,180,5,',
  'Curries,Kadai Paneer,Full,320,5,',
  'Curries,Butter Chicken,Half,240,5,',
  'Curries,Butter Chicken,Full,420,5,',
  'Curries,Chicken Curry,Half,210,5,',
  'Curries,Chicken Curry,Full,380,5,',
  'Curries,Mutton Rogan Josh,Half,300,5,',
  'Curries,Mutton Rogan Josh,Full,540,5,',
  'Curries,Mix Veg,,180,5,',
  'Curries,Chana Masala,,170,5,',
  'Curries,Sarson Ka Saag,,200,5,',
  'Breads,Tandoori Roti,,20,5,Butter:10',
  'Breads,Butter Naan,,50,5,',
  'Breads,Garlic Naan,,70,5,',
  'Breads,Lachha Paratha,,60,5,',
  'Breads,Aloo Paratha,,80,5,Curd:30; White butter:20',
  'Breads,Missi Roti,,40,5,',
  'Breads,Makki Ki Roti,,40,5,',
  'Rice,Jeera Rice,,140,5,',
  'Rice,Veg Biryani,,220,5,Raita:40',
  'Rice,Chicken Biryani,,280,5,Raita:40',
  'Rice,Steamed Rice,,110,5,',
  'Drinks,Sweet Lassi,,80,5,',
  'Drinks,Salted Lassi,,70,5,',
  'Drinks,Masala Chaas,,50,5,',
  'Drinks,Mineral Water 1 L,,30,18,',
  'Drinks,Soft Drink 300 ml,,40,18,',
  'Desserts,Gulab Jamun,,70,5,',
  'Desserts,Kheer,,90,5,',
]);

const FINE = csv([
  'Soups,Tomato Basil Soup,,260,5,',
  'Soups,Cream of Mushroom,,280,5,',
  'Soups,Lemon Coriander Chicken Soup,,320,5,',
  'Small Plates,Truffle Fries,,340,5,',
  'Small Plates,Dahi Ke Kebab,,380,5,',
  'Small Plates,Tandoori Broccoli,,420,5,',
  'Small Plates,Galouti Kebab,,560,5,',
  'Small Plates,Prawn Koliwada,,620,5,',
  'Small Plates,Chicken Malai Tikka,,520,5,',
  'Small Plates,Bruschetta Trio,,390,5,',
  'Small Plates,Burrata Salad,,640,5,',
  'Small Plates,Caesar Salad,Veg,420,5,Grilled chicken:120',
  'Small Plates,Caesar Salad,Chicken,520,5,',
  'Mains,Paneer Lababdar,,520,5,',
  'Mains,Dal Bukhara,,460,5,',
  'Mains,Subz Kofta,,480,5,',
  'Mains,Butter Chicken,,620,5,',
  'Mains,Laal Maas,,720,5,',
  'Mains,Malabar Fish Curry,,740,5,',
  'Mains,Lamb Shank Nihari,,880,5,',
  'Mains,Mushroom Risotto,,560,5,Parmesan:80',
  'Mains,Pasta Arrabbiata,Penne,480,5,Grilled chicken:120',
  'Mains,Pasta Arrabbiata,Spaghetti,480,5,Grilled chicken:120',
  'Mains,Grilled Chicken Steak,,720,5,',
  'Mains,Herb Crusted Fish,,780,5,',
  'Breads and Rice,Butter Naan,,90,5,',
  'Breads and Rice,Truffle Naan,,180,5,',
  'Breads and Rice,Laccha Paratha,,100,5,',
  'Breads and Rice,Saffron Pulao,,260,5,',
  'Breads and Rice,Steamed Basmati,,200,5,',
  'Breads and Rice,Gosht Dum Biryani,,780,5,Raita:60',
  'Breads and Rice,Subz Dum Biryani,,560,5,Raita:60',
  'Desserts,Rasmalai Tres Leches,,380,5,',
  'Desserts,Chocolate Fondant,,420,5,Vanilla ice cream:90',
  'Desserts,Gulab Jamun Cheesecake,,390,5,',
  'Desserts,Kulfi Falooda,,320,5,',
  'Desserts,Seasonal Sorbet,,280,5,',
  'Mocktails,Virgin Mojito,,280,5,',
  'Mocktails,Kokum Cooler,,260,5,',
  'Mocktails,Watermelon Basil Smash,,290,5,',
  'Mocktails,Spiced Guava,,290,5,',
  'Mocktails,Fresh Lime Soda,Sweet,160,5,',
  'Mocktails,Fresh Lime Soda,Salted,160,5,',
  'Beverages,Filter Coffee,,180,5,',
  'Beverages,Cappuccino,,220,5,',
  'Beverages,Masala Chai,,150,5,',
  'Beverages,Kashmiri Kahwa,,190,5,',
  'Beverages,Sparkling Water 750 ml,,240,18,',
  'Beverages,Still Water 750 ml,,180,18,',
  'Beverages,Aerated Drink,,140,18,',
]);

const QSR = csv([
  'Burgers,Aloo Tikki Burger,,90,5,Cheese slice:25',
  'Burgers,Paneer Burger,,140,5,Cheese slice:25',
  'Burgers,Crispy Chicken Burger,,160,5,Cheese slice:25',
  'Burgers,Double Chicken Burger,,220,5,',
  'Wraps,Veg Wrap,,130,5,',
  'Wraps,Paneer Tikka Wrap,,160,5,',
  'Wraps,Chicken Tikka Wrap,,180,5,',
  'Sides,French Fries,Regular,90,5,Peri peri:20',
  'Sides,French Fries,Large,130,5,Peri peri:20',
  'Sides,Chicken Nuggets 6 pc,,150,5,',
  'Sides,Veg Nuggets 6 pc,,120,5,',
  'Sides,Cheese Dip,,30,5,',
  'Combos,Veg Burger Meal,,199,5,',
  'Combos,Chicken Burger Meal,,249,5,',
  'Combos,Wrap Meal,,229,5,',
  'Drinks,Cold Coffee,,110,5,',
  'Drinks,Iced Tea,,90,5,',
  'Drinks,Soft Drink,Regular,60,18,',
  'Drinks,Soft Drink,Large,90,18,',
  'Drinks,Mineral Water,,20,18,',
  'Desserts,Choco Lava Cake,,99,5,',
  'Desserts,Soft Serve Cone,,40,5,',
]);

const BAR = csv([
  'Bar Bites,Masala Peanuts,,180,5,',
  'Bar Bites,Chilli Paneer,,320,5,',
  'Bar Bites,Crispy Corn,,280,5,',
  'Bar Bites,Chicken Lollipop,,380,5,',
  'Bar Bites,Amritsari Fish,,420,5,',
  'Bar Bites,Mutton Seekh Kebab,,460,5,',
  'Bar Bites,Nachos,,300,5,Cheese sauce:60; Jalapenos:40',
  'Bar Bites,Peri Peri Fries,,220,5,',
  'Bar Bites,Mushroom Duplex,,340,5,',
  'Bar Bites,Chicken Wings,,400,5,',
  'Mains,Butter Chicken with Naan,,480,5,',
  'Mains,Paneer Makhani with Naan,,420,5,',
  'Mains,Chicken Biryani,,440,5,',
  'Mains,Veg Hakka Noodles,,300,5,',
  'Mains,Chicken Fried Rice,,340,5,',
  'Mains,Fish and Chips,,520,5,',
  'Mains,Margherita Pizza,,380,5,Extra cheese:80',
  'Mains,Chicken Tikka Pizza,,460,5,Extra cheese:80',
  'Mocktails,Virgin Mojito,,240,5,',
  'Mocktails,Virgin Pina Colada,,260,5,',
  'Mocktails,Blue Lagoon,,250,5,',
  'Soft Drinks,Soft Drink,,120,18,',
  'Soft Drinks,Red Bull,,260,18,',
  'Soft Drinks,Tonic Water,,140,18,',
  'Soft Drinks,Mineral Water,,80,18,',
  'Beer,Draught Beer,Pint,320,0,',
  'Beer,Draught Beer,Pitcher,1100,0,',
  'Beer,Bottled Lager 650 ml,,420,0,',
  'Beer,Craft Wheat Beer,,380,0,',
  'Spirits,House Whisky 30 ml,,240,0,',
  'Spirits,Premium Whisky 30 ml,,420,0,',
  'Spirits,House Vodka 30 ml,,220,0,',
  'Spirits,House Rum 30 ml,,200,0,',
  'Spirits,Gin 30 ml,,300,0,',
  'Spirits,Tequila Shot,,360,0,',
  'Cocktails,Classic Mojito,,420,0,',
  'Cocktails,Long Island Iced Tea,,620,0,',
  'Cocktails,Cosmopolitan,,460,0,',
  'Cocktails,Whisky Sour,,480,0,',
  'Wine,House Red Glass,,450,0,',
  'Wine,House White Glass,,450,0,',
]);

const BAR_OUTSIDE_GST = [
  'Draught Beer', 'Bottled Lager 650 ml', 'Craft Wheat Beer', 'House Whisky 30 ml', 'Premium Whisky 30 ml', 'House Vodka 30 ml',
  'House Rum 30 ml', 'Gin 30 ml', 'Tequila Shot', 'Classic Mojito', 'Long Island Iced Tea', 'Cosmopolitan', 'Whisky Sour',
  'House Red Glass', 'House White Glass',
];

export const BUILTIN_TEMPLATES: BuiltinTemplate[] = [
  {
    key: 'cafe', name: 'Cafe', position: 1,
    description: 'Coffee, tea, shakes, sandwiches and desserts. 10 tables, kitchen and bar, 80 mm printer.',
    data: { menuCsv: CAFE, tables: 'T1-T10', seats: 4, stations: ['Kitchen', 'Bar'], printerWidth: 80, staffRoles: { manager: 0, cashier: 1, waiter: 2 }, outsideGst: [] },
  },
  {
    key: 'dhaba', name: 'Dhaba', position: 2,
    description: 'Tandoor, curries with half and full, breads with add-ons and lassi. 20 tables, kitchen and tandoor.',
    data: { menuCsv: DHABA, tables: 'T1-T20', seats: 4, stations: ['Kitchen', 'Tandoor'], printerWidth: 80, staffRoles: { manager: 1, cashier: 1, waiter: 3 }, outsideGst: [] },
  },
  {
    key: 'fine_dining', name: 'Fine dining', position: 3,
    description: 'Fifty dishes with variants and add-ons, mocktails. 15 tables and 4 private tables, kitchen and bar.',
    data: { menuCsv: FINE, tables: 'T1-T15, P1-P4', seats: 4, stations: ['Kitchen', 'Bar'], printerWidth: 80, staffRoles: { manager: 1, cashier: 1, waiter: 4 }, outsideGst: [] },
  },
  {
    key: 'qsr', name: 'QSR / counter', position: 4,
    description: 'Burgers, wraps, sides and combos sold at the counter. 4 counter tokens, kitchen, 58 mm printer.',
    data: { menuCsv: QSR, tables: 'C1-C4', seats: 1, stations: ['Kitchen'], printerWidth: 58, staffRoles: { manager: 0, cashier: 2, waiter: 0 }, outsideGst: [] },
  },
  {
    key: 'bar', name: 'Bar', position: 5,
    description: 'Bar bites, mains, mocktails and drinks. Alcohol is outside GST and is flagged for review. 12 tables and 6 bar seats.',
    data: { menuCsv: BAR, tables: 'T1-T12, B1-B6', seats: 4, stations: ['Kitchen', 'Bar'], printerWidth: 80, staffRoles: { manager: 1, cashier: 1, waiter: 3 }, outsideGst: BAR_OUTSIDE_GST },
  },
];

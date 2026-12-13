/**
 * Feature registry data, kept in step with docs/features/feature-registry.json (the seed).
 * src/shared/features.test.ts fails when the two disagree: change both together.
 */
import type { FeatureDef } from './features.ts';

export const LEVEL_NAMES: Record<1 | 2 | 3 | 4 | 5, string> = {1: "Basic", 2: "Counter", 3: "Dine-in", 4: "Smart", 5: "Automated"};

export const PACK_NAMES = {"cafe": "Cafe Experience (from level 2 up)", "outlet": "Multiple outlets", "bar": "Alcohol billing"} as const;

/** Never switched off: billing, numbering, sign-in, activity log, security, backups, export, FSSAI printing. */
export const ALWAYS_ON = ["billing", "invoice_numbering", "staff_sign_in_and_pins", "activity_log", "security", "backups", "data_export", "fssai_printing"] as const;

export const RESTAURANT_LEVEL_KEYS: readonly string[] = ["multiple_outlets", "business_customer_gstin", "email_summary", "gstr_1_and_tally_export", "whatsapp_messages", "e_invoicing", "swiggy_zomato_ondc", "card_machine_link", "alcohol_billing", "themed_menu"];

export const BUSINESS_TYPE_ADDS: Record<string, { packs: string[]; features: string[] }> = {
  cafe: { packs: ["cafe"], features: [] },
  dhaba: { packs: [], features: ["parcel_and_packing_charge", "credit_accounts"] },
  fine_dining: { packs: [], features: ["floor_sections", "guest_count", "waitlist", "service_charge_voluntary"] },
  qsr: { packs: [], features: ["combos_and_thalis", "customer_token_screen"] },
  bar: { packs: ["bar"], features: ["time_based_menus"] },
};

// key, name, module, minLevel, pack, optional, usageAddon, built, dependsOn, offline, neverBlockClose, whenOff
type Row = [string, string, string, number | null, string | null, boolean, boolean, boolean, string[], FeatureDef['offline'], boolean, string];
const ROWS: Row[] = [
  ["menu_and_order_taking", "Menu and order taking", "orders_billing", 1, null, false, false, true, [], "works_offline", true, "New orders cannot be taken; open orders can still be billed and closed."],
  ["mark_cash_or_upi_paid_by_hand", "Mark cash or UPI paid by hand", "orders_billing", 1, null, false, false, true, [], "works_offline", true, "Cash and UPI payments cannot be recorded by hand; open bills can still be settled another way."],
  ["card_payment_record", "Card payment record", "orders_billing", 1, null, false, false, true, [], "works_offline", true, "Card is not offered as a payment method; past card payments stay in reports."],
  ["split_payment", "Split payment", "orders_billing", 1, null, false, false, true, [], "works_offline", true, "A bill is paid with one payment method only."],
  ["void_and_refund", "Void and refund", "orders_billing", 1, null, false, false, true, [], "works_offline", true, "Refunds are not offered; open bills can still be voided."],
  ["order_notes", "Order notes", "orders_billing", 1, null, false, false, true, [], "works_offline", false, "Kitchen notes are hidden on the order screen."],
  ["cancel_kitchen_ticket", "Cancel kitchen ticket", "orders_billing", 1, null, false, false, true, [], "works_offline", true, "Items already sent to the kitchen cannot be cancelled with a ticket."],
  ["out_of_stock_flag", "Out-of-stock flag", "orders_billing", 1, null, false, false, true, [], "works_offline", false, "Items cannot be marked out of stock and stock alerts are hidden."],
  ["variants_and_add_ons", "Variants and add-ons", "orders_billing", 2, null, false, false, true, [], "works_offline", false, "Items are sold at one price without variants or add-ons."],
  ["discounts_with_pin", "Discounts with PIN", "orders_billing", 2, null, false, false, true, [], "works_offline", false, "Bills cannot be discounted."],
  ["token_numbers", "Token numbers", "orders_billing", 2, null, false, false, false, ["menu_and_order_taking"], "works_offline", true, "Hidden from the POS; past records stay readable."],
  ["pay_first_then_kitchen", "Pay first, then kitchen", "orders_billing", 2, null, false, false, false, ["token_numbers"], "works_offline", true, "Hidden from the POS; past records stay readable."],
  ["parcel_and_packing_charge", "Parcel and packing charge", "orders_billing", 2, null, false, false, false, [], "works_offline", true, "Hidden from the POS; past records stay readable."],
  ["hold_order", "Hold order", "orders_billing", 2, null, false, false, false, [], "works_offline", true, "Hidden from the POS; past records stay readable."],
  ["complimentary_and_staff_meals", "Complimentary and staff meals", "orders_billing", 3, null, false, false, false, [], "works_offline", true, "Hidden from the POS; past records stay readable."],
  ["split_bill_by_item", "Split bill by item", "orders_billing", 3, null, false, false, false, ["split_payment"], "works_offline", true, "Hidden from the POS; past records stay readable."],
  ["combos_and_thalis", "Combos and thalis", "orders_billing", null, null, true, false, false, [], "works_offline", false, "Hidden from the POS; past records stay readable."],
  ["time_based_menus", "Time-based menus", "orders_billing", null, null, true, false, false, [], "hub_snapshot", false, "Hidden from the POS; past records stay readable."],
  ["coupons_and_happy_hour", "Coupons and happy hour", "orders_billing", null, null, true, false, false, [], "hub_snapshot", false, "Hidden from the POS; past records stay readable."],
  ["tips", "Tips", "orders_billing", null, null, true, false, false, [], "works_offline", true, "Hidden from the POS; past records stay readable."],
  ["service_charge_voluntary", "Service charge, voluntary", "orders_billing", null, null, true, false, false, [], "works_offline", true, "Hidden from the POS; past records stay readable."],
  ["tax_inclusive_prices", "Tax-inclusive prices", "orders_billing", null, null, true, false, false, [], "works_offline", false, "Hidden from the POS; past records stay readable."],
  ["business_customer_gstin", "Business customer GSTIN", "orders_billing", null, null, true, false, false, [], "works_offline", false, "Hidden from the POS; past records stay readable."],
  ["credit_accounts", "Credit accounts", "orders_billing", null, null, true, false, false, ["customer_profiles"], "hub_snapshot", true, "Hidden from the POS; past records stay readable."],
  ["delivery_and_phone_orders", "Delivery and phone orders", "orders_billing", null, null, true, false, false, [], "works_offline", true, "Hidden from the POS; past records stay readable."],
  ["tables_move_and_merge", "Tables, move and merge", "tables_staff", 3, null, false, false, true, [], "works_offline", true, "Orders cannot be moved or merged between tables."],
  ["waiter_phones", "Waiter phones", "tables_staff", 3, null, false, false, true, ["tables_move_and_merge"], "works_offline", false, "Waiter phones cannot be paired."],
  ["staff_roles", "Staff roles", "tables_staff", 3, null, false, false, true, [], "works_offline", false, "Only owner, manager and cashier accounts can be added; waiter and kitchen accounts are hidden."],
  ["floor_sections", "Floor sections", "tables_staff", null, null, true, false, false, ["tables_move_and_merge"], "works_offline", false, "Hidden from the POS; past records stay readable."],
  ["guest_count", "Guest count", "tables_staff", null, null, true, false, false, ["tables_move_and_merge"], "works_offline", false, "Hidden from the POS; past records stay readable."],
  ["waitlist", "Waitlist", "tables_staff", null, null, true, false, false, ["tables_move_and_merge"], "works_offline", false, "Hidden from the POS; past records stay readable."],
  ["attendance_and_salary_record", "Attendance and salary record", "tables_staff", 4, null, false, false, false, [], "works_offline", false, "Hidden from the POS; past records stay readable."],
  ["staff_performance", "Staff performance", "tables_staff", 4, null, false, false, false, ["attendance_and_salary_record"], "works_offline", false, "Hidden from the POS; past records stay readable."],
  ["printed_bill", "Printed bill", "kitchen_print_cash", 1, null, false, false, true, [], "works_offline", true, "Bills are shown on screen and not printed."],
  ["printed_kitchen_ticket", "Printed kitchen ticket", "kitchen_print_cash", 2, null, false, false, true, [], "works_offline", true, "Kitchen tickets are not printed."],
  ["network_printer", "Network printer", "kitchen_print_cash", 2, null, false, false, true, [], "works_offline", true, "The printer cannot be set to a network printer."],
  ["usb_or_bluetooth_printer", "USB or Bluetooth printer", "kitchen_print_cash", null, null, true, false, false, [], "works_offline", true, "Hidden from the POS; past records stay readable."],
  ["58_mm_paper", "58 mm paper", "kitchen_print_cash", null, null, true, false, false, [], "works_offline", false, "Hidden from the POS; past records stay readable."],
  ["cash_drawer_kick", "Cash drawer kick", "kitchen_print_cash", null, null, true, false, false, ["printed_bill"], "works_offline", false, "Hidden from the POS; past records stay readable."],
  ["cash_shifts", "Cash shifts", "kitchen_print_cash", 2, null, false, false, true, [], "works_offline", true, "New cash shifts cannot be opened; an open shift can still be closed."],
  ["petty_cash", "Petty cash", "kitchen_print_cash", 2, null, false, false, false, ["cash_shifts"], "works_offline", false, "Hidden from the POS; past records stay readable."],
  ["blind_shift_close", "Blind shift close", "kitchen_print_cash", null, null, true, false, false, ["cash_shifts"], "works_offline", false, "Hidden from the POS; past records stay readable."],
  ["bill_specific_upi_qr", "Bill-specific UPI QR", "kitchen_print_cash", 2, null, false, false, false, [], "works_offline", true, "Hidden from the POS; past records stay readable."],
  ["kitchen_screen_and_stations", "Kitchen screen and stations", "kitchen_print_cash", 4, null, false, false, true, [], "works_offline", true, "The kitchen screen is hidden; tickets already on it can still be finished."],
  ["multiple_printer_routing", "Multiple printer routing", "kitchen_print_cash", 4, null, false, false, false, ["kitchen_screen_and_stations"], "works_offline", false, "Hidden from the POS; past records stay readable."],
  ["customer_token_screen", "Customer token screen", "kitchen_print_cash", null, null, true, false, false, ["token_numbers"], "works_offline", false, "Hidden from the POS; past records stay readable."],
  ["regional_language_tickets", "Regional-language tickets", "kitchen_print_cash", null, null, true, false, false, [], "works_offline", false, "Hidden from the POS; past records stay readable."],
  ["qr_menu_and_ordering", "QR menu and ordering", "guest_loyalty", 4, "cafe", false, false, true, ["tables_move_and_merge"], "needs_internet", true, "Guests cannot open the QR menu or order; pending QR orders can still be accepted or rejected."],
  ["themed_menu", "Themed menu", "guest_loyalty", null, "cafe", false, false, false, ["qr_menu_and_ordering"], "needs_internet", false, "Hidden from the POS; past records stay readable."],
  ["live_order_tracker", "Live order tracker", "guest_loyalty", null, "cafe", false, false, false, ["qr_menu_and_ordering"], "needs_internet", false, "Hidden from the POS; past records stay readable."],
  ["call_waiter_water_bill", "Call waiter, water, bill", "guest_loyalty", 4, "cafe", false, false, false, ["qr_menu_and_ordering"], "needs_internet", false, "Hidden from the POS; past records stay readable."],
  ["diet_filters_and_badges", "Diet filters and badges", "guest_loyalty", null, "cafe", false, false, false, ["qr_menu_and_ordering"], "needs_internet", false, "Hidden from the POS; past records stay readable."],
  ["ratings_and_feedback", "Ratings and feedback", "guest_loyalty", null, "cafe", false, false, false, ["qr_menu_and_ordering"], "needs_internet", false, "Hidden from the POS; past records stay readable."],
  ["digital_stamp_card", "Digital stamp card", "guest_loyalty", null, "cafe", false, false, false, ["customer_profiles"], "needs_internet", false, "Hidden from the POS; past records stay readable."],
  ["the_usual_shared_cart_suggestions", "The usual, shared cart, suggestions", "guest_loyalty", null, null, true, false, false, ["qr_menu_and_ordering"], "needs_internet", false, "Hidden from the POS; past records stay readable."],
  ["scratch_rewards_and_birthday_treats", "Scratch rewards and birthday treats", "guest_loyalty", null, null, true, false, false, ["customer_profiles"], "needs_internet", false, "Hidden from the POS; past records stay readable."],
  ["customer_profiles", "Customer profiles", "guest_loyalty", 5, "cafe", false, false, false, [], "hub_snapshot", false, "Hidden from the POS; past records stay readable."],
  ["points_tiers_prepaid_credit", "Points, tiers, prepaid credit", "guest_loyalty", 5, null, false, false, false, ["customer_profiles"], "hub_snapshot", true, "Hidden from the POS; past records stay readable."],
  ["daily_sales_summary", "Daily sales summary", "owner_stock_integrations", 1, null, false, false, true, [], "works_offline", false, "The daily sales summary is hidden."],
  ["full_reports", "Full reports", "owner_stock_integrations", 2, null, false, false, true, [], "works_offline", false, "Reports over several days and outlets are hidden."],
  ["expenses_and_vendor_dues", "Expenses and vendor dues", "owner_stock_integrations", 4, null, false, false, false, [], "works_offline", false, "Hidden from the POS; past records stay readable."],
  ["profit_and_loss", "Profit and loss", "owner_stock_integrations", 4, null, false, false, false, ["expenses_and_vendor_dues"], "needs_internet", false, "Hidden from the POS; past records stay readable."],
  ["gstr_1_and_tally_export", "GSTR-1 and Tally export", "owner_stock_integrations", null, null, true, false, false, [], "needs_internet", false, "Hidden from the POS; past records stay readable."],
  ["stock_quantities_and_wastage", "Stock quantities and wastage", "owner_stock_integrations", 4, null, false, false, false, [], "works_offline", false, "Hidden from the POS; past records stay readable."],
  ["recipes_and_auto_deduct", "Recipes and auto-deduct", "owner_stock_integrations", 5, null, false, false, false, ["stock_quantities_and_wastage"], "works_offline", false, "Hidden from the POS; past records stay readable."],
  ["offline_windows_app", "Offline Windows app", "owner_stock_integrations", null, null, true, false, true, [], "works_offline", true, "A new billing PC cannot be connected; a connected PC keeps syncing."],
  ["photo_menu_import", "Photo menu import", "owner_stock_integrations", null, null, true, true, true, [], "needs_internet", false, "Menus cannot be read from a photo or PDF; file and paste import still work."],
  ["email_summary", "Email summary", "owner_stock_integrations", null, null, true, false, true, [], "needs_internet", false, "The day summary is not emailed at shift close."],
  ["whatsapp_messages", "WhatsApp messages", "owner_stock_integrations", null, null, true, true, false, [], "needs_internet", false, "Hidden from the POS; past records stay readable."],
  ["payment_auto_confirm", "Payment auto-confirm", "owner_stock_integrations", 5, null, false, false, false, ["bill_specific_upi_qr"], "needs_internet", true, "Hidden from the POS; past records stay readable."],
  ["swiggy_zomato_ondc", "Swiggy, Zomato, ONDC", "owner_stock_integrations", 5, null, false, false, false, ["menu_and_order_taking"], "needs_internet", true, "Hidden from the POS; past records stay readable."],
  ["card_machine_link", "Card machine link", "owner_stock_integrations", null, null, true, false, false, [], "needs_internet", false, "Hidden from the POS; past records stay readable."],
  ["e_invoicing", "E-invoicing", "owner_stock_integrations", null, null, true, false, false, ["business_customer_gstin"], "needs_internet", false, "Hidden from the POS; past records stay readable."],
  ["multiple_outlets", "Multiple outlets", "owner_stock_integrations", null, "outlet", false, false, true, [], "hub_snapshot", false, "Outlet switching, menu sharing and outlet comparison are hidden."],
  ["alcohol_billing", "Alcohol billing", "owner_stock_integrations", null, "bar", false, false, false, [], "works_offline", true, "Hidden from the POS; past records stay readable."],
];

export const FEATURE_DEFS: readonly FeatureDef[] = ROWS.map(([key, name, module, minLevel, pack, optional, usageAddon, built, dependsOn, offline, neverBlockClose, whenOff]) => ({
  key, name, module, minLevel, pack: pack as FeatureDef['pack'], optional, usageAddon, built, dependsOn, offline, neverBlockClose, whenOff,
  level: RESTAURANT_LEVEL_KEYS.includes(key) ? 'restaurant' : 'outlet',
}));

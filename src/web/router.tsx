import { lazy, Suspense, useEffect, useState, type ComponentType, type ReactNode } from 'react';
import { Link, NavLink, Outlet, Route, Routes, useLocation, useNavigate } from 'react-router';
import { Icon, Loading as LoadingState } from './components/ui.tsx';
import { PinDialog } from './pos/PinDialog.tsx';
import { PosSessionProvider, usePos } from './pos/session.tsx';
import { OFFLINE_MESSAGE, useOnline } from './pos/online.ts';
import { OutletSwitchDialog, useSwitchableOutlets } from './pos/OutletSwitch.tsx';

// Pages load on demand, so the QR ordering page stays small on customers' phones.
const page = <K extends string>(load: () => Promise<Record<K, ComponentType>>, name: K) =>
  lazy(async () => ({ default: (await load())[name] }));
const AdminLogin = page(() => import('./auth/AdminLogin.tsx'), 'AdminLogin');
const AdminSetup = page(() => import('./auth/AdminSetup.tsx'), 'AdminSetup');
const Invite = page(() => import('./auth/Invite.tsx'), 'Invite');
const OwnerLogin = page(() => import('./auth/OwnerLogin.tsx'), 'OwnerLogin');
const StaffPage = page(() => import('./pos/StaffPage.tsx'), 'StaffPage');
const MenuPage = page(() => import('./pos/MenuPage.tsx'), 'MenuPage');
const TablesPage = page(() => import('./pos/TablesPage.tsx'), 'TablesPage');
const OrdersPage = page(() => import('./pos/OrdersPage.tsx'), 'OrdersPage');
const OrderPage = page(() => import('./pos/OrderPage.tsx'), 'OrderPage');
const BillPage = page(() => import('./pos/BillPage.tsx'), 'BillPage');
const QrOrdersPage = page(() => import('./pos/QrOrdersPage.tsx'), 'QrOrdersPage');
const PrintsPage = page(() => import('./pos/PrintsPage.tsx'), 'PrintsPage');
const PrinterSettingsPage = page(() => import('./pos/PrinterSettingsPage.tsx'), 'PrinterSettingsPage');
const SetupWizardPage = page(() => import('./pos/SetupWizard.tsx'), 'SetupWizardPage');
const ReadinessPage = page(() => import('./pos/SetupWizard.tsx'), 'ReadinessPage');
const QrOkPage = page(() => import('./pos/SetupWizard.tsx'), 'QrOkPage');
const SetupBanner = page(() => import('./pos/SetupWizard.tsx'), 'SetupBanner');
const ShiftPage = page(() => import('./pos/ShiftPage.tsx'), 'ShiftPage');
const ReportsPage = page(() => import('./pos/ReportsPage.tsx'), 'ReportsPage');
const KdsPage = page(() => import('./pos/KdsPage.tsx'), 'KdsPage');
const KdsStationsPage = page(() => import('./pos/KdsPage.tsx'), 'KdsStationsPage');
const ActivityPage = page(() => import('./pos/ActivityPage.tsx'), 'ActivityPage');
const OwnerDashboard = page(() => import('./pos/OwnerPages.tsx'), 'OwnerDashboard');
const OwnerReports = page(() => import('./pos/OwnerPages.tsx'), 'OwnerReports');
const OwnerCompare = page(() => import('./pos/OwnerPages.tsx'), 'OwnerCompare');
const OwnerMenus = page(() => import('./pos/OwnerPages.tsx'), 'OwnerMenus');
const OwnerData = page(() => import('./pos/OwnerPages.tsx'), 'OwnerData');
const PairPage = page(() => import('./hub/PairPage.tsx'), 'PairPage');
const BackupsPage = page(() => import('./hub/BackupsPage.tsx'), 'BackupsPage');
const UpdatesPage = page(() => import('./hub/UpdatesPage.tsx'), 'UpdatesPage');
const WhatsNewPage = page(() => import('./hub/UpdatesPage.tsx'), 'WhatsNewPage');
const AdminUpdatesPage = page(() => import('./admin/Updates.tsx'), 'AdminUpdatesPage');
const CustomerOrder = page(() => import('./qr/CustomerOrder.tsx'), 'CustomerOrder');
const RestaurantsPage = page(() => import('./admin/Restaurants.tsx'), 'RestaurantsPage');
const RestaurantPage = page(() => import('./admin/Restaurants.tsx'), 'RestaurantPage');
const OwnerViewPage = page(() => import('./admin/AdminPages.tsx'), 'OwnerViewPage');
const AdminsPage = page(() => import('./admin/AdminPages.tsx'), 'AdminsPage');
const AuditPage = page(() => import('./admin/AdminPages.tsx'), 'AuditPage');
const AdminBackupsPage = page(() => import('./admin/DataPages.tsx'), 'BackupsPage');
const AdminHealthPage = page(() => import('./admin/DataPages.tsx'), 'HealthPage');
const TemplatesRoute = page(() => import('./admin/Restaurants.tsx'), 'TemplatesRoute');
const PlansRoute = page(() => import('./admin/Restaurants.tsx'), 'PlansRoute');
const OnboardingBoardRoute = page(() => import('./admin/Restaurants.tsx'), 'OnboardingBoardRoute');
const AdminGateLazy = lazy(async () => {
  const m = await import('./admin/Restaurants.tsx');
  return { default: m.AdminGate as ComponentType<{ children: ReactNode }> };
});
const AdminGate = ({ children }: { children: ReactNode }) => <AdminGateLazy>{children}</AdminGateLazy>;
const Loading = () => <LoadingState label="Loading…" />;

const OwnerFeatures = page(() => import('./pos/FeaturesPage.tsx'), 'OwnerFeaturesPage');
const KillSwitchPage = page(() => import('./admin/Features.tsx'), 'KillSwitchRoute');
const FeatureRequestsPage = page(() => import('./admin/Features.tsx'), 'FeatureRequestsRoute');

/** A page whose feature is off shows why instead of the page (the API refuses it too). */
function FeatureGate({ feature, children }: { feature: string; children: ReactNode }) {
  const { feature: f } = usePos();
  const s = f(feature);
  if (s.on) return <>{children}</>;
  return (
    <section className="card stack" style={{ padding: 'var(--s5)' }} aria-label="Not switched on">
      <h1 className="page-title">Not switched on</h1>
      <p className="muted" style={{ margin: 0 }}>{s.message}</p>
    </section>
  );
}

const POS_NAV: { to: string; label: string; icon: string; perm?: string; hubOnly?: boolean; ownerChain?: boolean; feature?: string; ownerOnly?: boolean }[] = [
  { to: '/owner', label: 'Outlets', icon: 'storefront', ownerChain: true },
  { to: '/tables', label: 'Tables', icon: 'table_restaurant', feature: 'tables_move_and_merge' },
  { to: '/orders', label: 'Orders', icon: 'receipt_long', perm: 'orders.take' },
  { to: '/menu', label: 'Menu', icon: 'restaurant_menu' },
  { to: '/qr-orders', label: 'QR orders', icon: 'qr_code_2', perm: 'orders.take', feature: 'qr_menu_and_ordering' },
  { to: '/kds', label: 'Kitchen', icon: 'soup_kitchen', perm: 'kds.use', feature: 'kitchen_screen_and_stations' },
  { to: '/shift', label: 'Shift', icon: 'schedule', perm: 'shift.manage', feature: 'cash_shifts' },
  { to: '/reports', label: 'Reports', icon: 'bar_chart', perm: 'reports.view', feature: 'daily_sales_summary' },
  { to: '/activity', label: 'Activity', icon: 'history', perm: 'reports.view' },
  { to: '/prints', label: 'Prints', icon: 'print' },
  { to: '/staff', label: 'Staff', icon: 'group', perm: 'staff.manage' },
  { to: '/settings/printer', label: 'Printer', icon: 'settings', perm: 'printer.manage' },
  { to: '/settings/backups', label: 'Backups', icon: 'backup', perm: 'printer.manage', hubOnly: true },
  { to: '/settings/updates', label: 'Updates', icon: 'system_update', hubOnly: true },
  { to: '/features', label: 'Features', icon: 'toggle_on', ownerOnly: true },
];

const ROLE_NAME: Record<string, string> = { owner: 'Owner', manager: 'Manager', cashier: 'Cashier', waiter: 'Waiter', kitchen: 'Kitchen' };

function StatusBar() {
  const { me, askPin, refresh } = usePos();
  const role = me?.staff?.role;
  const outlets = useSwitchableOutlets(me?.app !== 'hub' && (role === 'owner' || role === 'manager') ? `${me?.outlet?.id}:${me?.staff?.id}` : '');
  const [switching, setSwitching] = useState(false);
  const browserOnline = useOnline();
  const hub = useHubStatus(me?.app === 'hub');
  const online = hub ? hub.online : browserOnline;
  const synced = hub ? hub.sync : 'All changes synced';
  const printer = usePrinterMode(Boolean(me?.staff));
  return (
    <div className="status" role="status" aria-live="polite">
      <span>
        <Icon name={online ? 'wifi' : 'wifi_off'} /> {online ? 'Online' : 'Offline'}
      </span>
      <span>
        <Icon name={synced === 'All changes synced' ? 'cloud_done' : online ? 'cloud_sync' : 'cloud_off'} /> {synced}
      </span>
      {hub?.pairingCode ? (
        <span>
          <Icon name="smartphone" /> Phones: {hub.address} · code {hub.pairingCode}
        </span>
      ) : null}
      <span>
        <Icon name="print" /> Printer: {printer}
      </span>
      {me?.staff ? (
        <span className="who">
          <Icon name="person" /> {me.staff.name} ({ROLE_NAME[me.staff.role]}) · {me.outlet?.code}
          <button type="button" className="linkish" onClick={askPin}>
            Switch user <span className="kbd">Ctrl+K</span>
          </button>
          {outlets.length > 1 ? (
            <button type="button" className="linkish" onClick={() => setSwitching(true)}>
              Switch outlet
            </button>
          ) : null}
        </span>
      ) : null}
      {switching ? <OutletSwitchDialog outlets={outlets} onClose={() => setSwitching(false)} onDone={() => { setSwitching(false); void refresh(); }} /> : null}
    </div>
  );
}

/** POS layout from build-kit/design: 88 px icon nav, content, 36 px status bar. */
function PosShell() {
  const browserOnline = useOnline();
  return (
    <PosSessionProvider>
      {(session) => {
        // The Windows app works without internet; only the browser POS needs to be online.
        const online = session.me?.app === 'hub' || browserOnline;
        return (
        <div className="shell">
          <KitchenRedirect />
          <PosNav />
          <main className="main" id="main">
            {!online ? (
              <div className="ban er offline" role="alert">
                <Icon name="wifi_off" /> {OFFLINE_MESSAGE}
              </div>
            ) : null}
            {session.me?.app === 'hub' ? <OnlineOnlyNote /> : null}
            <PlanBanner enabled={Boolean(session.me?.staff)} />
            <HubFeaturesBanner enabled={session.me?.app === 'hub' && Boolean(session.me?.staff)} />
            {session.me?.staff?.role === 'owner' && session.me?.app !== 'hub' ? (
              <Suspense fallback={null}>
                <SetupBanner />
              </Suspense>
            ) : null}
            {session.me?.app !== 'hub' && session.me?.outlet?.windowsApp ? (
              <div className="ban wn" role="note">
                <Icon name="desktop_windows" /> {VIEW_ONLY_MESSAGE}
              </div>
            ) : null}
            {/* A disabled fieldset disables every button and field inside: nothing can be saved offline. */}
            <fieldset className="bare" disabled={!online}>
              <Suspense fallback={<Loading />}>{session.me?.staff ? <Outlet /> : null}</Suspense>
            </fieldset>
          </main>
          <StatusBar />
          {session.pinOpen ? <PinDialog closable={!session.needPin} onClose={session.closePin} onDone={() => void session.refresh()} /> : null}
        </div>
        );
      }}
    </PosSessionProvider>
  );
}

/** Trial ending, grace or read only (docs/v2-spec.md section 4). Read again on every screen change. */
function PlanBanner({ enabled }: { enabled: boolean }) {
  const { pathname } = useLocation();
  const [b, setB] = useState<{ kind: 'warn' | 'error'; text: string } | null>(null);
  useEffect(() => {
    if (!enabled) return;
    let stop = false;
    fetch('/api/plan', { credentials: 'same-origin' })
      .then((r) => (r.ok ? r.json() : null))
      .then((x) => !stop && setB(x?.banner ?? null))
      .catch(() => {});
    return () => {
      stop = true;
    };
  }, [enabled, pathname]);
  if (!b) return null;
  return (
    <div className={`ban ${b.kind === 'error' ? 'er' : 'wn'}`} role={b.kind === 'error' ? 'alert' : 'note'} aria-label="Plan">
      <Icon name={b.kind === 'error' ? 'lock' : 'event'} /> {b.text}
    </div>
  );
}

/**
 * Windows app only: the signed feature snapshot ran out (Basic until it reconnects) or runs out within a few days.
 * Read again on every screen change and every minute.
 */
function HubFeaturesBanner({ enabled }: { enabled: boolean }) {
  const { pathname } = useLocation();
  const [b, setB] = useState<{ kind: 'warning' | 'error'; text: string } | null>(null);
  useEffect(() => {
    if (!enabled) return;
    let stop = false;
    const load = () =>
      fetch('/api/hub/status', { credentials: 'same-origin' })
        .then((r) => (r.ok ? r.json() : null))
        .then((x) => !stop && x && setB(x.features?.banner ?? null))
        .catch(() => {});
    void load();
    const t = window.setInterval(load, 60_000);
    return () => {
      stop = true;
      window.clearInterval(t);
    };
  }, [enabled, pathname]);
  if (!enabled || !b) return null;
  return (
    <div className={`ban ${b.kind === 'error' ? 'er' : 'wn'}`} role={b.kind === 'error' ? 'alert' : 'note'} aria-label="Features">
      <Icon name={b.kind === 'error' ? 'cloud_off' : 'event'} /> {b.text}
    </div>
  );
}

/** Kitchen display: full screen, no POS nav; the PIN dialog still switches the cook. */
function KdsShell() {
  return (
    <PosSessionProvider>
      {(session) => (
        <main className="kds-shell" id="main">
          <Suspense fallback={<Loading />}>{session.me?.staff ? <Outlet /> : null}</Suspense>
          {session.pinOpen ? <PinDialog closable={!session.needPin} onClose={session.closePin} onDone={() => void session.refresh()} /> : null}
        </main>
      )}
    </PosSessionProvider>
  );
}

/** Kitchen staff only use the kitchen display: any POS screen sends them there. */
function KitchenRedirect() {
  const { me } = usePos();
  const nav = useNavigate();
  useEffect(() => {
    if (me?.staff?.role === 'kitchen') nav('/kds', { replace: true });
  }, [me?.staff?.role, nav]);
  return null;
}

/** In the Windows app, menu, tables and staff are read-only: they are edited in the browser POS. */
function OnlineOnlyNote() {
  const { pathname } = useLocation();
  if (!['/menu', '/staff'].includes(pathname)) return null;
  return (
    <div className="ban wn" role="note">
      <Icon name="cloud" /> Menu changes are made in the browser POS while online.
    </div>
  );
}

interface PrinterSettingsBody {
  mode: 'virtual' | 'network';
  ip: string | null;
  port: number;
}
/** The outlet's printer mode for the status bar; read again on every screen change so a saved setting shows at once. */
function usePrinterMode(enabled: boolean) {
  const { pathname } = useLocation();
  const [s, setS] = useState<PrinterSettingsBody | null>(null);
  useEffect(() => {
    if (!enabled) return;
    let stop = false;
    fetch('/api/settings/printer', { credentials: 'same-origin' })
      .then((r) => (r.ok ? r.json() : null))
      .then((b) => !stop && b && setS(b))
      .catch(() => {});
    return () => {
      stop = true;
    };
  }, [enabled, pathname]);
  if (s?.mode === 'network' && s.ip) return `Network ${s.ip}:${s.port}`;
  return 'Virtual';
}

const VIEW_ONLY_MESSAGE = 'This outlet uses the TableOS Windows app. Orders and bills are view-only here.';

interface HubStatus {
  sync: string;
  online: boolean;
  address: string | null;
  pairingCode?: string;
}
/** On the Windows app: sync state every 5 seconds, plus the phone address and pairing code on the billing PC. */
function useHubStatus(enabled: boolean) {
  const [s, setS] = useState<HubStatus | null>(null);
  useEffect(() => {
    if (!enabled) return;
    let stop = false;
    const load = () =>
      fetch('/api/hub/status', { credentials: 'same-origin' })
        .then((r) => (r.ok ? r.json() : null))
        .then((b) => !stop && b && setS(b))
        .catch(() => {});
    void load();
    const t = window.setInterval(load, 5000);
    return () => {
      stop = true;
      window.clearInterval(t);
    };
  }, [enabled]);
  return enabled ? s : null;
}

/** Tell the server this till is open (keeps QR ordering available) and learn how many QR orders wait. */
function useHeartbeat(enabled: boolean) {
  const [waiting, setWaiting] = useState(0);
  useEffect(() => {
    if (!enabled) return;
    let stop = false;
    const beat = () =>
      fetch('/api/pos/heartbeat', { method: 'POST', credentials: 'same-origin' })
        .then((r) => (r.ok ? r.json() : null))
        .then((b) => !stop && b && setWaiting(b.qrWaiting ?? 0))
        .catch(() => {});
    void beat();
    const t = window.setInterval(beat, 30_000);
    window.addEventListener('tableos:qr-changed', beat);
    return () => {
      stop = true;
      window.clearInterval(t);
      window.removeEventListener('tableos:qr-changed', beat);
    };
  }, [enabled]);
  return waiting;
}

function PosNav() {
  const { me, can, feature } = usePos();
  const waiting = useHeartbeat(Boolean(me));
  return (
    <nav className="nav" aria-label="Main">
      {POS_NAV.filter(
        (n) =>
          (!me || !n.perm || can(n.perm)) &&
          (!n.hubOnly || me?.app === 'hub') &&
          (!n.feature || feature(n.feature).on) &&
          (!n.ownerOnly || me?.staff?.role === 'owner') &&
          // The owner's view across outlets: cloud only, for restaurants with more than one outlet.
          (!n.ownerChain || (me?.staff?.role === 'owner' && me.app !== 'hub' && (me.outletCount ?? 1) > 1)),
      ).map((n) => (
        <NavLink key={n.to} to={n.to}>
          <Icon name={n.icon} />
          {n.label}
          {waiting > 0 && (n.to === '/tables' || n.to === '/orders' || n.to === '/qr-orders') ? (
            <span className="badge" aria-label={`${waiting} QR ${waiting === 1 ? 'order' : 'orders'} waiting`}>
              {waiting}
            </span>
          ) : null}
        </NavLink>
      ))}
    </nav>
  );
}

function PlainShell({ title }: { title: string }) {
  return (
    <>
      <header className="topbar">
        <Link className="brand" to="/">
          <Icon name="table_restaurant" />
          TableOS
        </Link>
        <span className="muted">{title}</span>
      </header>
      <main className="page" id="main">
        <Suspense fallback={<Loading />}>
          <Outlet />
        </Suspense>
      </main>
    </>
  );
}

function Placeholder({ title, text }: { title: string; text: string }) {
  return (
    <section className="card stack" style={{ padding: 'var(--s5)' }}>
      <h1 className="page-title">{title}</h1>
      <p className="muted" style={{ margin: 0 }}>
        {text}
      </p>
    </section>
  );
}

function Home() {
  return (
    <section className="card stack" style={{ padding: 'var(--s5)', maxWidth: 640, margin: '0 auto' }}>
      <h1 className="page-title">TableOS</h1>
      <p className="muted" style={{ margin: 0 }}>
        Point of sale for dine-in restaurants: orders, kitchen tickets, GST bills and shifts.
      </p>
      <div className="actions">
        <Link className="btn primary" to="/login">
          Owner sign in
        </Link>
        <Link className="btn" to="/admin/login">
          Control center
        </Link>
      </div>
    </section>
  );
}

function NotFound() {
  return (
    <section className="card stack" style={{ padding: 'var(--s5)', maxWidth: 520, margin: '0 auto' }}>
      <h1 className="page-title">Page not found</h1>
      <p className="muted" style={{ margin: 0 }}>
        This address does not exist. Check the link, or go back to the start.
      </p>
      <div className="actions">
        <Link className="btn primary" to="/">
          Back to TableOS
        </Link>
      </div>
    </section>
  );
}

const POS_PAGES: [string, string, string][] = [
  ['/tables', 'Tables', 'Choose a table to take an order, send it to the kitchen or bill it.'],
  ['/orders', 'Orders', 'Orders without a table: start one, send it to the kitchen and bill it.'],
  ['/menu', 'Menu', 'Categories, items, variants, add-ons and stock.'],
  ['/qr-orders', 'QR orders', 'Orders placed from table QR codes, waiting for you to accept or reject.'],
  ['/shift', 'Shift', 'Open and close the cash shift.'],
  ['/reports', 'Reports', 'Daily sales, top items, payment mix and tax totals.'],
  ['/prints', 'Prints', 'Kitchen tickets and bills: preview, retry and reprint.'],
  ['/staff', 'Staff', 'Managers, cashiers and waiters with their PINs.'],
  ['/settings/printer', 'Printer', 'Virtual or network 80 mm ESC/POS printer.'],
];

const BUILT = ['/staff', '/menu', '/tables', '/orders', '/qr-orders', '/prints', '/settings/printer', '/shift', '/reports'];

export function AppRoutes() {
  return (
    <Routes>
      <Route
        path="/order/:tableCode"
        element={
          <Suspense fallback={<Loading />}>
            <CustomerOrder />
          </Suspense>
        }
      />
      <Route element={<PlainShell title="" />}>
        <Route path="/" element={<Home />} />
        <Route path="/login" element={<OwnerLogin />} />
        <Route path="/invite/:token" element={<Invite />} />
        <Route path="/pair" element={<PairPage />} />
        <Route path="/qr-ok" element={<QrOkPage />} />
        <Route path="/whats-new" element={<WhatsNewPage />} />
        <Route path="*" element={<NotFound />} />
      </Route>
      <Route element={<PlainShell title="Control center" />}>
        <Route path="/admin/login" element={<AdminLogin />} />
        <Route path="/admin/setup/:token" element={<AdminSetup />} />
        <Route path="/restaurants" element={<AdminGate><RestaurantsPage /></AdminGate>} />
        <Route path="/restaurants/:id" element={<AdminGate><RestaurantPage /></AdminGate>} />
        <Route path="/restaurants/:id/view" element={<AdminGate><OwnerViewPage /></AdminGate>} />
        <Route path="/admin/admins" element={<AdminGate><AdminsPage /></AdminGate>} />
        <Route path="/admin/audit" element={<AdminGate><AuditPage /></AdminGate>} />
        <Route path="/admin/backups" element={<AdminGate><AdminBackupsPage /></AdminGate>} />
        <Route path="/admin/health" element={<AdminGate><AdminHealthPage /></AdminGate>} />
        <Route path="/admin/templates" element={<AdminGate><TemplatesRoute /></AdminGate>} />
        <Route path="/admin/plans" element={<AdminGate><PlansRoute /></AdminGate>} />
        <Route path="/admin/onboarding" element={<AdminGate><OnboardingBoardRoute /></AdminGate>} />
        <Route path="/admin/features" element={<AdminGate><KillSwitchPage /></AdminGate>} />
        <Route path="/admin/updates" element={<AdminGate><AdminUpdatesPage /></AdminGate>} />
        <Route path="/admin/feature-requests" element={<AdminGate><FeatureRequestsPage /></AdminGate>} />
      </Route>
      <Route element={<KdsShell />}>
        <Route path="/kds" element={<FeatureGate feature="kitchen_screen_and_stations"><KdsPage /></FeatureGate>} />
        <Route path="/kds/stations" element={<FeatureGate feature="kitchen_screen_and_stations"><KdsStationsPage /></FeatureGate>} />
      </Route>
      <Route element={<PosShell />}>
        <Route path="/staff" element={<StaffPage />} />
        <Route path="/menu" element={<MenuPage />} />
        <Route path="/tables" element={<TablesPage />} />
        <Route path="/tables/:id" element={<OrderPage />} />
        <Route path="/orders" element={<OrdersPage />} />
        <Route path="/qr-orders" element={<FeatureGate feature="qr_menu_and_ordering"><QrOrdersPage /></FeatureGate>} />
        <Route path="/bills/:id" element={<BillPage />} />
        <Route path="/prints" element={<PrintsPage />} />
        <Route path="/shift" element={<FeatureGate feature="cash_shifts"><ShiftPage /></FeatureGate>} />
        <Route path="/reports" element={<FeatureGate feature="daily_sales_summary"><ReportsPage /></FeatureGate>} />
        <Route path="/activity" element={<ActivityPage />} />
        <Route path="/owner" element={<OwnerDashboard />} />
        <Route path="/owner/reports" element={<FeatureGate feature="full_reports"><OwnerReports /></FeatureGate>} />
        <Route path="/owner/compare" element={<FeatureGate feature="multiple_outlets"><OwnerCompare /></FeatureGate>} />
        <Route path="/owner/menu" element={<OwnerMenus />} />
        <Route path="/owner/data" element={<OwnerData />} />
        <Route path="/settings/backups" element={<BackupsPage />} />
        <Route path="/settings/updates" element={<UpdatesPage />} />
        <Route path="/settings/printer" element={<PrinterSettingsPage />} />
        <Route path="/features" element={<OwnerFeatures />} />
        <Route path="/setup" element={<SetupWizardPage />} />
        <Route path="/setup/ready" element={<ReadinessPage />} />
        {POS_PAGES.filter(([path]) => !BUILT.includes(path)).map(([path, title, text]) => (
          <Route key={path} path={path} element={<Placeholder title={title} text={text} />} />
        ))}
      </Route>
    </Routes>
  );
}

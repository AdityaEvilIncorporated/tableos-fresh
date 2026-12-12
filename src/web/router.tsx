import { lazy, Suspense, useEffect, useState, type ComponentType, type ReactNode } from 'react';
import { Link, NavLink, Outlet, Route, Routes } from 'react-router';
import { Icon } from './components/ui.tsx';
import { PinDialog } from './pos/PinDialog.tsx';
import { PosSessionProvider, usePos } from './pos/session.tsx';
import { OFFLINE_MESSAGE, useOnline } from './pos/online.ts';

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
const OrderPage = page(() => import('./pos/OrderPage.tsx'), 'OrderPage');
const BillPage = page(() => import('./pos/BillPage.tsx'), 'BillPage');
const QrOrdersPage = page(() => import('./pos/QrOrdersPage.tsx'), 'QrOrdersPage');
const PrintsPage = page(() => import('./pos/PrintsPage.tsx'), 'PrintsPage');
const PrinterSettingsPage = page(() => import('./pos/PrinterSettingsPage.tsx'), 'PrinterSettingsPage');
const ShiftPage = page(() => import('./pos/ShiftPage.tsx'), 'ShiftPage');
const ReportsPage = page(() => import('./pos/ReportsPage.tsx'), 'ReportsPage');
const CustomerOrder = page(() => import('./qr/CustomerOrder.tsx'), 'CustomerOrder');
const RestaurantsPage = page(() => import('./admin/Restaurants.tsx'), 'RestaurantsPage');
const RestaurantPage = page(() => import('./admin/Restaurants.tsx'), 'RestaurantPage');
const AdminGateLazy = lazy(async () => {
  const m = await import('./admin/Restaurants.tsx');
  return { default: m.AdminGate as ComponentType<{ children: ReactNode }> };
});
const AdminGate = ({ children }: { children: ReactNode }) => <AdminGateLazy>{children}</AdminGateLazy>;
const Loading = () => <p className="muted">Loading…</p>;

const POS_NAV: { to: string; label: string; icon: string; perm?: string }[] = [
  { to: '/tables', label: 'Tables', icon: 'table_restaurant' },
  { to: '/menu', label: 'Menu', icon: 'restaurant_menu' },
  { to: '/qr-orders', label: 'QR orders', icon: 'qr_code_2' },
  { to: '/shift', label: 'Shift', icon: 'schedule', perm: 'shift.manage' },
  { to: '/reports', label: 'Reports', icon: 'bar_chart', perm: 'reports.view' },
  { to: '/prints', label: 'Prints', icon: 'print' },
  { to: '/staff', label: 'Staff', icon: 'group', perm: 'staff.manage' },
  { to: '/settings/printer', label: 'Printer', icon: 'settings', perm: 'printer.manage' },
];

const ROLE_NAME: Record<string, string> = { owner: 'Owner', manager: 'Manager', cashier: 'Cashier', waiter: 'Waiter' };

function StatusBar() {
  const { me, askPin } = usePos();
  const online = useOnline();
  return (
    <div className="status" role="status" aria-live="polite">
      <span>
        <Icon name={online ? 'wifi' : 'wifi_off'} /> {online ? 'Online' : 'Offline'}
      </span>
      <span>
        <Icon name="cloud_done" /> All changes synced
      </span>
      <span>
        <Icon name="print" /> Printer: Virtual
      </span>
      {me?.staff ? (
        <span className="who">
          <Icon name="person" /> {me.staff.name} ({ROLE_NAME[me.staff.role]}) · {me.outlet?.code}
          <button type="button" className="linkish" onClick={askPin}>
            Switch user <span className="kbd">Ctrl+K</span>
          </button>
        </span>
      ) : null}
    </div>
  );
}

/** POS layout from build-kit/design: 88 px icon nav, content, 36 px status bar. */
function PosShell() {
  const online = useOnline();
  return (
    <PosSessionProvider>
      {(session) => (
        <div className="shell">
          <PosNav />
          <main className="main" id="main">
            {!online ? (
              <div className="ban er offline" role="alert">
                <Icon name="wifi_off" /> {OFFLINE_MESSAGE}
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
      )}
    </PosSessionProvider>
  );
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
  const { me, can } = usePos();
  const waiting = useHeartbeat(Boolean(me));
  return (
    <nav className="nav" aria-label="Main">
      {POS_NAV.filter((n) => !me || !n.perm || can(n.perm)).map((n) => (
        <NavLink key={n.to} to={n.to}>
          <Icon name={n.icon} />
          {n.label}
          {waiting > 0 && (n.to === '/tables' || n.to === '/qr-orders') ? (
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
  ['/menu', 'Menu', 'Categories, items, variants, add-ons and stock.'],
  ['/qr-orders', 'QR orders', 'Orders placed from table QR codes, waiting for you to accept or reject.'],
  ['/shift', 'Shift', 'Open and close the cash shift.'],
  ['/reports', 'Reports', 'Daily sales, top items, payment mix and tax totals.'],
  ['/prints', 'Prints', 'Kitchen tickets and bills: preview, retry and reprint.'],
  ['/staff', 'Staff', 'Managers, cashiers and waiters with their PINs.'],
  ['/settings/printer', 'Printer', 'Virtual or network 80 mm ESC/POS printer.'],
];

const BUILT = ['/staff', '/menu', '/tables', '/qr-orders', '/prints', '/settings/printer', '/shift', '/reports'];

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
        <Route path="*" element={<NotFound />} />
      </Route>
      <Route element={<PlainShell title="Control center" />}>
        <Route path="/admin/login" element={<AdminLogin />} />
        <Route path="/admin/setup/:token" element={<AdminSetup />} />
        <Route path="/restaurants" element={<AdminGate><RestaurantsPage /></AdminGate>} />
        <Route path="/restaurants/:id" element={<AdminGate><RestaurantPage /></AdminGate>} />
      </Route>
      <Route element={<PosShell />}>
        <Route path="/staff" element={<StaffPage />} />
        <Route path="/menu" element={<MenuPage />} />
        <Route path="/tables" element={<TablesPage />} />
        <Route path="/tables/:id" element={<OrderPage />} />
        <Route path="/qr-orders" element={<QrOrdersPage />} />
        <Route path="/bills/:id" element={<BillPage />} />
        <Route path="/prints" element={<PrintsPage />} />
        <Route path="/shift" element={<ShiftPage />} />
        <Route path="/reports" element={<ReportsPage />} />
        <Route path="/settings/printer" element={<PrinterSettingsPage />} />
        {POS_PAGES.filter(([path]) => !BUILT.includes(path)).map(([path, title, text]) => (
          <Route key={path} path={path} element={<Placeholder title={title} text={text} />} />
        ))}
      </Route>
    </Routes>
  );
}

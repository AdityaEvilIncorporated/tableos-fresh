import { Link, NavLink, Outlet, Route, Routes } from 'react-router';

export function Icon({ name }: { name: string }) {
  return (
    <span className="ms" aria-hidden="true">
      {name}
    </span>
  );
}

const POS_NAV = [
  { to: '/tables', label: 'Tables', icon: 'table_restaurant' },
  { to: '/menu', label: 'Menu', icon: 'restaurant_menu' },
  { to: '/qr-orders', label: 'QR orders', icon: 'qr_code_2' },
  { to: '/shift', label: 'Shift', icon: 'schedule' },
  { to: '/reports', label: 'Reports', icon: 'bar_chart' },
  { to: '/prints', label: 'Prints', icon: 'print' },
  { to: '/staff', label: 'Staff', icon: 'group' },
  { to: '/settings/printer', label: 'Printer', icon: 'settings' },
];

function StatusBar() {
  return (
    <div className="status" role="status" aria-live="polite">
      <span>
        <Icon name="wifi" /> Online
      </span>
      <span>
        <Icon name="cloud_done" /> All changes synced
      </span>
      <span>
        <Icon name="print" /> Printer: Virtual
      </span>
    </div>
  );
}

/** POS layout from build-kit/design: 88 px icon nav, content, 36 px status bar. */
function PosShell() {
  return (
    <div className="shell">
      <nav className="nav" aria-label="Main">
        {POS_NAV.map((n) => (
          <NavLink key={n.to} to={n.to}>
            <Icon name={n.icon} />
            {n.label}
          </NavLink>
        ))}
      </nav>
      <main className="main" id="main">
        <Outlet />
      </main>
      <StatusBar />
    </div>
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
        <Outlet />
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

export function AppRoutes() {
  return (
    <Routes>
      <Route element={<PlainShell title="" />}>
        <Route path="/" element={<Home />} />
        <Route path="/login" element={<Placeholder title="Owner sign in" text="Sign in with your email and password." />} />
        <Route path="/invite/:token" element={<Placeholder title="Set your password" text="Finish setting up your owner account." />} />
        <Route path="/order/:tableCode" element={<Placeholder title="Order" text="Browse the menu and place your order." />} />
        <Route path="*" element={<NotFound />} />
      </Route>
      <Route element={<PlainShell title="Control center" />}>
        <Route path="/admin/login" element={<Placeholder title="Admin sign in" text="Email, password and authenticator code." />} />
        <Route path="/admin/setup/:token" element={<Placeholder title="Set up admin account" text="Choose a password and add an authenticator." />} />
        <Route path="/restaurants" element={<Placeholder title="Restaurants" text="Create restaurants and follow their setup checklist." />} />
      </Route>
      <Route element={<PosShell />}>
        {POS_PAGES.map(([path, title, text]) => (
          <Route key={path} path={path} element={<Placeholder title={title} text={text} />} />
        ))}
      </Route>
    </Routes>
  );
}

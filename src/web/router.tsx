import React from 'react';
import { BrowserRouter, Link, NavLink, Outlet, Route, Routes } from 'react-router';

function ControlShell() {
  return (
    <div>
      <header className="row control-header">
        <strong style={{ fontSize: 'var(--fs-lg)' }}>TableOS Control Center</strong>
        <Link className="btn" to="/tables">
          POS
        </Link>
      </header>
      <main className="control-main">
        <Outlet />
      </main>
    </div>
  );
}

function Icon({ name }: { name: string }) {
  return (
    <span className="ms" aria-hidden="true">
      {name}
    </span>
  );
}

const POS_NAV: { to: string; label: string; icon: string }[] = [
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
      <main className="main">
        <Outlet />
      </main>
      <StatusBar />
    </div>
  );
}

function HomePage() {
  return (
    <div className="control-main">
      <section className="card pad stack" style={{ maxWidth: '640px', margin: '0 auto' }}>
        <h1 className="page-title">TableOS</h1>
        <p className="muted" style={{ margin: 0 }}>
          Dine-in restaurant POS, GST billing, kitchen tickets, and control center.
        </p>
        <div className="actions">
          <Link className="btn primary" to="/tables">
            Open POS
          </Link>
          <Link className="btn" to="/restaurants">
            Control Center
          </Link>
          <Link className="btn" to="/login">
            Owner sign in
          </Link>
        </div>
      </section>
    </div>
  );
}

function PlaceholderPage({ title, subtitle }: { title: string; subtitle: string }) {
  return (
    <section className="card pad stack">
      <h1 className="page-title">{title}</h1>
      <p className="muted" style={{ margin: 0 }}>
        {subtitle}
      </p>
    </section>
  );
}

export function AppRoutes() {
  return (
    <Routes>
      <Route path="/" element={<HomePage />} />

      {/* Control center routes */}
      <Route element={<ControlShell />}>
        <Route
          path="/restaurants"
          element={
            <PlaceholderPage
              title="Restaurants"
              subtitle="Manage restaurant onboarding, checklists, and outlet status."
            />
          }
        />
        <Route
          path="/admin/login"
          element={
            <PlaceholderPage
              title="Admin sign in"
              subtitle="Sign in with your TableOS admin email, password, and authenticator code."
            />
          }
        />
        <Route
          path="/admin/setup/:token"
          element={
            <PlaceholderPage
              title="Set up admin account"
              subtitle="Choose a password and configure two-factor authentication."
            />
          }
        />
      </Route>

      {/* Owner auth routes */}
      <Route
        path="/login"
        element={
          <div className="control-main">
            <PlaceholderPage
              title="Owner sign in"
              subtitle="Sign in with your owner email and password to open the POS."
            />
          </div>
        }
      />
      <Route
        path="/invite/:token"
        element={
          <div className="control-main">
            <PlaceholderPage
              title="Set your password"
              subtitle="Complete your restaurant owner account setup."
            />
          </div>
        }
      />

      {/* POS routes */}
      <Route element={<PosShell />}>
        <Route
          path="/tables"
          element={
            <PlaceholderPage
              title="Tables"
              subtitle="Select a table to take orders, send to kitchen, or issue a GST bill."
            />
          }
        />
        <Route
          path="/menu"
          element={
            <PlaceholderPage
              title="Menu"
              subtitle="Manage categories, items, variants, add-ons, and stock availability."
            />
          }
        />
        <Route
          path="/staff"
          element={
            <PlaceholderPage
              title="Staff"
              subtitle="Manage restaurant managers, cashiers, waiters, and PINs."
            />
          }
        />
        <Route
          path="/shift"
          element={
            <PlaceholderPage
              title="Shift"
              subtitle="Open and close cash shifts and reconcile drawer totals."
            />
          }
        />
        <Route
          path="/reports"
          element={
            <PlaceholderPage
              title="Reports"
              subtitle="Daily sales, GST summary, payment splits, and void/refund totals."
            />
          }
        />
        <Route
          path="/prints"
          element={
            <PlaceholderPage
              title="Prints"
              subtitle="Preview, reprint, and retry kitchen tickets and GST tax invoices."
            />
          }
        />
        <Route
          path="/qr-orders"
          element={
            <PlaceholderPage
              title="QR Orders"
              subtitle="Review and accept or reject incoming table QR orders."
            />
          }
        />
        <Route
          path="/settings/printer"
          element={
            <PlaceholderPage
              title="Printer settings"
              subtitle="Configure virtual or network 80 mm ESC/POS printer settings."
            />
          }
        />
      </Route>

      {/* Public QR ordering route */}
      <Route
        path="/order/:tableCode"
        element={
          <div className="control-main">
            <PlaceholderPage
              title="Table Order"
              subtitle="Browse the menu and send your order to the staff."
            />
          </div>
        }
      />

      {/* Fallback */}
      <Route
        path="*"
        element={
          <div className="control-main">
            <section className="card pad stack" style={{ maxWidth: '520px', margin: '0 auto' }}>
              <h1 className="page-title">Page not found</h1>
              <p className="muted" style={{ margin: 0 }}>
                The page you requested does not exist. Return to the TableOS home screen.
              </p>
              <div className="actions">
                <Link className="btn primary" to="/">
                  Back to TableOS
                </Link>
              </div>
            </section>
          </div>
        }
      />
    </Routes>
  );
}

export function AppRouter() {
  return (
    <BrowserRouter>
      <AppRoutes />
    </BrowserRouter>
  );
}

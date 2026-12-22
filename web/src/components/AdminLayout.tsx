import React, { useEffect, useState } from 'react';
import { Link, useLocation } from 'react-router-dom';
import { getMe, logout } from '../api';

interface NavItem {
  to: string;
  label: string;
}

const NAV: NavItem[] = [
  { to: '/admin', label: 'Overview' },
  { to: '/admin/calendar', label: 'Calendar' },
  { to: '/admin/devices', label: 'Devices' },
  { to: '/admin/whitelist', label: 'Whitelist' },
  { to: '/admin/rules', label: 'Rules' },
  { to: '/admin/automation', label: 'Automation Logs' },
  { to: '/admin/users', label: 'Users & Links' },
  { to: '/accounts', label: 'My Linked Accounts' },
  { to: '/admin/settings', label: 'Settings' },
];

function labelFor(pathname: string): string {
  // exact match first, then longest prefix
  const exact = NAV.find((n) => n.to === pathname);
  if (exact) return exact.label;
  const matches = NAV.filter((n) => n.to !== '/admin' && pathname.startsWith(n.to + '/'));
  if (matches.length) return matches.sort((a, b) => b.to.length - a.to.length)[0].label;
  return 'Admin';
}

export default function AdminLayout({ children }: { children: React.ReactNode }) {
  const location = useLocation();
  const [menuOpen, setMenuOpen] = useState(false);
  const [forbidden, setForbidden] = useState(false);

  useEffect(() => {
    getMe()
      .then((res: any) => {
        if (res?.user?.role !== 'admin') setForbidden(true);
      })
      .catch(() => {
        /* 401 is handled by api() redirecting to /auth/login */
      });
  }, []);

  const handleLogout = async () => {
    try {
      await logout();
    } catch {
      /* ignore — session is gone either way */
    }
    window.location.assign('/');
  };

  const isActive = (to: string) =>
    to === '/admin' ? location.pathname === '/admin' : location.pathname.startsWith(to);

  const NavLinks = (
    <nav className="flex flex-col gap-1">
      {NAV.map((item) => (
        <Link
          key={item.to}
          to={item.to}
          onClick={() => setMenuOpen(false)}
          className={`block rounded-lg px-3 py-2 text-sm font-medium transition-colors ${
            isActive(item.to)
              ? 'bg-blue-600 text-white'
              : 'text-gray-700 hover:bg-gray-100'
          }`}
        >
          {item.label}
        </Link>
      ))}
    </nav>
  );

  if (forbidden) {
    return (
      <div className="min-h-screen flex items-center justify-center p-4">
        <div className="card max-w-md text-center">
          <h1 className="text-xl font-bold mb-2">403 Forbidden</h1>
          <p className="text-sm text-gray-600 mb-4">
            You do not have permission to open the admin console. An administrator account is required.
          </p>
          <Link to="/" className="btn btn-primary">Back to Home</Link>
        </div>
      </div>
    );
  }

  return (
    <div className="min-h-screen flex">
      {/* Desktop sidebar */}
      <aside className="hidden md:flex w-56 flex-col bg-white border-r border-gray-200">
        <div className="px-4 py-4 border-b border-gray-200">
          <p className="text-sm font-bold text-gray-800">Habit Hero</p>
          <p className="text-xs text-gray-500">Parent Console</p>
        </div>
        <div className="flex-1 p-3">{NavLinks}</div>
        <div className="p-3 border-t border-gray-200">
          <button onClick={handleLogout} className="btn btn-secondary w-full text-sm">
            Log out
          </button>
        </div>
      </aside>

      {/* Main column */}
      <div className="flex-1 flex flex-col">
        {/* Mobile top bar with menu toggle */}
        <div className="md:hidden flex items-center justify-between px-4 py-3 bg-white border-b border-gray-200">
          <p className="text-sm font-bold text-gray-800">Habit Hero</p>
          <button
            onClick={() => setMenuOpen((v) => !v)}
            aria-label="Toggle menu"
            className="btn btn-secondary text-sm px-3 py-1"
          >
            {menuOpen ? 'Close' : 'Menu'}
          </button>
        </div>

        {/* Mobile dropdown menu */}
        {menuOpen && (
          <div className="md:hidden bg-white border-b border-gray-200 p-3 space-y-1">
            {NavLinks}
            <button onClick={handleLogout} className="btn btn-secondary w-full text-sm mt-2">
              Log out
            </button>
          </div>
        )}

        {/* Breadcrumbs */}
        <div className="px-4 pt-4 text-xs text-gray-500">
          <Link to="/admin" className="hover:underline">Admin</Link>
          <span className="mx-1">›</span>
          <span className="font-medium text-gray-700">{labelFor(location.pathname)}</span>
        </div>

        <main className="flex-1">{children}</main>
      </div>
    </div>
  );
}

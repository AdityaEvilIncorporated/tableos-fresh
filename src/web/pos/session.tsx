import { createContext, useCallback, useContext, useEffect, useState, type ReactNode } from 'react';
import { useNavigate } from 'react-router';
import { ApiError, get, post, type Me } from '../api.ts';

interface PosSession {
  me: Me | null;
  needPin: boolean;
  refresh: () => Promise<void>;
  askPin: () => void;
  can: (p: string) => boolean;
  /** Feature switches for this outlet (docs/features). Everything counts as on until the list has loaded. */
  feature: (key: string) => { on: boolean; message: string };
  features: PosFeature[] | null;
}

export interface PosFeature {
  key: string;
  name: string;
  module: string;
  built?: boolean;
  on: boolean;
  reason: string | null;
  message?: string;
}

const Ctx = createContext<PosSession | null>(null);
export const usePos = () => useContext(Ctx)!;

/** Loads /api/me for the till. No till: go to owner sign-in. No current staff: ask for a PIN. */
export function PosSessionProvider({ children }: { children: (s: PosSession & { pinOpen: boolean; closePin: () => void }) => ReactNode }) {
  const nav = useNavigate();
  const [me, setMe] = useState<Me | null>(null);
  const [needPin, setNeedPin] = useState(false);
  const [pinOpen, setPinOpen] = useState(false);
  const [features, setFeatures] = useState<PosFeature[] | null>(null);

  const refresh = useCallback(async () => {
    try {
      let m = await get<Me & { terminal: { id: string } | null }>('/api/me');
      if (m.kind === 'user' && m.role === 'owner' && !m.terminal) {
        await post('/api/pos/terminals', { name: 'Browser' });
        m = await get('/api/me');
      }
      if (m.kind === 'user' && m.role === 'admin') {
        nav('/restaurants');
        return;
      }
      setMe(m);
      if (m.kind === 'staff') {
        get<{ features: PosFeature[] }>('/api/features').then((f) => setFeatures(f.features), () => setFeatures(null));
      }
      const noStaff = m.kind !== 'staff';
      setNeedPin(noStaff);
      setPinOpen(noStaff);
    } catch (e) {
      if (e instanceof ApiError && e.code === 'not_paired') {
        nav('/pair');
      } else if (e instanceof ApiError && e.code === 'no_staff') {
        setMe(null);
        setNeedPin(true);
        setPinOpen(true);
      } else if (e instanceof ApiError && (e.status === 401 || e.status === 403)) {
        nav('/login');
      }
    }
  }, [nav]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        setPinOpen(true);
      }
      if (e.key === 'F1') {
        // F1 Tables (DESIGN.md keyboard shortcuts); the browser's own help page is not useful on a till.
        e.preventDefault();
        if (window.location.pathname !== '/tables') {
          window.history.pushState(null, '', '/tables');
          window.dispatchEvent(new PopStateEvent('popstate'));
        }
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  const value: PosSession = {
    me,
    needPin,
    refresh,
    askPin: () => setPinOpen(true),
    can: (p) => !!me?.permissions.includes(p),
    features,
    feature: (key) => {
      const f = features?.find((x) => x.key === key);
      return { on: !f || f.on, message: f?.message ?? '' };
    },
  };
  return <Ctx.Provider value={value}>{children({ ...value, pinOpen, closePin: () => !needPin && setPinOpen(false) })}</Ctx.Provider>;
}

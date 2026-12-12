import { useSyncExternalStore } from 'react';

const subscribe = (cb: () => void) => {
  window.addEventListener('online', cb);
  window.addEventListener('offline', cb);
  return () => {
    window.removeEventListener('online', cb);
    window.removeEventListener('offline', cb);
  };
};

/** Whether the browser has a connection (navigator.onLine, updated by online/offline events). */
export const useOnline = () => useSyncExternalStore(subscribe, () => navigator.onLine, () => true);

export const OFFLINE_MESSAGE = 'No internet connection. Saving is paused until you are back online.';

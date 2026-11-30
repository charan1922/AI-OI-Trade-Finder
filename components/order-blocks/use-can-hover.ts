'use client';

import { useSyncExternalStore } from 'react';

const HOVER_QUERY = '(hover: hover) and (pointer: fine)';

/**
 * True on a mouse/trackpad device, false on phones and tablets (and during server rendering), live-updated
 * if the input device changes. Use it to choose hover UI on PC and tap UI on touch.
 */
export function useCanHover(): boolean {
  return useSyncExternalStore(
    (onChange) => {
      const mq = window.matchMedia(HOVER_QUERY);
      mq.addEventListener('change', onChange);
      return () => mq.removeEventListener('change', onChange);
    },
    () => window.matchMedia(HOVER_QUERY).matches,
    () => false
  );
}

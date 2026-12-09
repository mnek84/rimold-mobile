import { create } from 'zustand';

import type { PushRegistrationResult } from '../lib/registerForPushNotifications';

type PushRegistrationState = {
  /** Último resultado del registro; null mientras no se intentó todavía. */
  result: PushRegistrationResult | null;
  /** El chofer ya cerró el aviso en esta sesión: no insistir. */
  noticeDismissed: boolean;
  setResult: (result: PushRegistrationResult) => void;
  dismissNotice: () => void;
};

/**
 * Estado del registro de push de ESTE teléfono.
 *
 * Existe para que una falla de registro deje de ser invisible: sin esto, un
 * equipo que niega el permiso simplemente nunca aparece en el panel y nadie
 * puede explicar por qué el chofer no recibe nada en ese teléfono.
 */
export const usePushRegistrationStore = create<PushRegistrationState>((set) => ({
  result: null,
  noticeDismissed: false,

  setResult: (result) =>
    set((prev) => ({
      result,
      // Un registro exitoso rearma el aviso: si el permiso se vuelve a negar
      // más adelante, el chofer tiene que enterarse otra vez.
      noticeDismissed: result.status === 'registered' ? false : prev.noticeDismissed,
    })),

  dismissNotice: () => set({ noticeDismissed: true }),
}));

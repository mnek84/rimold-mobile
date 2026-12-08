import { create } from 'zustand';

/**
 * Aviso de que el panel canceló una colecta que el chofer tenía en mano.
 *
 * Llega por dos caminos que pueden pisarse: el push de Expo y el evento Reverb
 * `PickupOrderStatusChanged`. Se deduplica por `orderId` para no mostrar el
 * mismo modal dos veces.
 */
export type PickupCancelledNotice = {
  orderId: string;
  /** Motivo que cargó el operador, cuando lo cargó. */
  reason: string | null;
  /** El chofer ya estaba en la calle con esta colecta (in_progress / volviendo). */
  wasOnTheRoad: boolean;
};

type State = {
  /** Aviso sin leer: lo muestra `PickupCancelledModal`. */
  pending: PickupCancelledNotice | null;
  /**
   * Órdenes que esta sesión de app sabe canceladas. El scanner lo consulta para
   * bloquearse: el modal se cierra, pero la colecta sigue muerta.
   */
  cancelledOrderIds: string[];
};

type Actions = {
  announce(notice: PickupCancelledNotice): void;
  dismiss(): void;
  isCancelled(orderId: string | null | undefined): boolean;
};

/** Cota defensiva: la lista sólo vive en memoria, pero no tiene por qué crecer sin fin. */
const MAX_REMEMBERED = 50;

export const usePickupCancelledStore = create<State & Actions>((set, get) => ({
  pending: null,
  cancelledOrderIds: [],

  announce(notice) {
    const known = get().cancelledOrderIds;
    if (known.includes(notice.orderId)) return;

    const next = [...known, notice.orderId];
    set({
      pending: notice,
      cancelledOrderIds: next.length > MAX_REMEMBERED ? next.slice(-MAX_REMEMBERED) : next,
    });
  },

  dismiss() {
    set({ pending: null });
  },

  isCancelled(orderId) {
    if (orderId == null || orderId === '') return false;
    return get().cancelledOrderIds.includes(orderId);
  },
}));

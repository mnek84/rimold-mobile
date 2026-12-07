import type { TodayShipmentRow } from '@core/api/shipments';
import type { AppTheme } from '@theme';

export type DeliveryGroup = 'pendientes' | 'en_ruta' | 'entregados' | 'fallidos';

const ENTREGADOS = new Set(['delivered', 'returned', 'cancelled']);
// `near_destination` is the driver-side "Cerca" sub-state; it sits between
// `out_for_delivery` and the final state, so it lists as "En ruta".
const EN_RUTA = new Set(['out_for_delivery', 'in_transit', 'near_destination']);
// Al fallar una entrega el backend no deja el envío en `failed`: el listener
// MoveFailedShipmentToReturnIntake lo pasa enseguida a `return_pending_intake`,
// que es el estado de reposo real (el paquete vuelve al depósito). Para el
// conductor las dos cosas significan lo mismo, así que comparten etiqueta y color.
const ENTREGA_FALLIDA = new Set(['failed', 'return_pending_intake']);

export function isFailedDeliveryStatus(status: string | null | undefined): boolean {
  return ENTREGA_FALLIDA.has((status ?? '').trim().toLowerCase());
}

/** Bucket for list grouping (Spanish UI labels). */
export function statusDeliveryGroup(status: string): DeliveryGroup {
  const s = status.trim().toLowerCase();
  if (ENTREGADOS.has(s)) {
    return 'entregados';
  }
  // Una entrega fallida es reintentable, pero no es trabajo que el conductor
  // siga debiendo en esta pasada: va a su propio grupo para que el contador de
  // la cabecera diga lo que realmente queda por entregar.
  if (isFailedDeliveryStatus(s)) {
    return 'fallidos';
  }
  if (EN_RUTA.has(s)) {
    return 'en_ruta';
  }
  return 'pendientes';
}

const GROUP_ORDER: DeliveryGroup[] = ['en_ruta', 'pendientes', 'fallidos'];

const GROUP_LABEL: Record<DeliveryGroup, string> = {
  pendientes: 'Pendientes',
  en_ruta: 'En ruta',
  entregados: 'Entregados',
  fallidos: 'Entregas fallidas',
};

/**
 * Higher = closer to delivery attempt (for “next” pick within pendientes).
 * Solo lleva códigos del grupo `pendientes`: `failed` / `return_pending_intake`
 * viven en `fallidos` y `cancelled` en `entregados`, así que pickNextShipmentId
 * no los ve nunca.
 */
const PENDING_PRIORITY: Record<string, number> = {
  assigned: 60,
  pending_route: 48,
  in_cage: 40,
  collected: 35,
  picked: 30,
  created: 20,
  missing_zone: 15,
};

function pendingPriority(status: string): number {
  return PENDING_PRIORITY[status.trim().toLowerCase()] ?? 0;
}

/**
 * Next shipment to act on: first “en ruta”, else highest-priority pendiente.
 */
export function pickNextShipmentId(rows: TodayShipmentRow[]): string | null {
  const enRuta = rows.filter((r) => statusDeliveryGroup(r.status) === 'en_ruta');
  if (enRuta.length > 0) {
    return enRuta[0].id;
  }
  const pend = rows.filter((r) => statusDeliveryGroup(r.status) === 'pendientes');
  if (pend.length === 0) {
    return null;
  }
  const sorted = [...pend].sort((a, b) => pendingPriority(b.status) - pendingPriority(a.status));
  return sorted[0].id;
}

export function groupShipmentsForSections(
  rows: TodayShipmentRow[],
): { title: string; data: TodayShipmentRow[] }[] {
  const buckets: Record<DeliveryGroup, TodayShipmentRow[]> = {
    pendientes: [],
    en_ruta: [],
    entregados: [],
    fallidos: [],
  };
  for (const r of rows) {
    buckets[statusDeliveryGroup(r.status)].push(r);
  }
  return GROUP_ORDER.map((group) => ({
    title: GROUP_LABEL[group],
    data: buckets[group],
  })).filter((s) => s.data.length > 0);
}

export function formatShipmentStatusLabel(code: string): string {
  const t = code.trim();
  if (t === '') {
    return '—';
  }
  return t.replace(/_/g, ' ');
}

/** Spanish labels for driver list, headers, and search (alineado al flujo en camino / cerca). */
const DRIVER_STATUS_LABEL_ES: Record<string, string> = {
  missing_zone: 'Falta zona',
  created: 'Ingresado',
  picked: 'Retirado',
  collected: 'Recolectado',
  in_warehouse: 'En depósito',
  near_destination: 'Cerca',
  in_cage: 'En jaula',
  pending_route: 'Pendiente de ruta',
  assigned: 'Asignado',
  out_for_delivery: 'En camino',
  delivered: 'Entregado',
  failed: 'Entrega fallida',
  return_pending_intake: 'Entrega fallida',
  return_received: 'Dev. en depósito',
  return_to_seller: 'Dev. a cliente',
  return_in_transit: 'Dev. en camino',
  returned: 'Devuelto',
  cancelled: 'Cancelado',
  in_transit: 'En camino',
};

export function formatDriverShipmentStatusLabel(code: string): string {
  const s = code.trim().toLowerCase();
  if (s === '') {
    return '—';
  }
  return DRIVER_STATUS_LABEL_ES[s] ?? formatShipmentStatusLabel(code);
}

/**
 * Driver-side phase (0–3) used to drive the timeline + action enablement:
 *   0 = pre-delivery (assigned, picked, in_warehouse, in_cage, …)
 *   1 = "En camino" (out_for_delivery / integration in_transit) — driver left
 *   2 = "Cerca"     (near_destination)                         — driver arriving
 *   3 = terminal    (delivered, returned, cancelled, y el ciclo de devolución
 *                   que abre una entrega fallida)
 */
export function shipmentDriverPhaseIndex(statusCode: string | null | undefined): number {
  const s = (statusCode ?? '').trim().toLowerCase();
  if (
    ['created', 'picked', 'in_warehouse', 'in_cage', 'assigned', 'pending_route', 'missing_zone', 'collected'].includes(s)
  ) {
    return 0;
  }
  if (s === 'out_for_delivery' || s === 'in_transit') {
    return 1;
  }
  if (s === 'near_destination') {
    return 2;
  }
  if (
    [
      'delivered',
      'returned',
      'failed',
      'cancelled',
      'return_pending_intake',
      'return_received',
      'return_to_seller',
      'return_in_transit',
    ].includes(s)
  ) {
    return 3;
  }
  return 0;
}

function formatStatusLabelForSearch(status: string): string {
  const es = formatDriverShipmentStatusLabel(status).toLowerCase();
  const raw = status.replace(/_/g, ' ').toLowerCase();
  return `${es} ${raw}`;
}

export function matchesShipmentSearch(row: TodayShipmentRow, query: string): boolean {
  const q = query.trim().toLowerCase();
  if (q === '') {
    return true;
  }
  const statusLabel = formatStatusLabelForSearch(row.status);
  return (
    row.tracking_id.toLowerCase().includes(q) ||
    row.address.toLowerCase().includes(q) ||
    statusLabel.includes(q)
  );
}

/** Visual bucket for list badges (maps API `status` to UI colors). */
export type ShipmentListBadgeKind = 'pending' | 'in_transit' | 'delivered' | 'failed';

export function shipmentListBadgeKind(status: string): ShipmentListBadgeKind {
  const s = status.trim().toLowerCase();
  if (s === 'delivered' || s === 'returned') {
    return 'delivered';
  }
  if (s === 'cancelled' || isFailedDeliveryStatus(s)) {
    return 'failed';
  }
  // `near_destination` is the driver-side "Cerca" sub-state, which is part of
  // the in-transit phase from the driver's POV.
  if (s === 'out_for_delivery' || s === 'in_transit' || s === 'near_destination') {
    return 'in_transit';
  }
  return 'pending';
}

/** List + detail status pill colors (aligned with shipment list badges). */
export function shipmentListBadgeColors(
  t: AppTheme,
  kind: ShipmentListBadgeKind,
): { bg: string; border: string; text: string } {
  const { colors } = t;
  switch (kind) {
    case 'in_transit':
      return { bg: colors.primarySoft, border: colors.primary, text: colors.primary };
    case 'delivered':
      return { bg: colors.successSoft, border: colors.success, text: colors.success };
    case 'failed':
      return { bg: colors.dangerSoft, border: colors.danger, text: colors.danger };
    default:
      return { bg: colors.surfaceMuted, border: colors.border, text: colors.muted };
  }
}

export type DriverActionKey = 'en_camino' | 'cerca' | 'entregado' | 'fallido';

const TERMINAL = new Set(['delivered', 'returned', 'cancelled']);

/**
 * @param driverActionsAllowed  `channel.driver_actions_allowed` del backend. En
 *   un envío Flex es `false`: su estado de entrega lo informa Mercado Libre y el
 *   servidor no aplica estos eventos. Default `true` para no cambiar llamadores
 *   que todavía no conocen el canal.
 * @param driverFailureAllowed  `channel.driver_failure_allowed`. En Flex es
 *   `true` aunque lo anterior sea `false`: avanzar hacia la entrega lo decide
 *   Mercado Libre, pero la NO entrega la presencia nuestro chofer y el servidor
 *   sí la aplica. Default: lo mismo que `driverActionsAllowed`.
 */
export function isDriverActionEnabled(
  action: DriverActionKey,
  statusCode: string | null | undefined,
  driverActionsAllowed = true,
  driverFailureAllowed = driverActionsAllowed,
): boolean {
  if (!driverActionsAllowed && !(action === 'fallido' && driverFailureAllowed)) {
    return false;
  }
  const s = (statusCode ?? '').trim().toLowerCase();
  if (TERMINAL.has(s)) {
    return false;
  }
  // Una entrega fallida solo se puede reintentar: el backend admite
  // `return_pending_intake -> out_for_delivery` (ver la migración del ciclo de
  // devolución), no un segundo fallo ni una entrega directa.
  if (isFailedDeliveryStatus(s)) {
    return action === 'en_camino';
  }

  switch (action) {
    case 'en_camino':
      return ['assigned', 'created', 'picked', 'in_warehouse', 'in_cage', 'pending_route', 'collected'].includes(s);
    case 'cerca':
      return s === 'out_for_delivery' || s === 'in_transit';
    case 'entregado':
      // Delivery is allowed both from "En camino" (out_for_delivery) and from
      // "Cerca" (near_destination) so the driver does not have to wait for the
      // geofence to flip the state.
      return s === 'out_for_delivery' || s === 'in_transit' || s === 'near_destination';
    case 'fallido':
      return [
        'assigned',
        'created',
        'picked',
        'in_warehouse',
        'in_cage',
        'near_destination',
        'out_for_delivery',
        'in_transit',
        'pending_route',
        'collected',
        'missing_zone',
      ].includes(s);
    default:
      return false;
  }
}

export type TimelineStepUi = {
  key: string;
  title: string;
  state: 'done' | 'current' | 'upcoming' | 'error';
};

/**
 * Avance del envío (orden pantalla): Asignado → En camino → Cerca → Entregado / Falla.
 * Cada paso corresponde 1:1 con la fase del conductor (ver shipmentDriverPhaseIndex):
 *   step 0 = Asignado (phase 0)
 *   step 1 = En camino (phase 1, out_for_delivery)
 *   step 2 = Cerca     (phase 2, near_destination)
 *   step 3 = terminal  (phase 3)
 */
export function buildShipmentTimeline(statusCode: string | null | undefined): TimelineStepUi[] {
  const s = (statusCode ?? '').trim().toLowerCase();

  const lastTitle =
    s === 'delivered'
      ? 'Entregado'
      : s === 'returned'
        ? 'Devuelto'
        : isFailedDeliveryStatus(s)
          ? 'Entrega fallida'
          : s === 'cancelled'
            ? 'Cancelado'
            : 'Entregado';

  const apiPhase = shipmentDriverPhaseIndex(statusCode);

  const titles = ['Asignado a tu ruta', 'En camino', 'Cerca', lastTitle] as const;

  const stepState = (stepIdx: number): TimelineStepUi['state'] => {
    if (stepIdx === 3) {
      if (apiPhase < 3) {
        return 'upcoming';
      }
      return s === 'cancelled' || isFailedDeliveryStatus(s) ? 'error' : 'done';
    }
    if (apiPhase < stepIdx) {
      return 'upcoming';
    }
    if (apiPhase === stepIdx) {
      return 'current';
    }
    return 'done';
  };

  return titles.map((title, idx) => ({
    key: `tl${idx}`,
    title,
    state: stepState(idx),
  }));
}

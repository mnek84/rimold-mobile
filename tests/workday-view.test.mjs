// Vista de la jornada: conteos, filtro y textos (escenarios 1, 2, 3, 7, 9, 10).
import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  channelLines,
  countRows,
  finishConfirmMessage,
  finishedSummaryLines,
  finishOutcomeMessage,
  finishPreviewLines,
  rowsForFilter,
  rowState,
  workdayStatusTitle,
} from '../src/modules/delivery/workdayView.ts';

const OWN = { operator: 'internal' };
const FLEX = { operator: 'mercadolibre_flex' };
const row = (status, channel, workday_state = null) => ({ status, channel, workday_state });

const preview = (over = {}) => ({ delivered: 0, undelivered: 0, deferred: 0, flexWaiting: 0, lines: [], ...over });

const workday = (over = {}) => ({
  status: 'no_work',
  canFinishRoute: false,
  isFinished: false,
  finishedAt: null,
  finishPreview: preview(),
  notices: [],
  ...over,
});

const summary = (over = {}) => ({
  totals: { total: 0, pending: 0, delivered: 0, incident: 0, cancelled: 0 },
  own: { total: 0, pending: 0, delivered: 0, incident: 0, cancelled: 0, state: 'none', route: null, outForDelivery: 0, deferred: 0, deferredShipments: [] },
  flex: { total: 0, pending: 0, delivered: 0, incident: 0, cancelled: 0, state: 'none', awaitingMl: 0, syncPending: 0, openShipments: [], batchCount: 0 },
  workday: workday(),
  ...over,
});

const result = (over = {}) => ({ ownUndelivered: 0, ownDeferred: 0, flexChecked: 0, ...over });

test('el estado de jornada lo decide el backend; el cálculo local es sólo compatibilidad', () => {
  assert.equal(rowState(row('out_for_delivery', OWN, 'delivered')), 'delivered');
  assert.equal(rowState(row('return_pending_intake', OWN)), 'incident');
  assert.equal(rowState(row('cancelled', OWN)), 'cancelled');
  assert.equal(rowState(row('assigned', FLEX)), 'pending');
});

test('3: jornada mixta — conteos por estado y por tipo son disjuntos y suman el total', () => {
  const rows = [
    row('assigned', OWN, 'pending'),
    row('delivered', OWN, 'delivered'),
    row('return_pending_intake', OWN, 'incident'),
    row('out_for_delivery', FLEX, 'pending'),
    row('delivered', FLEX, 'delivered'),
    row('cancelled', FLEX, 'cancelled'),
  ];
  const c = countRows(rows);
  assert.equal(c.total, 6);
  assert.equal(c.pending + c.delivered + c.incident, c.total);
  assert.equal(c.own + c.flex, c.total);
  assert.deepEqual([c.ownPending, c.flexPending], [1, 1]);
  assert.equal(c.incident, 2, 'un cancelado va con incidencias, no con pendientes');
  assert.equal(rowsForFilter(rows, 'pending').length, 2);
  assert.deepEqual(channelLines(c), ['3 propios · se confirman en esta app', '3 Flex · se confirman en Mercado Libre Flex']);
});

test('1 y 2: con un solo tipo, el resumen no menciona el otro', () => {
  assert.deepEqual(channelLines(countRows([row('assigned', OWN, 'pending')])), ['1 propio · se confirman en esta app']);
  assert.deepEqual(channelLines(countRows([row('assigned', FLEX, 'pending')])), ['1 Flex · se confirman en Mercado Libre Flex']);
});

test('7: sólo Flex, sin ruta propia — nunca "No hay ruta propia para finalizar"', () => {
  const s = summary({
    flex: { ...summary().flex, total: 2, pending: 2, awaitingMl: 2, state: 'open' },
    workday: workday({ status: 'flex_pending' }),
  });
  const msg = finishOutcomeMessage(result({ ownResult: 'no_route', summary: s }));
  assert.doesNotMatch(msg, /No hay ruta propia/);
  assert.match(msg, /2 envíos Flex siguen pendientes/);
  assert.match(msg, /Mercado Libre Flex/);
  assert.equal(workdayStatusTitle(s), 'Faltan 2 envíos Flex en Mercado Libre Flex');
});

test('9: cierre parcial — ruta propia cerrada, Flex pendientes explicados', () => {
  const s = summary({
    own: { ...summary().own, total: 2, delivered: 1, incident: 1, state: 'closed' },
    flex: { ...summary().flex, total: 1, pending: 1, awaitingMl: 1, state: 'open' },
    workday: workday({ status: 'flex_pending' }),
  });
  const msg = finishOutcomeMessage(result({ ownResult: 'finished', summary: s }));
  assert.match(msg, /Tu ruta propia quedó finalizada/);
  assert.match(msg, /1 envío Flex sigue pendiente en Mercado Libre/);
});

test('6: Flex ya informado por ML pero sin sincronizar', () => {
  const s = summary({
    flex: { ...summary().flex, total: 1, pending: 1, awaitingMl: 0, syncPending: 1, state: 'sync_pending' },
    workday: workday({ status: 'flex_pending' }),
  });
  assert.equal(workdayStatusTitle(s), 'Sincronizando envíos Flex con Mercado Libre');
});

test('10: todo cerrado — jornada completa', () => {
  const s = summary({
    own: { ...summary().own, total: 1, delivered: 1, state: 'closed' },
    flex: { ...summary().flex, total: 1, delivered: 1, state: 'closed' },
    workday: workday({ status: 'completed' }),
  });
  const msg = finishOutcomeMessage(result({ ownResult: 'finished', summary: s }));
  assert.match(msg, /^Jornada completa\./);
  assert.match(msg, /Todos tus envíos Flex ya fueron informados/);
  assert.equal(workdayStatusTitle(s), 'Jornada completa');
});

test('cierre repetido: se informa que ya estaba cerrada', () => {
  const s = summary({ own: { ...summary().own, total: 1, delivered: 1, state: 'closed' }, workday: workday({ status: 'completed' }) });
  assert.match(finishOutcomeMessage(result({ ownResult: 'already_finished', summary: s })), /ya estaba finalizada/);
});

test('el aviso previo nombra los dos desenlaces, no sólo las paradas', () => {
  // El texto lo arma el backend; acá se verifica que la app lo muestre entero
  // y en el orden en que llega. El bug original era que la confirmación sólo
  // hablaba de "paradas propias sin entregar", así que los bultos que nunca
  // salieron se apartaban sin que el chofer se enterara.
  const s = summary({
    workday: workday({
      status: 'in_progress',
      finishPreview: preview({
        undelivered: 2,
        deferred: 3,
        lines: [
          { code: 'undelivered', text: '2 salieron y no se entregaron · vuelven al depósito como no entregados' },
          { code: 'deferred', text: '3 nunca salieron · quedan para tu próxima jornada' },
        ],
      }),
    }),
  });

  assert.deepEqual(finishPreviewLines(s), [
    '2 salieron y no se entregaron · vuelven al depósito como no entregados',
    '3 nunca salieron · quedan para tu próxima jornada',
  ]);
  const msg = finishConfirmMessage(s);
  assert.match(msg, /nunca salieron/);
  assert.match(msg, /no se entregaron/);
});

test('FINALIZADA gana sobre COMPLETA: son preguntas distintas', () => {
  const base = summary({
    own: { ...summary().own, total: 1, delivered: 1, state: 'closed' },
    workday: workday({ status: 'completed', isFinished: true, finishedAt: '2026-12-03T18:40:00-03:00' }),
  });
  assert.equal(workdayStatusTitle(base), 'Jornada finalizada');

  const conFlex = summary({
    flex: { ...summary().flex, total: 2, pending: 2, awaitingMl: 2, state: 'open' },
    workday: workday({ status: 'flex_pending', isFinished: true }),
  });
  assert.equal(workdayStatusTitle(conFlex), 'Jornada finalizada · faltan 2 Flex en Mercado Libre');
});

test('el resumen de la jornada cerrada dice qué pasó con cada bulto', () => {
  const s = summary({
    own: { ...summary().own, total: 5, delivered: 2, incident: 1, deferred: 2, state: 'closed' },
    flex: { ...summary().flex, total: 1, pending: 1, awaitingMl: 1, state: 'open' },
    workday: workday({ status: 'flex_pending', isFinished: true }),
  });
  assert.deepEqual(finishedSummaryLines(s), [
    '2 entregados',
    '1 no entregado · volvieron al depósito',
    '2 quedaron para tu próxima jornada',
    '1 Flex · esperando a Mercado Libre',
  ]);
});

test('el cierre avisa que lo que no salió sigue siendo del chofer', () => {
  const s = summary({ own: { ...summary().own, total: 3, delivered: 1, deferred: 2, state: 'closed' }, workday: workday({ status: 'completed', isFinished: true }) });
  const msg = finishOutcomeMessage(result({ ownResult: 'finished', ownDeferred: 2, summary: s }));
  assert.match(msg, /2 paquetes que no salieron quedan para tu próxima jornada/);
  assert.match(msg, /siguen siendo tuyos/);
});

test('una ruta que nunca salió se cierra como cancelada, y se dice', () => {
  const s = summary({ own: { ...summary().own, total: 1, deferred: 1, state: 'closed' }, workday: workday({ isFinished: true }) });
  const msg = finishOutcomeMessage(result({ ownResult: 'cancelled', ownDeferred: 1, summary: s }));
  assert.match(msg, /sin haber salido a reparto/);
});

test('si se consultó a Mercado Libre, el resultado lo dice', () => {
  const s = summary({
    flex: { ...summary().flex, total: 1, pending: 1, awaitingMl: 1, state: 'open' },
    workday: workday({ status: 'flex_pending', isFinished: true }),
  });
  const msg = finishOutcomeMessage(result({ ownResult: 'no_route', flexChecked: 1, summary: s }));
  assert.match(msg, /Ya le preguntamos a Mercado Libre/);
});

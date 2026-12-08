import { useFocusEffect, useNavigation } from '@react-navigation/native';
import axios from 'axios';
import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ActivityIndicator, AppState, type AppStateStatus, StyleSheet, Text, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { Ionicons } from '@expo/vector-icons';

import { Button } from '@components/ui';
import {
  createDriverRoute,
  fetchDriverStops,
  type DriverDayTotals,
  type DriverRouteView,
  type DriverStopsWorkday,
} from '@core/api/routes';
import { useDriverDayStore, useSyncRejectionStore } from '@core/sync';
import type { MainTabNav } from '@navigation/types';
import { useTheme, type AppTheme } from '@theme';

import { NATIVE_MAP_AVAILABLE } from './map/mapRuntime';

/**
 * Diferido a propósito: `InternalRouteContent` importa MapLibre, que al
 * evaluarse exige su módulo nativo. Con un `import` normal eso pasa al
 * arrancar la app y, donde MapLibre no está (Expo Go, web), se cae TODA la
 * app —incluidas las pantallas que no tienen mapa— antes del primer render.
 * Así, el costo lo paga sólo esta pestaña y sólo donde el mapa existe.
 */
const InternalRouteContent = lazy(() =>
  import('./InternalRouteContent').then((m) => ({ default: m.InternalRouteContent })),
);

/**
 * Bottom tab "Paradas" for drivers.
 *
 * Auto-syncs on focus: every time the tab gains focus we POST /driver/routes
 * (idempotent) so the backend adds any shipments assigned since the last sync
 * to today's active Route as new stops.
 *
 * En paralelo se pide GET /driver/stops: la jornada COMPLETA (propios + Flex)
 * agrupada por punto de entrega. El mapa dibuja eso, no sólo la ruta interna:
 * antes un chofer con sólo Flex veía "Sin envíos asignados" teniendo la
 * camioneta llena. La ruta interna sigue siendo la que se inicia/finaliza.
 * Si el backend es viejo (sin /driver/stops), se cae a las paradas de la ruta.
 *
 * The tab renders without a navigation header so the map reaches the top of the
 * screen; every state below therefore pads for the status bar itself.
 */
/** Mismo ritmo que el listado de Entregas mientras haya Flex abiertos. */
const FLEX_POLL_MS = 60_000;

/**
 * Cada cuánto se mira si cambió el día. Sólo compara dos strings: lo caro —
 * volver a pedir la jornada — pasa una vez por medianoche.
 */
const DAY_CHECK_MS = 60_000;

/** Día local del teléfono, para detectar que cruzamos la medianoche. */
function localDayKey(): string {
  const d = new Date();
  return `${d.getFullYear()}-${d.getMonth() + 1}-${d.getDate()}`;
}

export function RouteMapTabScreen() {
  const theme = useTheme();
  const styles = useMemo(() => createStyles(theme), [theme]);
  const insets = useSafeAreaInsets();

  const [route, setRoute] = useState<DriverRouteView | null>(null);
  const [hasInternalRoute, setHasInternalRoute] = useState(false);
  const [totals, setTotals] = useState<DriverDayTotals | null>(null);
  const [workday, setWorkday] = useState<DriverStopsWorkday | null>(null);
  const [deferredCount, setDeferredCount] = useState(0);
  const [archivedCount, setArchivedCount] = useState(0);
  const [loading, setLoading] = useState(true);
  const [empty, setEmpty] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const inFlight = useRef(false);
  const syncedOnDay = useRef(localDayKey());
  const navigation = useNavigation<MainTabNav<'RutaMapa'>>();

  const sync = useCallback(async (mode: 'initial' | 'refresh') => {
    if (inFlight.current) return;
    inFlight.current = true;
    if (mode === 'initial') {
      setLoading(true);
    }
    setError(null);
    try {
      // La jornada se lee PRIMERO: con el día ya finalizado no se vuelve a
      // armar la ruta. Armarla es lo que hacía reaparecer los envíos — cada
      // foco de esta pestaña llamaba `POST /driver/routes`, que levanta lo
      // asignado sin ruta y crea una ruta nueva activa, reabriendo la jornada
      // que el chofer acababa de cerrar.
      const [firstStops] = await Promise.allSettled([fetchDriverStops()]);
      const alreadyFinished =
        firstStops.status === 'fulfilled' && firstStops.value.workday?.isFinished === true;

      let internal: DriverRouteView | null = null;
      let day = firstStops.status === 'fulfilled' ? firstStops.value : null;

      if (!alreadyFinished) {
        // EN ORDEN, no en paralelo: armar la ruta del día puede mover a hoy un
        // envío que estaba anclado a una ruta vieja (y cerrar su parada vieja).
        // Leídas en paralelo, las paradas podían llegar ANTES de ese cambio y el
        // mapa mostraba la foto anterior hasta el próximo foco.
        const [routeRes] = await Promise.allSettled([createDriverRoute()]);
        if (routeRes.status === 'rejected' && !isNoShipmentsError(routeRes.reason)) {
          throw routeRes.reason;
        }
        internal = routeRes.status === 'fulfilled' ? routeRes.value : null;

        const [stopsRes] = await Promise.allSettled([fetchDriverStops()]);
        if (stopsRes.status === 'fulfilled') {
          day = stopsRes.value;
        }
      }

      setWorkday(day?.workday ?? null);
      setDeferredCount(day?.deferredCount ?? 0);
      setArchivedCount(day?.archivedCount ?? 0);

      const stops = day !== null ? day.stops : (internal?.stops ?? []);
      if (stops.length === 0) {
        setRoute(null);
        setHasInternalRoute(false);
        setTotals(day?.totals ?? null);
        setEmpty(true);
        return;
      }

      setRoute(
        internal !== null
          ? { ...internal, stops }
          : {
              id: '',
              driverId: '',
              status: 'flex_only',
              date: day?.serviceDate ?? '',
              startedAt: null,
              finishedAt: null,
              stops,
            },
      );
      setHasInternalRoute(internal !== null);
      setTotals(day?.totals ?? null);
      setEmpty(false);
    } catch (e) {
      if (isNoShipmentsError(e)) {
        setRoute(null);
        setEmpty(true);
      } else {
        setError(messageForSyncError(e));
      }
    } finally {
      setLoading(false);
      syncedOnDay.current = localDayKey();
      inFlight.current = false;
    }
  }, []);

  useFocusEffect(
    useCallback(() => {
      void sync('initial');
    }, [sync]),
  );

  const onRefresh = useCallback(async () => {
    await sync('refresh');
  }, [sync]);

  // Un evento rechazado (Flex) cambia lo que el mapa debería mostrar.
  const rejectionSeq = useSyncRejectionStore((s) => s.seq);
  const lastSeq = useRef(rejectionSeq);
  // Un escaneo o una entrega aplicada también: con el mapa ya abierto no hay
  // un nuevo foco que lo dispare.
  const dayChangedSeq = useDriverDayStore((s) => s.seq);
  const lastDaySeq = useRef(dayChangedSeq);
  useEffect(() => {
    if (lastSeq.current === rejectionSeq && lastDaySeq.current === dayChangedSeq) {
      return;
    }
    lastSeq.current = rejectionSeq;
    lastDaySeq.current = dayChangedSeq;
    void sync('refresh');
  }, [rejectionSeq, dayChangedSeq, sync]);

  // El día lo corta el servidor (`ServiceDay::today()`), pero el mapa sólo se
  // releía al cambiar de pestaña: un chofer que deja Paradas abierta y cruza la
  // medianoche seguía viendo la jornada de ayer. Dos disparadores, uno por
  // cada forma de cruzarla — con el teléfono guardado y con el mapa a la vista.
  useFocusEffect(
    useCallback(() => {
      const sub = AppState.addEventListener('change', (next: AppStateStatus) => {
        if (next === 'active') {
          void sync('refresh');
        }
      });
      const t = setInterval(() => {
        if (syncedOnDay.current === localDayKey()) return;
        void sync('refresh');
      }, DAY_CHECK_MS);

      return () => {
        sub.remove();
        clearInterval(t);
      };
    }, [sync]),
  );

  const openHistory = useCallback(() => {
    navigation.navigate('Entregas', { screen: 'DeliveryHistory' });
  }, [navigation]);

  // Los Flex los cierra Mercado Libre por webhook, sin que la app haga nada:
  // mientras quede alguno abierto y la pestaña esté a la vista, se relee cada
  // minuto (mismo ritmo que Entregas).
  const hasOpenFlex = useMemo(
    () => (route?.stops ?? []).some((s) => (s.groupShipments ?? []).some((g) => g.channel.operator === 'mercadolibre_flex' && !g.isFinal)),
    [route],
  );
  useFocusEffect(
    useCallback(() => {
      if (!hasOpenFlex) return undefined;
      const t = setInterval(() => void sync('refresh'), FLEX_POLL_MS);
      return () => clearInterval(t);
    }, [hasOpenFlex, sync]),
  );

  const emptyPadding = { paddingTop: insets.top + theme.spacing.xxl };

  if (loading && route === null) {
    return (
      <View style={[styles.empty, emptyPadding]}>
        <ActivityIndicator color={theme.colors.primary} />
      </View>
    );
  }

  if (error !== null && route === null) {
    return (
      <View style={[styles.empty, emptyPadding]}>
        <Ionicons name="alert-circle-outline" size={48} color={theme.colors.danger} />
        <Text style={styles.emptyTitle}>No pudimos cargar la ruta</Text>
        <Text style={styles.emptySubtitle}>{error}</Text>
        <View style={styles.actions}>
          <Button variant="primary" size="lg" onPress={() => void sync('initial')}>
            Reintentar
          </Button>
        </View>
      </View>
    );
  }

  if (empty || route === null || route.stops.length === 0) {
    // "Sin envíos asignados" después de haber cerrado el día es la misma
    // pantalla que ve quien nunca tuvo nada, y no dice qué pasó con los bultos
    // que no salieron. Finalizada, la pantalla lo cuenta.
    const finished = workday?.isFinished === true;
    return (
      <View style={[styles.empty, emptyPadding]}>
        <Ionicons
          name={finished ? 'checkmark-done-outline' : 'map-outline'}
          size={48}
          color={finished ? theme.colors.primary : theme.colors.muted}
        />
        <Text style={styles.emptyTitle}>{finished ? 'Jornada finalizada' : 'Sin envíos asignados'}</Text>
        <Text style={styles.emptySubtitle}>
          {finished
            ? deferredCount > 0
              ? `Ya cerraste el día. ${deferredCount === 1 ? 'Queda 1 paquete que no salió' : `Quedan ${deferredCount} paquetes que no salieron`} y vuelve${deferredCount === 1 ? '' : 'n'} a tu próxima jornada.`
              : 'Ya cerraste el día. No te quedó nada pendiente.'
            : 'Cuando tengas envíos asignados vas a ver todas tus paradas en el mapa.'}
        </Text>
        {/*
          El mapa vacío no puede ser la única señal de que el día se registró:
          así leído, "cerraste el día" y doce paradas desaparecidas es lo mismo
          que un día que nunca existió. El contador lo dice y el botón lo prueba.
        */}
        {finished && archivedCount > 0 ? (
          <Text style={styles.emptySubtitle}>
            {archivedCount === 1
              ? 'La parada de hoy ya está en tu historial.'
              : `Las ${archivedCount} paradas de hoy ya están en tu historial.`}
          </Text>
        ) : null}
        <View style={styles.actions}>
          {finished && archivedCount > 0 ? (
            <Button variant="primary" size="lg" onPress={openHistory}>
              Ver historial
            </Button>
          ) : null}
          <Button variant="outline" size="lg" onPress={() => void sync('initial')}>
            Actualizar
          </Button>
        </View>
      </View>
    );
  }

  // Sin MapLibre nativo (Expo Go, web) no hay mapa que dibujar, pero el resto
  // de la app tiene que seguir abriéndose: se avisa qué falta y por qué.
  if (!NATIVE_MAP_AVAILABLE) {
    return (
      <View style={[styles.empty, emptyPadding]}>
        <Ionicons name="map-outline" size={48} color={theme.colors.muted} />
        <Text style={styles.emptyTitle}>El mapa necesita una build nativa</Text>
        <Text style={styles.emptySubtitle}>
          MapLibre es código nativo y no está incluido en Expo Go. Abrí la app desde una build de
          desarrollo o el APK para ver tus paradas en el mapa.
        </Text>
      </View>
    );
  }

  return (
    <Suspense
      fallback={
        <View style={[styles.empty, emptyPadding]}>
          <ActivityIndicator color={theme.colors.primary} />
        </View>
      }
    >
      <InternalRouteContent
        route={route}
        workdayFinished={workday?.isFinished === true}
        archivedCount={archivedCount}
        onRefresh={onRefresh}
        hasInternalRoute={hasInternalRoute}
        totals={totals}
      />
    </Suspense>
  );
}

function isNoShipmentsError(e: unknown): boolean {
  return axios.isAxiosError(e) && e.response?.status === 422;
}

function messageForSyncError(e: unknown): string {
  if (axios.isAxiosError(e)) {
    if (e.response?.status === 401) {
      return 'Sesión expirada o no válida. Volvé a iniciar sesión.';
    }
    const m = e.response?.data?.message;
    if (typeof m === 'string' && m.trim() !== '') {
      return m;
    }
  }
  return 'No se pudo cargar la ruta.';
}

function createStyles(t: AppTheme) {
  const { colors, spacing, typography } = t;
  return StyleSheet.create({
    empty: {
      flex: 1,
      backgroundColor: colors.background,
      alignItems: 'center',
      justifyContent: 'center',
      padding: spacing.xxl,
      gap: spacing.md,
    },
    emptyTitle: {
      ...typography.subtitle,
      color: colors.text,
      textAlign: 'center',
    },
    emptySubtitle: {
      ...typography.body,
      color: colors.muted,
      textAlign: 'center',
    },
    actions: {
      width: '100%',
      maxWidth: 320,
      gap: spacing.sm,
      marginTop: spacing.md,
    },
  });
}

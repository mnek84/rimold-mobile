import { useFocusEffect } from '@react-navigation/native';
import type { NativeStackScreenProps } from '@react-navigation/native-stack';
import axios from 'axios';
import * as Location from 'expo-location';
import { useCallback, useEffect, useMemo, useState } from 'react';
import { Alert, ScrollView, StyleSheet, Text, View } from 'react-native';

import { Button, Card, ScreenContainer, StatusBadge } from '@components/ui';
import type { ColectaStackParamList } from '@navigation/colectaStackTypes';
import { useTheme, type AppTheme } from '@theme';

import { ContextualActionButton } from '../components/ContextualActionButton';
import { IncidentReportSheet } from '../components/IncidentReportSheet';
import { formatShortDate, formatTimeRange } from '../lib/formatSchedule';
import {
  useArriveAtStop,
  useCompletePickupOrder,
  useCompleteStop,
  usePickupOrder,
  useReportPickupIncident,
  useSkipStop,
  useStartPickupOrder,
  useStartScanningStop,
} from '../hooks/usePickupOrders';
import { usePickupOrderRealtime } from '../hooks/usePickupOrderRealtime';
import type { IncidentPhase } from '../types';
import { labelForAction, nextAction } from '../lib/contextualAction';
import {
  PICKUP_ORDER_STATUS_LABEL,
  PICKUP_STOP_STATUS_LABEL,
} from '../lib/pickupOrderStatus';
import {
  PICKUP_ORDER_STATUS_PRESENTATION,
  PICKUP_STOP_STATUS_PRESENTATION,
} from '../lib/pickupStatusTone';
import { usePickupCancelledStore } from '../store/pickupCancelledStore';
import { usePickupOrderActiveStore } from '../store/pickupOrderActiveStore';

import { useColectaSessionStore } from '@modules/colecta/colectaSessionStore';

type Props = NativeStackScreenProps<ColectaStackParamList, 'PickupOrderInProgress'>;

async function getCurrentPosition(): Promise<{ lat: number; lng: number } | null> {
  try {
    const perm = await Location.getForegroundPermissionsAsync();
    if (!perm.granted) return null;
    const pos = await Location.getLastKnownPositionAsync();
    if (!pos) {
      const current = await Location.getCurrentPositionAsync({});
      return { lat: current.coords.latitude, lng: current.coords.longitude };
    }
    return { lat: pos.coords.latitude, lng: pos.coords.longitude };
  } catch {
    return null;
  }
}

export function PickupOrderInProgressScreen({ route, navigation }: Props) {
  const { orderId } = route.params;
  const theme = useTheme();
  const styles = useMemo(() => createStyles(theme), [theme]);

  const query = usePickupOrder(orderId);
  usePickupOrderRealtime(orderId);
  const setActive = usePickupOrderActiveStore((s) => s.setActiveOrder);

  const startOrder = useStartPickupOrder();
  const arriveAt = useArriveAtStop();
  const startScanning = useStartScanningStop();
  const completeStop = useCompleteStop();
  const completeOrder = useCompletePickupOrder();
  const skipStopMut = useSkipStop();
  const reportIncidentMut = useReportPickupIncident();

  const [busy, setBusy] = useState(false);
  const [incidentOpen, setIncidentOpen] = useState(false);

  const order = query.data;

  useEffect(() => {
    if (
      order &&
      (order.status === 'in_progress' || order.status === 'returning_to_warehouse')
    ) {
      setActive(order.id);
    } else if (
      order &&
      (order.status === 'completed' ||
        order.status === 'cancelled' ||
        order.status === 'rejected')
    ) {
      setActive(null);
    }
  }, [order, setActive]);

  // El panel canceló la colecta: no hay nada que operar acá. El aviso lo da el
  // modal bloqueante global (push o Reverb); se anuncia también desde acá por
  // si el chofer abrió la pantalla sin haber recibido ninguno de los dos.
  useEffect(() => {
    if (order == null || order.status !== 'cancelled') return;
    usePickupCancelledStore.getState().announce({
      orderId: order.id,
      reason: order.cancel_reason,
      wasOnTheRoad: order.started_at != null,
    });
    navigation.replace('PickupOrdersList');
  }, [order, navigation]);

  // Refetch al volver a esta pantalla (ej: al cerrar el scanner tras finalizar
  // la colecta de un stop). Sin esto la data cacheada mostraba "Continuar
  // escaneando" incluso cuando el backend ya marcó el stop como Completed.
  useFocusEffect(
    useCallback(() => {
      void query.refetch();
    }, [query]),
  );

  const action = useMemo(
    () => (order ? nextAction(order) : { kind: 'none' as const }),
    [order],
  );

  const activeStop = useMemo(
    () =>
      order?.stops.find(
        (s) => s.status === 'en_route' || s.status === 'arrived' || s.status === 'scanning',
      ) ?? null,
    [order?.stops],
  );

  const defaultIncidentPhase: IncidentPhase = useMemo(() => {
    if (!order) return 'other';
    if (order.status === 'returning_to_warehouse') return 'returning';
    if (activeStop?.status === 'arrived' || activeStop?.status === 'scanning') return 'at_client';
    if (activeStop?.status === 'en_route') return 'in_transit';
    return 'other';
  }, [order, activeStop?.status]);

  if (query.isLoading || !order) {
    return (
      <ScreenContainer>
        <Text style={styles.loading}>Cargando…</Text>
      </ScreenContainer>
    );
  }

  async function handleAction() {
    if (!order) return;
    setBusy(true);
    try {
      switch (action.kind) {
        case 'start-order':
          await startOrder.mutateAsync(order.id);
          break;
        case 'arrive-stop': {
          const pos = await getCurrentPosition();
          await arriveAt.mutateAsync({
            orderId: order.id,
            stopId: action.stop.id,
            lat: pos?.lat,
            lng: pos?.lng,
          });
          break;
        }
        case 'start-scanning': {
          const stopFresh = await startScanning.mutateAsync({
            orderId: order.id,
            stopId: action.stop.id,
          });
          if (stopFresh.collection_id) {
            // Preparar el session store para el scan (backend ya emitió COLLECTION_STARTED).
            useColectaSessionStore.getState().initFromPickup({
              collectionId: stopFresh.collection_id,
              clientId: action.stop.warehouse?.business_id ?? '',
              clientName: order.business?.name ?? '',
              warehouseId: stopFresh.warehouse_id,
              warehouseName: action.stop.warehouse?.name ?? '',
              pickupContext: { orderId: order.id, stopId: stopFresh.id },
            });
            navigation.navigate('ColectaScan', {
              clientId: action.stop.warehouse?.business_id ?? '',
              clientName: order.business?.name ?? '',
              warehouseId: stopFresh.warehouse_id,
              warehouseName: action.stop.warehouse?.name ?? '',
            });
          }
          break;
        }
        case 'complete-stop':
          await completeStop.mutateAsync({ orderId: order.id, stopId: action.stop.id });
          break;
        case 'complete-order': {
          // El backend verifica que la posición GPS del chofer esté dentro del
          // radio del crossdocking. Si el GPS falla, mandamos coords null y el
          // cierre queda a criterio del admin (fallback), pero el flujo normal
          // requiere la ubicación real.
          const pos = await getCurrentPosition();
          await completeOrder.mutateAsync({
            orderId: order.id,
            lat: pos?.lat,
            lng: pos?.lng,
          });
          Alert.alert('¡Terminaste!', 'La colecta quedó completada.', [
            { text: 'OK', onPress: () => navigation.replace('PickupOrdersList') },
          ]);
          break;
        }
        case 'none':
          break;
      }
    } catch (e) {
      const apiMsg =
        axios.isAxiosError(e) && typeof e.response?.data?.message === 'string'
          ? e.response.data.message
          : e instanceof Error
            ? e.message
            : 'No se pudo completar la acción.';

      // Errores del cierre del cross traducidos a mensajes UX-friendly.
      if (apiMsg.startsWith('too_far_from_crossdocking:')) {
        Alert.alert(
          'Estás lejos del depósito',
          apiMsg.replace('too_far_from_crossdocking:', '').trim(),
        );
      } else if (apiMsg.startsWith('no_completed_stops:')) {
        Alert.alert(
          'No podés cerrar todavía',
          'La colecta no tiene ninguna parada terminada. Volvé a las paradas.',
        );
      } else {
        Alert.alert('Error', apiMsg);
      }
    } finally {
      setBusy(false);
    }
  }

  function handleSkipStop() {
    if (action.kind !== 'arrive-stop' && action.kind !== 'start-scanning') return;
    Alert.alert('Omitir parada', '¿Por qué omitís esta parada?', [
      { text: 'Cancelar', style: 'cancel' },
      {
        text: 'Cliente cerrado',
        onPress: () => void confirmSkip('Cliente cerrado'),
      },
      {
        text: 'Otro motivo',
        onPress: () => void confirmSkip('Otro'),
      },
    ]);
  }

  async function confirmSkip(reason: string) {
    if (action.kind !== 'arrive-stop' && action.kind !== 'start-scanning') return;
    try {
      await skipStopMut.mutateAsync({
        orderId: order!.id,
        stopId: action.stop.id,
        reason,
      });
    } catch (e) {
      const msg = e instanceof Error ? e.message : 'No se pudo omitir la parada.';
      Alert.alert('Error', msg);
    }
  }

  const canSkip = action.kind === 'arrive-stop' || action.kind === 'start-scanning';
  // Cuando el stop está en Scanning la acción natural es reanudar el scan,
  // no cerrar la parada. Invertimos: primary = continuar, secondary = terminar.
  // Esto es crítico si la app crasheó / se reinició — al reabrir, el botón
  // grande sigue siendo "Continuar escaneando" y no cierra la colecta por error.
  const isResumingScan = action.kind === 'complete-stop';

  function openScanFromStop(stop: NonNullable<typeof activeStop>) {
    if (!stop.collection_id) {
      Alert.alert(
        'Escaneo no disponible',
        'La colecta de esta parada no arrancó. Apretá "Empezar escaneo" para iniciarla.',
      );
      return;
    }
    useColectaSessionStore.getState().initFromPickup({
      collectionId: stop.collection_id,
      clientId: stop.warehouse?.business_id ?? '',
      clientName: order!.business?.name ?? '',
      warehouseId: stop.warehouse_id,
      warehouseName: stop.warehouse?.name ?? '',
      pickupContext: { orderId: order!.id, stopId: stop.id },
    });
    navigation.navigate('ColectaScan', {
      clientId: stop.warehouse?.business_id ?? '',
      clientName: order!.business?.name ?? '',
      warehouseId: stop.warehouse_id,
      warehouseName: stop.warehouse?.name ?? '',
    });
  }

  function handleReopenScan() {
    if (action.kind !== 'complete-stop') return;
    openScanFromStop(action.stop);
  }

  async function handleCompleteStopFromResumeState() {
    if (action.kind !== 'complete-stop') return;
    setBusy(true);
    try {
      await completeStop.mutateAsync({ orderId: order!.id, stopId: action.stop.id });
    } catch (e) {
      const msg = e instanceof Error ? e.message : 'No se pudo terminar la parada.';
      Alert.alert('Error', msg);
    } finally {
      setBusy(false);
    }
  }

  const primaryLabel = isResumingScan
    ? 'Continuar escaneando'
    : labelForAction(action, order);
  const primaryOnPress = isResumingScan ? handleReopenScan : handleAction;

  const secondaryLabel = isResumingScan
    ? 'Terminar parada'
    : canSkip
      ? 'Omitir esta parada'
      : undefined;
  const secondaryOnPress = isResumingScan
    ? handleCompleteStopFromResumeState
    : canSkip
      ? handleSkipStop
      : undefined;

  return (
    <ScreenContainer>
      <ScrollView contentContainerStyle={styles.scrollContent}>
        <Card style={styles.headerCard}>
          <StatusBadge
            label={PICKUP_ORDER_STATUS_LABEL[order.status]}
            tone={PICKUP_ORDER_STATUS_PRESENTATION[order.status].tone}
            icon={PICKUP_ORDER_STATUS_PRESENTATION[order.status].icon}
            style={styles.badge}
          />
          <Text style={styles.timeHero}>
            {formatTimeRange(order.scheduled_time_from, order.scheduled_time_to) || '—'}
          </Text>
          <Text style={styles.dateLabel}>{formatShortDate(order.scheduled_date)}</Text>
          <Text style={styles.muted}>
            Destino: {order.crossdocking_location?.name ?? '—'}
          </Text>
        </Card>

        <Text style={styles.sectionTitle}>Paradas</Text>
        {order.stops.map((stop) => {
          const active = stop.status === 'en_route' || stop.status === 'arrived' || stop.status === 'scanning';
          return (
            <Card
              key={stop.id}
              style={[
                styles.stopCard,
                active ? styles.stopCardActive : undefined,
              ]}
            >
              <View style={styles.rowBetween}>
                <View style={styles.flex}>
                  <Text style={styles.stopTitle}>
                    {stop.sequence}. {stop.warehouse?.name ?? '—'}
                  </Text>
                  {stop.warehouse?.address ? (
                    <Text style={styles.stopAddress}>{stop.warehouse.address}</Text>
                  ) : null}
                  <StatusBadge
                    size="sm"
                    label={PICKUP_STOP_STATUS_LABEL[stop.status]}
                    tone={PICKUP_STOP_STATUS_PRESENTATION[stop.status].tone}
                    icon={PICKUP_STOP_STATUS_PRESENTATION[stop.status].icon}
                    style={styles.stopBadge}
                  />
                </View>
              </View>
            </Card>
          );
        })}
      </ScrollView>

      <View style={styles.incidentBar}>
        <Button
          variant="secondary"
          icon="alert-circle-outline"
          onPress={() => setIncidentOpen(true)}
        >
          Informar novedad
        </Button>
      </View>

      <ContextualActionButton
        action={action}
        label={primaryLabel}
        loading={busy}
        onPress={primaryOnPress}
        secondaryLabel={secondaryLabel}
        onSecondaryPress={secondaryOnPress}
      />

      <IncidentReportSheet
        visible={incidentOpen}
        defaultPhase={defaultIncidentPhase}
        onClose={() => setIncidentOpen(false)}
        onSubmit={async ({ phase, kind, description }) => {
          try {
            await reportIncidentMut.mutateAsync({
              orderId: order.id,
              phase,
              kind,
              description,
              pickupStopId: activeStop?.id ?? null,
            });
            Alert.alert('Novedad enviada', 'El depósito ya la ve.');
            setIncidentOpen(false);
          } catch (e) {
            const msg = e instanceof Error ? e.message : 'No se pudo reportar la novedad.';
            Alert.alert('Error', msg);
          }
        }}
      />
    </ScreenContainer>
  );
}

function createStyles(theme: AppTheme) {
  const { colors, spacing, typography } = theme;
  return StyleSheet.create({
    loading: { ...typography.body, color: colors.muted, padding: spacing.lg },
    scrollContent: { padding: spacing.lg },
    headerCard: { marginBottom: spacing.md },
    flex: { flex: 1 },
    badge: { marginBottom: spacing.sm },
    title: { ...typography.subtitle, fontWeight: '700', color: colors.text },
    timeHero: {
      ...typography.display,
      color: colors.text,
      letterSpacing: -0.5,
      fontVariant: ['tabular-nums'],
    },
    dateLabel: {
      ...typography.body,
      color: colors.muted,
      marginTop: spacing.xs,
      fontWeight: '500',
    },
    muted: { ...typography.caption, color: colors.muted, marginTop: spacing.xs },
    sectionTitle: {
      ...typography.captionStrong,
      fontWeight: '700',
      color: colors.text,
      marginTop: spacing.sm,
      marginBottom: spacing.sm,
    },
    stopCard: { marginBottom: spacing.sm },
    stopCardActive: { borderColor: colors.primary, borderWidth: 2 },
    stopTitle: { ...typography.bodyStrong, color: colors.text },
    stopAddress: { ...typography.caption, color: colors.muted, marginTop: spacing.xxs },
    stopBadge: { marginTop: spacing.sm },
    rowBetween: { flexDirection: 'row', alignItems: 'center', gap: spacing.md },
    incidentBar: {
      paddingHorizontal: spacing.lg,
      paddingTop: spacing.sm,
      alignItems: 'flex-end',
    },
  });
}

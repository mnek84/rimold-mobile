import { Ionicons } from '@expo/vector-icons';
import type { NativeStackScreenProps } from '@react-navigation/native-stack';
import { useQueryClient } from '@tanstack/react-query';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ActivityIndicator,
  Alert,
  Pressable,
  StyleSheet,
  Text,
  Vibration,
  View,
  type ListRenderItem,
} from 'react-native';
import Animated, {
  useAnimatedStyle,
  useSharedValue,
  withSequence,
  withTiming,
} from 'react-native-reanimated';

import { Button, ScreenContainer } from '@components/ui';
import { PackageProgress } from '@components/PackageProgress';
import { QrScanner } from '@components/QrScanner';
import {
  ScannedItemsSheet,
  SCANNER_MAX_HEIGHT,
  SCANNER_MIN_HEIGHT,
  type ScannedItemsSheetHandle,
} from '@components/ScannedItemsSheet';
import { playScanFeedback, prepareScanAudio } from '@core/feedback/scanFeedback';
import { parseQrPayload } from '@core/scanner/parseQrPayload';
import { EventType } from '@core/sync/eventTypes';
import { enqueueEvent, scheduleProcessQueueIfOnline } from '@core/sync/syncEngine';
import { useIsOnline } from '@core/sync/useIsOnline';
import {
  validateColectaScan,
  type ColectaScanInvalidReason,
} from '@modules/colecta/api/colectaScan';
import { useColectaSelectionStore } from '@modules/colecta/colectaSelectionStore';
import {
  colectaItemKey,
  type ColectaScanSource,
  type ColectaSessionItem,
  useColectaSessionStore,
} from '@modules/colecta/colectaSessionStore';
import { completeStop as completePickupStopApi } from '@modules/pickups/api/pickupOrders';
import { pickupOrderKeys } from '@modules/pickups/hooks/usePickupOrders';
import { usePickupCancelledStore } from '@modules/pickups/store/pickupCancelledStore';
import type { ColectaStackParamList } from '@navigation/colectaStackTypes';
import { useTheme, type AppTheme } from '@theme';
import { useAuthStore } from '@store/useAuthStore';

type Props = NativeStackScreenProps<ColectaStackParamList, 'ColectaScan'>;

/**
 * Muestra el tracking ID de forma legible para el chofer.
 * Oculta UUIDs/strings largos mostrando solo lo relevante.
 */
function scanSourceFromParse(raw: string): ColectaScanSource {
  const p = parseQrPayload(raw.trim());
  if (p.type === 'mercadolibre') return 'flex';
  if (p.type === 'internal') return 'interno';
  return 'externo';
}

type ScanError = {
  message: string;
  reason: ColectaScanInvalidReason;
};

function describeInvalidReason(
  reason: ColectaScanInvalidReason,
  details: { currentStatus?: string; mlSenderId?: number; source?: ColectaScanSource },
): string {
  switch (reason) {
    case 'not_found':
      // Con una etiqueta de ML el chofer necesita saber que el número no aparece en ML,
      // no un "no existe" genérico que suena a código mal leído.
      return details.source === 'flex'
        ? 'No encontramos un envío de Mercado Libre asociado a este número.'
        : 'El paquete no existe.';
    case 'wrong_business':
      return 'Este paquete pertenece a otro cliente.';
    case 'already_collected':
      // El bulto ya figura en OTRA colecta. Decirle "estado no válido" lo
      // mandaría a buscar una falla del sistema; lo que pasa es que ese
      // paquete ya se levantó.
      return 'Este paquete ya fue colectado en otra colecta.';
    case 'invalid_status':
      return details.currentStatus !== undefined && details.currentStatus !== ''
        ? `Estado no válido para colecta (${details.currentStatus}).`
        : 'Estado no válido para colecta.';
    case 'sender_not_authorized':
      return details.mlSenderId !== undefined
        ? `Sender ML ${details.mlSenderId} no autorizado para este depósito.`
        : 'Sender ML no autorizado para este depósito.';
    case 'ml_unavailable':
      return 'No pudimos validar con Mercado Libre. Reintentá en unos segundos.';
    case 'collection_cancelled':
      // No es el paquete: el panel dio de baja la colecta entera mientras el
      // chofer tenía el scanner abierto.
      return 'El panel canceló esta colecta. No sigas escaneando.';
    case 'network':
      return 'Sin conexión. Reintentá cuando vuelvas a tener red.';
  }
}

function formatTrackingDisplay(trackingId: string): string {
  if (trackingId.startsWith('TRK_')) {
    return '#' + trackingId.slice(4, 14).toUpperCase();
  }
  if (trackingId.length > 16) {
    return trackingId.slice(0, 13).toUpperCase() + '…';
  }
  return trackingId.toUpperCase();
}

/** Alto estimado de la hoja asomada, hasta que mide el suyo en el primer layout. */
const DEFAULT_SHEET_PEEK = 130;
const CORNER_SIZE = 22;
const CORNER_THICKNESS = 3;

export function ColectaScanScreen({ navigation, route }: Props) {
  const theme = useTheme();
  const styles = useMemo(() => createStyles(theme), [theme]);
  const queryClient = useQueryClient();

  const clientId = route.params?.clientId ?? '';
  const clientName = route.params?.clientName ?? '';
  const warehouseId = route.params?.warehouseId ?? '';
  const warehouseName = route.params?.warehouseName ?? '';

  const authUser = useAuthStore((s) => s.user);

  const setColectaSelection = useColectaSelectionStore((s) => s.setSelection);
  const clearColectaSelection = useColectaSelectionStore((s) => s.clearSelection);

  const collectionId = useColectaSessionStore((s) => s.collectionId);
  const items = useColectaSessionStore((s) => s.items);
  const sessionClientId = useColectaSessionStore((s) => s.clientId);
  const sessionWarehouseId = useColectaSessionStore((s) => s.warehouseId);
  const pickupContext = useColectaSessionStore((s) => s.pickupContext);
  const addScannedItem = useColectaSessionStore((s) => s.addScannedItem);
  const removeScannedItem = useColectaSessionStore((s) => s.removeScannedItem);

  /**
   * Progreso del envío del último bulto escaneado: lo que le dice al operador
   * cuántos bultos de ESE envío lleva y cuáles le faltan.
   */
  const lastShipmentProgress = useMemo(() => {
    const last = items[items.length - 1];
    if (last == null || last.packageTotal == null || last.packageTotal <= 1) {
      return null;
    }
    const sameShipment = items.filter((i) => i.trackingId === last.trackingId);
    return {
      trackingId: last.trackingId,
      total: last.packageTotal,
      scannedIndexes: sameShipment
        .map((i) => i.packageIndex)
        .filter((i): i is number => typeof i === 'number'),
    };
  }, [items]);
  const markCollectionStartedEmitted = useColectaSessionStore((s) => s.markCollectionStartedEmitted);
  const clearColectaSession = useColectaSessionStore((s) => s.clearSession);

  const isOnline = useIsOnline();

  /**
   * El panel canceló la colecta mientras el scanner estaba abierto. Lo sabemos
   * por el push, por Reverb o porque el propio backend rechazó un escaneo.
   */
  const orderCancelled = usePickupCancelledStore((s) =>
    pickupContext === null ? false : s.cancelledOrderIds.includes(pickupContext.orderId),
  );

  const [storeHydrated, setStoreHydrated] = useState(
    () => useColectaSessionStore.persist.hasHydrated(),
  );
  const [lastScanned, setLastScanned] = useState<{
    trackingId: string;
    source: ColectaScanSource;
    /** El código era válido pero ese bulto ya estaba en la lista. */
    duplicate: boolean;
  } | null>(null);
  const [scanError, setScanError] = useState<ScanError | null>(null);
  const [sheetPeekHeight, setSheetPeekHeight] = useState(DEFAULT_SHEET_PEEK);
  const sheetRef = useRef<ScannedItemsSheetHandle>(null);
  const [isValidating, setIsValidating] = useState<boolean>(false);
  const lastScannedTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const scanErrorTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  /** Locks the scanner while a backend validation is in flight (prevents double-scan races). */
  const validatingRef = useRef<boolean>(false);
  // ── Animaciones ────────────────────────────────────────────────────────
  // Flash verde sobre el scanner cuando se escanea exitosamente.
  // El rebote del contador lo hace la hoja: el contador vive en su agarre.
  const scanFlashOpacity = useSharedValue(0);

  const scanFlashStyle = useAnimatedStyle(() => ({ opacity: scanFlashOpacity.value }));

  // Configurar audio mode una sola vez al montar
  useEffect(() => {
    prepareScanAudio();
    return () => {
      if (lastScannedTimerRef.current !== null) clearTimeout(lastScannedTimerRef.current);
      if (scanErrorTimerRef.current !== null) clearTimeout(scanErrorTimerRef.current);
    };
  }, []);

  useEffect(() => {
    if (useColectaSessionStore.persist.hasHydrated()) return;
    const unsub = useColectaSessionStore.persist.onFinishHydration(() => setStoreHydrated(true));
    return unsub;
  }, []);

  /**
   * Claves ya encoladas en esta sesión, con la MISMA clave con que se consulta
   * al deduplicar: el código del bulto cuando el escaneo lo identifica. Armarlo
   * por tracking dejaba el guard inservible apenas un envío traía más de un
   * bulto, porque nunca coincidía con la clave que se busca.
   */
  const enqueuedKeysRef = useRef<Set<string>>(new Set());

  useEffect(() => {
    enqueuedKeysRef.current = new Set(items.map((i) => colectaItemKey(i)));
  }, [collectionId, items]);

  useEffect(() => {
    if (!storeHydrated) return;

    // En el flujo de pickup el clientId puede venir vacío (warehouse sin
    // business_id asociado) y la sesión ya fue inicializada por initFromPickup
    // antes de navegar. No hay que redirigir a ClientSelection: esa pantalla
    // pertenece al flujo manual legacy.
    const isPickupFlow = pickupContext !== null;

    if (!isPickupFlow && (clientId === '' || warehouseId === '')) {
      clearColectaSelection();
      navigation.replace('ClientSelection');
      return;
    }
    if (
      !isPickupFlow &&
      (collectionId == null ||
        sessionClientId !== clientId ||
        sessionWarehouseId !== warehouseId)
    ) {
      clearColectaSession();
      clearColectaSelection();
      navigation.replace('ClientSelection');
      return;
    }

    if (clientId !== '' || warehouseId !== '') {
      setColectaSelection({ clientId, clientName, warehouseId, warehouseName });
    }
  }, [
    clientId,
    clientName,
    warehouseId,
    warehouseName,
    collectionId,
    sessionClientId,
    sessionWarehouseId,
    pickupContext,
    clearColectaSession,
    clearColectaSelection,
    navigation,
    setColectaSelection,
    storeHydrated,
  ]);

  /** Feedback multisensorial al escanear exitosamente: vibración + flash verde + rebote contador. */
  const triggerScanFeedback = useCallback(
    (trackingId: string, source: ColectaScanSource) => {
      playScanFeedback('success');

      // Flash verde sobre la cámara
      scanFlashOpacity.value = withSequence(
        withTiming(1, { duration: 60 }),
        withTiming(0, { duration: 380 }),
      );

      // Último escaneo visible por 3 segundos
      if (lastScannedTimerRef.current !== null) clearTimeout(lastScannedTimerRef.current);
      setLastScanned({ trackingId, source, duplicate: false });
      lastScannedTimerRef.current = setTimeout(() => setLastScanned(null), 3000);
    },
    [scanFlashOpacity],
  );

  /**
   * El bulto ya estaba en la lista: ni flash verde ni rebote del contador.
   *
   * Esas dos animaciones significan "entró uno más", y el contador no se mueve.
   * Repetirlas en un re-escaneo es indistinguible de un alta que no se contó —
   * que es exactamente como se leía el duplicado desde la calle.
   */
  const triggerDuplicateFeedback = useCallback(
    (trackingId: string, source: ColectaScanSource) => {
      playScanFeedback('duplicate');

      if (lastScannedTimerRef.current !== null) clearTimeout(lastScannedTimerRef.current);
      setLastScanned({ trackingId, source, duplicate: true });
      lastScannedTimerRef.current = setTimeout(() => setLastScanned(null), 3000);
    },
    [],
  );

  const triggerScanError = useCallback((error: ScanError) => {
    playScanFeedback('error');
    if (scanErrorTimerRef.current !== null) clearTimeout(scanErrorTimerRef.current);
    setScanError(error);
    setLastScanned(null);
    // Unico caso en que la hoja se mueve sola: desplegada taparia el banner
    // rojo, y un rechazo que nadie ve es un paquete que se queda en el local.
    sheetRef.current?.snapTo('peek');
    scanErrorTimerRef.current = setTimeout(() => setScanError(null), 4500);
  }, []);

  const onScan = useCallback(
    (raw: string) => {
      if (validatingRef.current) return;

      if (orderCancelled) {
        triggerScanError({
          reason: 'collection_cancelled',
          message: describeInvalidReason('collection_cancelled', {}),
        });
        return;
      }

      // Guard con feedback: si falta contexto (sesión no inicializada, warehouse
      // sin business_id en pickup flow con datos legacy), avisamos en vez de
      // ignorar el escaneo en silencio.
      if (collectionId == null) {
        console.warn('[colecta-scan] onScan sin collectionId; abortando');
        triggerScanError({
          reason: 'not_found',
          message: 'La colecta no está iniciada. Volvé y apretá "Empezar escaneo".',
        });
        return;
      }
      if (warehouseId === '') {
        console.warn('[colecta-scan] onScan sin warehouseId; abortando');
        triggerScanError({
          reason: 'not_found',
          message: 'Falta el depósito del cliente. Volvé y reintentá.',
        });
        return;
      }
      if (clientId === '') {
        console.warn(
          '[colecta-scan] onScan sin clientId (business_id); abortando. warehouseId=',
          warehouseId,
        );
        triggerScanError({
          reason: 'not_found',
          message:
            'Este depósito no tiene cliente asociado. Contactá al admin para configurarlo.',
        });
        return;
      }

      if (!isOnline) {
        triggerScanError({
          reason: 'network',
          message: describeInvalidReason('network', {}),
        });
        return;
      }
      const trimmed = raw.trim();
      if (trimmed === '') return;

      validatingRef.current = true;
      setIsValidating(true);
      void (async () => {
        try {
          const result = await validateColectaScan({
            raw: trimmed,
            collectionId,
            businessId: clientId,
            warehouseId,
          });

          const scanSource = scanSourceFromParse(trimmed);

          if (!result.valid) {
            // El backend es la red por si el aviso no llegó (sin señal, app en
            // background): a partir de acá la pantalla se bloquea sola.
            if (result.reason === 'collection_cancelled' && pickupContext !== null) {
              usePickupCancelledStore.getState().announce({
                orderId: pickupContext.orderId,
                reason: null,
                wasOnTheRoad: true,
              });
            }
            triggerScanError({
              reason: result.reason,
              message: describeInvalidReason(result.reason, {
                currentStatus: result.currentStatus,
                mlSenderId: result.mlSenderId,
                source: scanSource,
              }),
            });
            return;
          }

          const trackingId = result.trackingId;
          const source = scanSource;
          const scannedPackage = result.package;

          // Los N bultos de un envío comparten tracking: deduplicar por tracking
          // descartaría el bulto 2 como repetido del 1. La clave es el bulto.
          const dedupeKey = scannedPackage?.code ?? trackingId;

          const already = useColectaSessionStore
            .getState()
            .items.some((i) => colectaItemKey(i) === dedupeKey);
          if (already || enqueuedKeysRef.current.has(dedupeKey)) {
            triggerDuplicateFeedback(trackingId, source);
            return;
          }
          enqueuedKeysRef.current.add(dedupeKey);

          const sess = useColectaSessionStore.getState();
          if (!sess.collectionStartedEmitted) {
            await enqueueEvent({
              type: EventType.COLLECTION_STARTED,
              payload: {
                collectionId,
                businessId: clientId,
                warehouseId,
                businessName: clientName,
                warehouseName,
                ...(authUser?.id ? { driverUserId: authUser.id } : {}),
                ...(authUser?.name?.trim() ? { driverName: authUser.name.trim() } : {}),
              },
            });
            markCollectionStartedEmitted();
          }
          addScannedItem(
            trackingId,
            source,
            scannedPackage != null
              ? {
                  code: scannedPackage.code,
                  index: scannedPackage.sequence,
                  total: scannedPackage.totalPackages,
                }
              : null,
          );
          triggerScanFeedback(trackingId, source);
          if (scanErrorTimerRef.current !== null) clearTimeout(scanErrorTimerRef.current);
          setScanError(null);
          await enqueueEvent({
            type: EventType.COLLECTION_ITEM_ADDED,
            // `packageCode` identifica el bulto colectado; el backend lo prioriza
            // sobre `trackingId`, que queda como fallback para builds anteriores.
            payload: {
              collectionId,
              trackingId,
              raw: trimmed,
              ...(scannedPackage != null ? { packageCode: scannedPackage.code } : {}),
            },
          });
          scheduleProcessQueueIfOnline();
        } finally {
          validatingRef.current = false;
          setIsValidating(false);
        }
      })();
    },
    [
      clientId,
      warehouseId,
      collectionId,
      clientName,
      warehouseName,
      isOnline,
      addScannedItem,
      triggerScanFeedback,
      triggerDuplicateFeedback,
      triggerScanError,
      markCollectionStartedEmitted,
      orderCancelled,
      pickupContext,
      authUser?.id,
      authUser?.name,
    ],
  );

  const onRemoveItem = useCallback(
    (item: ColectaSessionItem) => {
      const trackingId = item.trackingId;
      const key = colectaItemKey(item);
      if (collectionId == null) return;
      if (!isOnline) {
        triggerScanError({
          reason: 'network',
          message: describeInvalidReason('network', {}),
        });
        return;
      }
      Alert.alert(
        'Eliminar paquete',
        '¿Quitar este paquete de la colecta? La operación se sincronizará con el backend.',
        [
          { text: 'Cancelar', style: 'cancel' },
          {
            text: 'Eliminar',
            style: 'destructive',
            onPress: () => {
              void (async () => {
                removeScannedItem(key);
                enqueuedKeysRef.current.delete(key);
                Vibration.vibrate(40);
                await enqueueEvent({
                  type: EventType.COLLECTION_ITEM_REMOVED,
                  payload: {
                    collectionId,
                    trackingId,
                    raw: key,
                    ...(item.packageCode != null ? { packageCode: item.packageCode } : {}),
                  },
                });
                scheduleProcessQueueIfOnline();
              })();
            },
          },
        ],
      );
    },
    [collectionId, isOnline, removeScannedItem, triggerScanError],
  );

  /**
   * Salida de una colecta cancelada. La sesión se limpia sólo si no quedó nada
   * escaneado: tirar bultos que el chofer sí pasó —y que la cola todavía no
   * sincronizó— los borra sin que nadie se entere.
   */
  const onLeaveCancelled = useCallback(() => {
    if (useColectaSessionStore.getState().items.length === 0) {
      clearColectaSession();
      clearColectaSelection();
    }
    navigation.goBack();
  }, [clearColectaSession, clearColectaSelection, navigation]);

  const onFinalize = useCallback(() => {
    if (collectionId == null) return;
    const latest = useColectaSessionStore.getState().items;
    const n = latest.length;
    Alert.alert(
      'Finalizar colecta',
      n === 0
        ? '¿Cerrar la sesión sin paquetes escaneados?'
        : `Se registrarán ${n} paquete(s) y se cerrará la sesión.`,
      [
        { text: 'Cancelar', style: 'cancel' },
        {
          text: 'Finalizar',
          style: 'default',
          onPress: () => {
            void (async () => {
              // La MISMA clave con la que se proyectó cada alta: el código del
              // bulto cuando el escaneo lo identifica. Cerrar con el tracking
              // colapsaba los N bultos de un envío en uno solo y el backend
              // descartaba los demás al reconciliar.
              const ids = useColectaSessionStore.getState().items.map((i) => colectaItemKey(i));
              if (ids.length > 0) {
                await enqueueEvent({
                  type: EventType.COLLECTION_FINISHED,
                  payload: { collectionId, items: ids },
                });
                scheduleProcessQueueIfOnline();
              }
              const pickupCtx = useColectaSessionStore.getState().pickupContext;
              clearColectaSession();
              clearColectaSelection();
              if (pickupCtx) {
                // Nuevo flujo: cerrar el stop y volver al recorrido.
                try {
                  const idempotencyKey = `stop-complete-${pickupCtx.stopId}-${Date.now()}`;
                  await completePickupStopApi(
                    pickupCtx.orderId,
                    pickupCtx.stopId,
                    idempotencyKey,
                  );
                } catch (e) {
                  // Si falla la red, se puede reintentar desde la pantalla de recorrido.
                  console.warn('completePickupStopApi failed', e);
                }
                // Invalidar las queries del pickup order para que la screen
                // anterior se refresque y muestre el stop como Completed
                // (sin esto, el chofer volvía a ver "Continuar escaneando").
                await queryClient.invalidateQueries({
                  queryKey: pickupOrderKeys.detail(pickupCtx.orderId),
                });
                await queryClient.invalidateQueries({
                  queryKey: pickupOrderKeys.list(),
                });
                navigation.goBack();
                return;
              }
              navigation.replace('ClientSelection');
            })();
          },
        },
      ],
    );
  }, [collectionId, clearColectaSession, clearColectaSelection, navigation, queryClient]);

  /*
    Va antes de cualquier return temprano: debajo de ellos seria un hook
    condicional, y al limpiar la sesion en "Finalizar colecta" el render
    siguiente sale por el return de arriba con un hook menos y React tira.
  */
  const renderScannedRow: ListRenderItem<ColectaSessionItem> = useCallback(
    ({ item, index }) => (
      <Pressable
        onLongPress={() => onRemoveItem(item)}
        delayLongPress={450}
        android_ripple={{ color: theme.colors.overlay }}
        style={({ pressed }) => [styles.row, pressed && styles.rowPressed]}
        accessibilityRole="button"
        accessibilityHint="Mantené presionado para quitar este paquete de la colecta"
      >
        <View style={styles.rowBadge}>
          <Text style={styles.rowNum}>{index + 1}</Text>
        </View>
        <Ionicons name="cube" size={16} color={theme.colors.primary} />
        <View style={styles.rowTextWrap}>
          <Text style={styles.rowText} numberOfLines={1}>
            {formatTrackingDisplay(item.trackingId)}
          </Text>
          {item.packageIndex != null && (item.packageTotal ?? 1) > 1 ? (
            <Text style={styles.rowBulto} numberOfLines={1}>
              Bulto {item.packageIndex}/{item.packageTotal}
            </Text>
          ) : null}
        </View>
        {(item.source === 'flex' || item.source === 'interno') && (
          <View
            style={[
              styles.sourcePill,
              item.source === 'flex' ? styles.sourcePillFlex : styles.sourcePillInterno,
            ]}
          >
            <Text
              style={[
                styles.sourcePillText,
                item.source === 'flex' ? styles.sourcePillTextFlex : styles.sourcePillTextInterno,
              ]}
              maxFontSizeMultiplier={1.3}
            >
              {item.source === 'flex' ? 'FLEX' : 'INTERNO'}
            </Text>
          </View>
        )}
        <Ionicons name="ellipsis-vertical" size={14} color={theme.colors.muted} />
      </Pressable>
    ),
    [onRemoveItem, styles, theme.colors.overlay, theme.colors.primary],
  );


  if (!storeHydrated) {
    return (
      <ScreenContainer contentContainerStyle={styles.centered}>
        <ActivityIndicator color={theme.colors.primary} />
        <Text style={styles.muted}>Cargando sesión…</Text>
      </ScreenContainer>
    );
  }

  if (clientId === '' || warehouseId === '' || collectionId == null) return null;

  // Colecta dada de baja desde el panel: la pantalla deja de ser un scanner.
  // Esconder el visor es el punto — mientras esté a la vista, el chofer sigue
  // apuntando a etiquetas y cada beep es un bulto que nadie va a recibir.
  if (orderCancelled) {
    return (
      <ScreenContainer contentContainerStyle={styles.centered}>
        <Ionicons name="close-circle" size={56} color={theme.colors.danger} />
        <Text style={styles.cancelledTitle}>El panel canceló esta colecta</Text>
        <Text style={styles.cancelledBody}>
          No escanees más bultos. Si estás en el cliente, avisá al panel antes de levantar
          nada.
        </Text>
        {items.length > 0 ? (
          <Text style={styles.cancelledBody}>
            Quedaron {items.length} bulto{items.length === 1 ? '' : 's'} escaneado
            {items.length === 1 ? '' : 's'} en el teléfono. Decíselo al panel.
          </Text>
        ) : null}
        <Button variant="primary" size="lg" onPress={onLeaveCancelled}>
          Volver
        </Button>
      </ScreenContainer>
    );
  }

  /*
    "Finalizar colecta" va pegado al agarre de la hoja, no en la columna: con la
    hoja desplegada quedaria tapado, y es la accion con la que termina el
    trabajo. El contador vive ahora en el agarre (lo renderiza la hoja).
  */
  const sheetHeader = (
    <Button variant="primary" size="lg" onPress={onFinalize}>
      Finalizar colecta
    </Button>
  );

  return (
    <ScreenContainer
      contentContainerStyle={styles.screenContent}
      overlay={
        <ScannedItemsSheet
          controlRef={sheetRef}
          title="Escaneados"
          count={items.length}
          countLabel={(n) => (n === 1 ? 'bulto' : 'bultos')}
          data={items}
          keyExtractor={(item, i) => `${colectaItemKey(item)}-${i}`}
          renderItem={renderScannedRow}
          header={sheetHeader}
          onPeekHeightChange={setSheetPeekHeight}
          autoScrollToEnd
          emptyComponent={
            <View style={styles.emptyWrap}>
              <Ionicons name="cube-outline" size={36} color={theme.colors.muted} />
              <Text style={styles.emptyText}>Aún no escaneaste paquetes</Text>
              <Text style={styles.emptyHint}>Los paquetes aparecerán aquí</Text>
            </View>
          }
        />
      }
    >
      {/* ── Header: cliente y depósito — sin UUIDs ── */}
      <View style={styles.header}>
        <View style={styles.headerRow}>
          <Ionicons name="business-outline" size={14} color={theme.colors.muted} />
          <Text style={styles.clientName}>{clientName}</Text>
        </View>
        <View style={styles.headerRow}>
          <Ionicons name="location-outline" size={14} color={theme.colors.muted} />
          <Text style={styles.warehouseName}>{warehouseName}</Text>
        </View>
      </View>

      {/* ── Scanner con overlay de flash y esquinas decorativas ── */}
      <View style={styles.scannerWrap}>
        <QrScanner onScan={onScan} scanCooldownMs={1500} containerStyle={styles.scanner} />
        {/* Flash verde en escaneo exitoso */}
        <Animated.View style={[styles.scanFlash, scanFlashStyle]} pointerEvents="none" />
        {/* Esquinas estilo visor de scanner */}
        <View style={[styles.corner, styles.cornerTL]} pointerEvents="none" />
        <View style={[styles.corner, styles.cornerTR]} pointerEvents="none" />
        <View style={[styles.corner, styles.cornerBL]} pointerEvents="none" />
        <View style={[styles.corner, styles.cornerBR]} pointerEvents="none" />
        {(!isOnline || isValidating) && (
          <View style={styles.scannerLockOverlay} pointerEvents="none">
            {isValidating && <ActivityIndicator color={theme.colors.mediaOn} />}
            <Text style={styles.scannerLockText}>
              {!isOnline ? 'Sin conexión' : 'Validando…'}
            </Text>
          </View>
        )}
      </View>

      {/* ── Banner offline (persistente mientras no haya red) ── */}
      {!isOnline && (
        <View style={styles.offlineBanner}>
          <Ionicons name="cloud-offline-outline" size={18} color={theme.colors.danger} />
          <Text style={styles.offlineBannerText}>
            Sin conexión. La colecta requiere red para validar paquetes.
          </Text>
        </View>
      )}

      {/* ── Banner de error de scan (transitorio) ── */}
      {scanError !== null && (
        <View style={styles.scanErrorBanner}>
          <Ionicons name="close-circle" size={22} color={theme.colors.danger} />
          <Text style={styles.scanErrorText}>{scanError.message}</Text>
        </View>
      )}

      {/* ── Último escaneo / hint ── */}
      {lastScanned !== null ? (
        <View
          style={[styles.lastScannedBanner, lastScanned.duplicate && styles.lastScannedBannerDup]}
        >
          <Ionicons
            name={lastScanned.duplicate ? 'copy' : 'checkmark-circle'}
            size={22}
            color={lastScanned.duplicate ? theme.colors.warning : theme.colors.success}
          />
          <View style={styles.lastScannedTextWrap}>
            <Text
              style={[styles.lastScannedLabel, lastScanned.duplicate && styles.lastScannedLabelDup]}
            >
              {lastScanned.duplicate ? 'Ya estaba escaneado' : '¡Escaneado!'}
            </Text>
            <View style={styles.lastScannedIdRow}>
              <Text style={styles.lastScannedId}>
                {formatTrackingDisplay(lastScanned.trackingId)}
              </Text>
              {(lastScanned.source === 'flex' || lastScanned.source === 'interno') && (
                <View
                  style={[
                    styles.sourcePill,
                    lastScanned.source === 'flex' ? styles.sourcePillFlex : styles.sourcePillInterno,
                  ]}
                >
                  <Text
                    style={[
                      styles.sourcePillText,
                      lastScanned.source === 'flex'
                        ? styles.sourcePillTextFlex
                        : styles.sourcePillTextInterno,
                    ]}
                    maxFontSizeMultiplier={1.3}
                  >
                    {lastScanned.source === 'flex' ? 'FLEX' : 'INTERNO'}
                  </Text>
                </View>
              )}
            </View>
          </View>
        </View>
      ) : (
        <View style={styles.hintRow}>
          <Ionicons name="scan-outline" size={16} color={theme.colors.muted} />
          <Text style={styles.hintText}>Apuntá al código QR del paquete</Text>
        </View>
      )}

      {/* ── Progreso por bulto del último envío escaneado ── */}
      {lastShipmentProgress != null ? (
        <PackageProgress
          total={lastShipmentProgress.total}
          scannedIndexes={lastShipmentProgress.scannedIndexes}
          trackingId={lastShipmentProgress.trackingId}
        />
      ) : null}

      {/* Reserva el espacio que ocupa la hoja asomada. */}
      <View style={{ height: sheetPeekHeight }} />
    </ScreenContainer>
  );
}

function createStyles(t: AppTheme) {
  const { colors, spacing, typography } = t;
  return StyleSheet.create({
    centered: {
      flexGrow: 1,
      justifyContent: 'center',
      alignItems: 'center',
      gap: spacing.md,
    },
    muted: { ...typography.caption, color: colors.muted },
    cancelledTitle: {
      ...typography.subtitle,
      fontWeight: '700',
      color: colors.text,
      textAlign: 'center',
    },
    cancelledBody: {
      ...typography.body,
      color: colors.muted,
      textAlign: 'center',
    },

    // ── Header ────────────────────────────────────────────────────────
    header: {
      gap: spacing.xs,
      marginBottom: spacing.md,
    },
    headerRow: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: spacing.xs,
    },
    clientName: {
      ...typography.subtitle,
      color: colors.text,
    },
    warehouseName: {
      ...typography.body,
      color: colors.muted,
    },

    // ── Scanner ────────────────────────────────────────────────────────
    screenContent: {
      paddingBottom: 0,
    },

    scannerWrap: {
      flex: 1,
      minHeight: SCANNER_MIN_HEIGHT,
      maxHeight: SCANNER_MAX_HEIGHT,
      borderRadius: spacing.radiusLg,
      overflow: 'hidden',
      backgroundColor: colors.media,
      marginBottom: spacing.md,
    },
    scanner: { flex: 1 },
    scanFlash: {
      ...StyleSheet.absoluteFill,
      backgroundColor: colors.mediaSuccessFlash,
    },
    // Esquinas decorativas (efecto visor)
    corner: {
      position: 'absolute',
      width: CORNER_SIZE,
      height: CORNER_SIZE,
      borderColor: colors.mediaOn,
    },
    cornerTL: {
      top: 12,
      left: 12,
      borderTopWidth: CORNER_THICKNESS,
      borderLeftWidth: CORNER_THICKNESS,
      borderTopLeftRadius: 4,
    },
    cornerTR: {
      top: 12,
      right: 12,
      borderTopWidth: CORNER_THICKNESS,
      borderRightWidth: CORNER_THICKNESS,
      borderTopRightRadius: 4,
    },
    cornerBL: {
      bottom: 12,
      left: 12,
      borderBottomWidth: CORNER_THICKNESS,
      borderLeftWidth: CORNER_THICKNESS,
      borderBottomLeftRadius: 4,
    },
    cornerBR: {
      bottom: 12,
      right: 12,
      borderBottomWidth: CORNER_THICKNESS,
      borderRightWidth: CORNER_THICKNESS,
      borderBottomRightRadius: 4,
    },

    // ── Último escaneo ─────────────────────────────────────────────────
    lastScannedBanner: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: spacing.sm,
      backgroundColor: colors.successSoft,
      borderWidth: 1,
      borderColor: colors.success,
      borderRadius: spacing.radiusXl,
      paddingVertical: spacing.sm + 2,
      paddingHorizontal: spacing.md,
      marginBottom: spacing.md,
      minHeight: 52,
    },
    // El duplicado NO es un rechazo: ámbar, no rojo. El rojo está reservado
    // para el paquete que no se puede colectar.
    lastScannedBannerDup: {
      backgroundColor: colors.warningSoft,
      borderColor: colors.warning,
    },
    lastScannedTextWrap: { flex: 1 },
    lastScannedLabel: {
      ...typography.captionStrong,
      color: colors.success,
    },
    lastScannedLabelDup: {
      color: colors.warning,
    },
    lastScannedIdRow: {
      flexDirection: 'row',
      alignItems: 'center',
      flexWrap: 'wrap',
      gap: spacing.sm,
      marginTop: 2,
    },
    lastScannedId: {
      ...typography.bodyStrong,
      color: colors.text,
    },
    sourcePill: {
      paddingHorizontal: spacing.sm,
      paddingVertical: spacing.xxs + 1,
      borderRadius: spacing.radiusSm,
    },
    sourcePillFlex: {
      backgroundColor: colors.partnerFlex,
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: colors.partnerFlex,
    },
    sourcePillInterno: {
      backgroundColor: colors.primarySoft,
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: colors.primary,
    },
    sourcePillText: {
      ...typography.micro,
      letterSpacing: 0.6,
    },
    sourcePillTextFlex: {
      color: colors.partnerFlexOn,
    },
    sourcePillTextInterno: {
      color: colors.primary,
    },
    hintRow: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: spacing.sm,
      paddingHorizontal: spacing.xs,
      marginBottom: spacing.md,
      minHeight: 52,
    },
    hintText: {
      ...typography.caption,
      color: colors.muted,
    },

    // ── Contador ───────────────────────────────────────────────────────

    // ── Botón ──────────────────────────────────────────────────────────

    // ── Lista ──────────────────────────────────────────────────────────
    emptyWrap: {
      alignItems: 'center',
      gap: spacing.xs,
      paddingVertical: spacing.xxl,
    },
    emptyText: {
      ...typography.body,
      color: colors.muted,
      marginTop: spacing.sm,
    },
    emptyHint: {
      ...typography.caption,
      color: colors.muted,
    },
    row: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: spacing.md,
      minHeight: t.touch.min,
      paddingVertical: spacing.sm + 2,
      paddingHorizontal: spacing.md,
      backgroundColor: colors.surface,
      borderRadius: spacing.radiusLg,
      marginBottom: spacing.sm,
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: colors.border,
    },
    rowPressed: {
      opacity: t.motion.pressOpacitySoft,
      backgroundColor: colors.background,
    },
    scannerLockOverlay: {
      ...StyleSheet.absoluteFill,
      alignItems: 'center',
      justifyContent: 'center',
      backgroundColor: colors.mediaScrim,
      gap: spacing.xs,
    },
    scannerLockText: {
      ...typography.bodyStrong,
      color: colors.mediaOn,
      letterSpacing: 0.4,
    },
    offlineBanner: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: spacing.sm,
      backgroundColor: colors.dangerSoft,
      borderWidth: 1,
      borderColor: colors.danger,
      borderRadius: spacing.radiusXl,
      paddingVertical: spacing.sm,
      paddingHorizontal: spacing.md,
      marginBottom: spacing.sm,
    },
    offlineBannerText: {
      ...typography.captionStrong,
      color: colors.danger,
      flex: 1,
    },
    scanErrorBanner: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: spacing.sm,
      backgroundColor: colors.dangerSoft,
      borderWidth: 1,
      borderColor: colors.danger,
      borderRadius: spacing.radiusXl,
      paddingVertical: spacing.sm + 2,
      paddingHorizontal: spacing.md,
      marginBottom: spacing.md,
      minHeight: 52,
    },
    scanErrorText: {
      ...typography.body,
      color: colors.danger,
      flex: 1,
    },
    rowBadge: {
      width: 26,
      height: 26,
      borderRadius: 13,
      backgroundColor: colors.primarySoft,
      alignItems: 'center',
      justifyContent: 'center',
    },
    rowNum: {
      ...typography.captionStrong,
      color: colors.primary,
    },
    rowTextWrap: {
      flex: 1,
      gap: 1,
    },
    rowText: {
      ...typography.bodyStrong,
      color: colors.text,
    },
    rowBulto: {
      ...typography.caption,
      color: colors.muted,
    },
  });
}

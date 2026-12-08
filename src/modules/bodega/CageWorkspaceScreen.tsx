import { Ionicons } from '@expo/vector-icons';
import { CommonActions } from '@react-navigation/native';
import type { NativeStackScreenProps } from '@react-navigation/native-stack';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { isAxiosError } from 'axios';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ActivityIndicator,
  FlatList,
  Keyboard,
  KeyboardAvoidingView,
  Modal,
  Platform,
  Pressable,
  StyleSheet,
  Text,
  View,
} from 'react-native';
import Animated, {
  useAnimatedStyle,
  useSharedValue,
  withSequence,
  withSpring,
  withTiming,
} from 'react-native-reanimated';

import { QrScanner } from '@components/QrScanner';
import {
  ScannedItemsSheet,
  SCANNER_MAX_HEIGHT,
  SCANNER_MIN_HEIGHT,
} from '@components/ScannedItemsSheet';
import { Button, Input, ScreenContainer, StatusBadge } from '@components/ui';
import { fetchActiveCageSession } from '@core/api/cageSessions';
import {
  closeWarehouseCage,
  fetchDriversForAssignment,
  fetchWarehouseCageDetail,
  scanPackageIntoCage,
  type DriverForAssignment,
  type WarehouseCageShipment,
} from '@core/api/cagesWarehouse';
import { playScanFeedback, prepareScanAudio } from '@core/feedback/scanFeedback';
import { normalizeShipmentScanToLookupKey } from '@core/scanner/normalizeShipmentScan';
import { parseQrPayload } from '@core/scanner/parseQrPayload';
import type { BodegaStackParamList } from '@navigation/bodegaStackTypes';
import { useTheme, type AppTheme } from '@theme';

type Props = NativeStackScreenProps<BodegaStackParamList, 'CageWorkspace'>;

type ScanErrorRow = { id: string; code: string; message: string };

type LastScanned = { tracking: string; duplicate: boolean };

type CageScanInput = { payload: string; tracking: string; packageCode: string | null };

const SCAN_COOLDOWN_MS = 1500;
const LAST_SCANNED_TTL_MS = 3000;
const SCAN_ERROR_TTL_MS = 4500;
/** Alto estimado de la hoja asomada, hasta que mide el suyo en el primer layout. */
const DEFAULT_SHEET_PEEK = 200;
const CORNER_SIZE = 22;
const CORNER_THICKNESS = 3;

function resolveTrackingFromScanRaw(raw: string): string {
  return normalizeShipmentScanToLookupKey(raw);
}

/**
 * Qué mandar al backend y con qué clave deduplicar localmente.
 *
 * El backend resuelve el bulto a partir del payload crudo, así que se manda tal
 * cual: normalizarlo a tracking perdería la identidad del bulto y los 4 bultos
 * de un envío volverían a ser indistinguibles.
 */
function describeCageScan(raw: string): {
  payload: string;
  tracking: string;
  packageCode: string | null;
} | null {
  const trimmed = raw.trim();
  if (trimmed === '') return null;

  const parsed = parseQrPayload(trimmed);
  const tracking = resolveTrackingFromScanRaw(trimmed);
  if (tracking === '') return null;

  return {
    payload: parsed.package != null ? trimmed : tracking,
    tracking,
    packageCode: parsed.package?.code ?? null,
  };
}

function axiosMessage(e: unknown, fallback: string): string {
  if (isAxiosError(e)) {
    const d = e.response?.data;
    if (d !== null && typeof d === 'object' && 'message' in d) {
      const m = (d as { message: unknown }).message;
      if (typeof m === 'string' && m !== '') return m;
    }
  }
  return e instanceof Error && e.message !== '' ? e.message : fallback;
}

/** Visible shortening of long tracking codes for the "last scanned" banner. */
function formatTrackingDisplay(t: string): string {
  if (t.startsWith('TRK_')) return '#' + t.slice(4, 14).toUpperCase();
  if (t.length > 16) return t.slice(0, 13).toUpperCase() + '…';
  return t.toUpperCase();
}

export function CageWorkspaceScreen({ navigation, route }: Props) {
  const { cageId, cageName } = route.params;
  const theme = useTheme();
  const styles = useMemo(() => createStyles(theme), [theme]);
  const qc = useQueryClient();

  const [scanErrors, setScanErrors] = useState<ScanErrorRow[]>([]);
  const [lastScanned, setLastScanned] = useState<LastScanned | null>(null);
  const [transientError, setTransientError] = useState<string | null>(null);
  const [closeOpen, setCloseOpen] = useState(false);
  const [selectedDriverId, setSelectedDriverId] = useState<string | null>(null);
  const [driverSearch, setDriverSearch] = useState('');
  const [closeError, setCloseError] = useState<string | null>(null);
  const [sheetPeekHeight, setSheetPeekHeight] = useState(DEFAULT_SHEET_PEEK);

  const lastScannedTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const errorTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  /** Locks while a scan POST is in flight (defends against double-fire from camera frames). */
  const scanInFlightRef = useRef(false);

  // Reanimated overlays for visual feedback over the scanner.
  const successFlash = useSharedValue(0);
  const errorFlash = useSharedValue(0);
  const counterScale = useSharedValue(1);

  const successFlashStyle = useAnimatedStyle(() => ({ opacity: successFlash.value }));
  const errorFlashStyle = useAnimatedStyle(() => ({ opacity: errorFlash.value }));
  const counterStyle = useAnimatedStyle(() => ({ transform: [{ scale: counterScale.value }] }));

  const detailQuery = useQuery({
    queryKey: ['warehouse', 'cages', 'detail', cageId],
    queryFn: () => fetchWarehouseCageDetail(cageId),
  });

  const driversQuery = useQuery({
    queryKey: ['warehouse', 'drivers-for-assignment'],
    queryFn: fetchDriversForAssignment,
    enabled: closeOpen,
  });

  const sessionQuery = useQuery({
    queryKey: ['cage-sessions', 'active'],
    queryFn: fetchActiveCageSession,
    refetchInterval: 4_000,
    staleTime: 0,
  });
  const hasActiveSession = sessionQuery.data?.session !== null && sessionQuery.data?.session !== undefined;

  const shipments: WarehouseCageShipment[] = detailQuery.data?.shipments ?? [];
  const okCount = shipments.length;

  // El par que decide si el transportista puede retirarse: asignados es lo que
  // ALGUIEN decidio que va a esta jaula, escaneados lo que esta adentro. El
  // faltante es el bulto que esta en algun lado del deposito y nadie cargo.
  const assignedCount = detailQuery.data?.assigned_count ?? okCount;
  const scannedCount = detailQuery.data?.scanned_count ?? okCount;
  const missingCount = detailQuery.data?.missing_count ?? Math.max(0, assignedCount - scannedCount);
  const missingShipments = detailQuery.data?.missing_shipments ?? [];

  /** Bultos ya registrados en esta sesión de escaneo, para no repetir el request. */
  const scannedPackageCodesRef = useRef<Set<string>>(new Set());

  const trackingsInCage = useMemo(() => {
    const set = new Set<string>();
    for (const s of shipments) set.add(s.tracking);
    return set;
  }, [shipments]);

  useEffect(() => {
    prepareScanAudio();
  }, []);

  useEffect(() => {
    return () => {
      if (lastScannedTimerRef.current !== null) clearTimeout(lastScannedTimerRef.current);
      if (errorTimerRef.current !== null) clearTimeout(errorTimerRef.current);
    };
  }, []);

  const triggerSuccessVisuals = useCallback(
    (tracking: string, duplicate: boolean) => {
      playScanFeedback('success');
      successFlash.value = withSequence(
        withTiming(1, { duration: 60 }),
        withTiming(0, { duration: 380 }),
      );
      counterScale.value = withSequence(
        withSpring(1.3, { damping: 3, stiffness: 320 }),
        withSpring(1, { damping: 8, stiffness: 180 }),
      );
      if (lastScannedTimerRef.current !== null) clearTimeout(lastScannedTimerRef.current);
      setLastScanned({ tracking, duplicate });
      lastScannedTimerRef.current = setTimeout(() => setLastScanned(null), LAST_SCANNED_TTL_MS);
      if (errorTimerRef.current !== null) clearTimeout(errorTimerRef.current);
      setTransientError(null);
    },
    [successFlash, counterScale],
  );

  const triggerErrorVisuals = useCallback(
    (message: string) => {
      playScanFeedback('error');
      errorFlash.value = withSequence(
        withTiming(1, { duration: 60 }),
        withTiming(0, { duration: 480 }),
      );
      if (errorTimerRef.current !== null) clearTimeout(errorTimerRef.current);
      setTransientError(message);
      setLastScanned(null);
      errorTimerRef.current = setTimeout(() => setTransientError(null), SCAN_ERROR_TTL_MS);
    },
    [errorFlash],
  );

  const scanMutation = useMutation({
    mutationFn: (scan: CageScanInput) => scanPackageIntoCage(cageId, scan.payload),
    onSuccess: async (_d, scan) => {
      if (scan.packageCode !== null) {
        scannedPackageCodesRef.current.add(scan.packageCode);
      }
      triggerSuccessVisuals(scan.packageCode ?? scan.tracking, false);
      await qc.invalidateQueries({ queryKey: ['warehouse', 'cages'] });
      await qc.invalidateQueries({ queryKey: ['warehouse', 'cages', 'detail', cageId] });
    },
    onError: (e, scan) => {
      const msg = axiosMessage(e, 'No se pudo agregar el paquete.');
      triggerErrorVisuals(msg);
      setScanErrors((prev) => [
        {
          id: `${Date.now()}-${Math.random().toString(16).slice(2)}`,
          code: scan.packageCode ?? scan.tracking,
          message: msg,
        },
        ...prev,
      ]);
    },
    onSettled: () => {
      scanInFlightRef.current = false;
    },
  });

  const closeMutation = useMutation({
    mutationFn: (driverId: string | null) => closeWarehouseCage(cageId, driverId),
    onSuccess: async (assigned) => {
      setCloseOpen(false);
      setSelectedDriverId(null);
      setCloseError(null);
      await qc.invalidateQueries({ queryKey: ['warehouse', 'cages'] });
      await qc.invalidateQueries({ queryKey: ['warehouse', 'cages', 'detail', cageId] });
      setScanErrors([]);
      navigation.dispatch(
        CommonActions.reset({
          index: 0,
          routes: [{ name: 'CageList', params: {} }],
        }),
      );
      void assigned;
    },
    onError: (e: unknown) => {
      setCloseError(axiosMessage(e, 'No se pudo cerrar la jaula.'));
    },
  });

  const drivers = driversQuery.data ?? [];
  const filteredDrivers = useMemo(() => {
    const q = driverSearch.trim().toLowerCase();
    if (q === '') return drivers;
    return drivers.filter((d) => d.name.toLowerCase().includes(q));
  }, [drivers, driverSearch]);

  useEffect(() => {
    if (!closeOpen) return;
    setDriverSearch('');
  }, [closeOpen]);

  useEffect(() => {
    if (selectedDriverId === null) return;
    if (!filteredDrivers.some((d) => d.id === selectedDriverId)) {
      setSelectedDriverId(null);
    }
  }, [filteredDrivers, selectedDriverId]);

  const onQrScanned = useCallback(
    (raw: string) => {
      if (scanInFlightRef.current || closeMutation.isPending) return;
      const scan = describeCageScan(raw);
      if (scan === null) return;

      if (scan.packageCode !== null) {
        // Con identidad de bulto la dedup es por bulto: que el envío ya esté en
        // la jaula no significa que ESTE bulto haya entrado.
        if (scannedPackageCodesRef.current.has(scan.packageCode)) {
          triggerSuccessVisuals(scan.packageCode, true);
          return;
        }
      } else if (trackingsInCage.has(scan.tracking)) {
        // Escaneo sin identidad de bulto (etiqueta vieja): comportamiento previo.
        triggerSuccessVisuals(scan.tracking, true);
        return;
      }

      scanInFlightRef.current = true;
      scanMutation.mutate(scan);
    },
    [scanMutation, trackingsInCage, triggerSuccessVisuals, closeMutation.isPending],
  );

  const onConfirmClose = useCallback(() => {
    if (selectedDriverId === null || closeMutation.isPending) return;
    setCloseError(null);
    closeMutation.mutate(selectedDriverId);
  }, [selectedDriverId, closeMutation]);

  const onOpenCloseModal = useCallback(() => {
    setCloseError(null);
    setCloseOpen(true);
  }, []);

  const onRequestCloseModal = useCallback(() => {
    Keyboard.dismiss();
    setCloseOpen(false);
    setCloseError(null);
  }, []);

  const renderDriver = useCallback(
    ({ item }: { item: DriverForAssignment }) => {
      const selected = item.id === selectedDriverId;
      return (
        <Pressable
          style={({ pressed }) => [
            styles.driverRow,
            selected && styles.driverRowSelected,
            pressed && !selected && styles.driverRowPressed,
          ]}
          onPress={() => setSelectedDriverId(item.id)}
          accessibilityRole="radio"
          accessibilityState={{ checked: selected }}
        >
          <Text style={styles.driverName}>{item.name}</Text>
          {selected ? (
            <Ionicons name="checkmark-circle" size={20} color={theme.colors.primary} />
          ) : null}
        </Pressable>
      );
    },
    [selectedDriverId, styles, theme.colors.primary],
  );

  const renderShipment = useCallback(
    ({ item }: { item: WarehouseCageShipment }) => (
      <View style={styles.shipRow}>
        <View style={styles.shipRowMain}>
          <Text style={styles.shipTracking}>{item.tracking}</Text>
          {item.status_code === 'in_cage' ? (
            <StatusBadge
              size="sm"
              tone="success"
              icon="checkmark-circle"
              label="En jaula"
              style={styles.shipStatus}
            />
          ) : item.pending_scan === true ? (
            <StatusBadge
              size="sm"
              tone="warning"
              icon="time-outline"
              label="Asignado · sin escanear"
              style={styles.shipStatus}
            />
          ) : (
            <StatusBadge size="sm" label={item.status_code ?? '—'} style={styles.shipStatus} />
          )}
        </View>
        {item.status_code === 'in_cage' ? (
          <Button
            variant="outline"
            size="sm"
            icon="swap-horizontal-outline"
            hitSlop={theme.touch.hitSlop}
            onPress={() =>
              navigation.navigate('CageList', {
                mode: 'transfer',
                transferTracking: item.tracking,
                transferShipmentId: item.id,
                excludeCageId: cageId,
                transferFromLabel: cageName,
              })
            }
          >
            Mover
          </Button>
        ) : null}
      </View>
    ),
    [cageId, cageName, navigation, styles, theme.touch.hitSlop],
  );

  /*
    Las estadisticas y el cierre de jaula van PEGADOS al agarre de la hoja, no
    en la columna: con la hoja desplegada el boton "Cerrar jaula" seguiria
    siendo la accion que la pantalla existe para terminar, y abajo de la hoja
    quedaria tapado.
  */
  const sheetHeader = (
    <>
      <View style={styles.statsRow}>
        <View style={styles.statBox}>
          <Text style={styles.statValue}>{assignedCount}</Text>
          <Text style={styles.statLabel}>Asignados</Text>
        </View>
        <Animated.View style={[styles.statBox, counterStyle]}>
          <Text style={[styles.statValue, styles.statOk]}>{scannedCount}</Text>
          <Text style={styles.statLabel}>Escaneados</Text>
        </Animated.View>
        <View style={styles.statBox}>
          <Text style={[styles.statValue, missingCount > 0 ? styles.statBad : null]}>
            {missingCount}
          </Text>
          <Text style={styles.statLabel}>Faltan</Text>
        </View>
      </View>

      {hasActiveSession ? (
        <View style={styles.sessionLockedBanner}>
          <Ionicons name="lock-closed-outline" size={16} color={theme.colors.muted} />
          <Text style={styles.sessionLockedText}>Esta jaula se cierra al cerrar la sesión.</Text>
        </View>
      ) : (
        <>
          <Button
            onPress={() => {
              if (okCount === 0) {
                setCloseError(null);
                closeMutation.mutate(null);
              } else {
                onOpenCloseModal();
              }
            }}
            disabled={detailQuery.isLoading || closeMutation.isPending}
            loading={closeMutation.isPending}
            style={styles.closeCageBtn}
          >
            {okCount === 0 ? 'Cerrar jaula' : 'Cerrar jaula y asignar conductor'}
          </Button>
          {closeError !== null && !closeOpen ? (
            <Text style={styles.footerCloseErr}>{closeError}</Text>
          ) : null}
        </>
      )}
    </>
  );

  return (
    <ScreenContainer
      contentContainerStyle={styles.screenContent}
      overlay={
        <ScannedItemsSheet
          title="Paquetes en esta jaula"
          count={okCount}
          countLabel={(n) => (n === 1 ? 'paquete' : 'paquetes')}
          data={shipments}
          keyExtractor={(sh) => sh.id}
          renderItem={renderShipment}
          header={sheetHeader}
          loading={detailQuery.isLoading}
          accessory={
            detailQuery.isFetching ? (
              <ActivityIndicator size="small" color={theme.colors.primary} />
            ) : null
          }
          onPeekHeightChange={setSheetPeekHeight}
          emptyComponent={
            <Text style={styles.emptyList}>Todavía no hay paquetes. Escaneá el primero.</Text>
          }
        />
      }
    >
      <Text style={styles.cageLabel}>Jaula</Text>
      <Text style={styles.cageName}>{cageName}</Text>

      <View style={styles.scannerWrap}>
        <QrScanner
          onScan={onQrScanned}
          scanCooldownMs={SCAN_COOLDOWN_MS}
          containerStyle={styles.scanner}
        />
        <Animated.View style={[styles.flashSuccess, successFlashStyle]} pointerEvents="none" />
        <Animated.View style={[styles.flashError, errorFlashStyle]} pointerEvents="none" />
        <View style={[styles.corner, styles.cornerTL]} pointerEvents="none" />
        <View style={[styles.corner, styles.cornerTR]} pointerEvents="none" />
        <View style={[styles.corner, styles.cornerBL]} pointerEvents="none" />
        <View style={[styles.corner, styles.cornerBR]} pointerEvents="none" />
        {scanMutation.isPending ? (
          <View style={styles.scannerLockOverlay} pointerEvents="none">
            <ActivityIndicator color={theme.colors.mediaOn} />
            <Text style={styles.scannerLockText}>Registrando…</Text>
          </View>
        ) : null}
      </View>

      {transientError !== null ? (
        <View style={[styles.resultBanner, styles.resultBannerError]}>
          <Ionicons name="close-circle" size={22} color={theme.colors.danger} />
          <Text style={styles.scanErrorText}>{transientError}</Text>
        </View>
      ) : lastScanned !== null ? (
        <View style={[styles.resultBanner, styles.resultBannerOk]}>
          <Ionicons
            name={lastScanned.duplicate ? 'repeat' : 'checkmark-circle'}
            size={22}
            color={theme.colors.success}
          />
          <View style={styles.lastScannedTextWrap}>
            <Text style={styles.lastScannedLabel}>
              {lastScanned.duplicate ? 'Ya estaba en la jaula' : '¡Agregado!'}
            </Text>
            <Text style={styles.lastScannedId}>{formatTrackingDisplay(lastScanned.tracking)}</Text>
          </View>
        </View>
      ) : (
        <View style={styles.hintRow}>
          <Ionicons name="scan-outline" size={16} color={theme.colors.muted} />
          <Text style={styles.hintText}>Apuntá al QR del paquete</Text>
        </View>
      )}

      {missingShipments.length > 0 ? (
        // Con nombre y apellido: "29 de 30" no manda a nadie a buscar nada.
        <View style={styles.missingBanner}>
          <Ionicons name="alert-circle-outline" size={20} color={theme.colors.danger} />
          <Text style={styles.missingText}>
            Falta escanear: {missingShipments.map((m) => m.tracking).join(', ')}
          </Text>
        </View>
      ) : null}

      {/* Reserva el espacio que ocupa la hoja asomada. */}
      <View style={{ height: sheetPeekHeight }} />

      <Modal visible={closeOpen} animationType="fade" transparent onRequestClose={onRequestCloseModal}>
        <KeyboardAvoidingView
          style={styles.closeKeyboardRoot}
          behavior={Platform.OS === 'ios' ? 'padding' : 'height'}
          keyboardVerticalOffset={Platform.OS === 'ios' ? 64 : 0}
        >
          <View style={styles.closeOverlay}>
            <Pressable
              style={styles.closeBackdrop}
              onPress={onRequestCloseModal}
              accessibilityRole="button"
              accessibilityLabel="Cerrar"
            />
            <View style={styles.closeSheet}>
              <Text style={styles.closeTitle}>¿Qué conductor retira la jaula?</Text>
              <Text style={styles.closeHint}>
                Se liberan {okCount} paquete{okCount === 1 ? '' : 's'} para ruta; elegí quién los retira.
              </Text>
              {closeError !== null ? <Text style={styles.closeApiErr}>{closeError}</Text> : null}
              <View style={styles.closeActions}>
                <Button variant="ghost" onPress={onRequestCloseModal}>
                  Cancelar
                </Button>
                <Button
                  onPress={onConfirmClose}
                  disabled={selectedDriverId === null || closeMutation.isPending}
                >
                  {closeMutation.isPending ? 'Cerrando…' : 'Confirmar'}
                </Button>
              </View>
              {driversQuery.isLoading ? (
                <ActivityIndicator color={theme.colors.primary} style={styles.loader} />
              ) : (
                <>
                  <Input
                    value={driverSearch}
                    onChangeText={setDriverSearch}
                    placeholder="Buscar por nombre…"
                    accessibilityLabel="Buscar conductor por nombre"
                    containerStyle={styles.driverSearchInput}
                    autoCapitalize="none"
                    autoCorrect={false}
                    returnKeyType="search"
                    onSubmitEditing={Keyboard.dismiss}
                  />
                  <FlatList
                    data={filteredDrivers}
                    keyExtractor={(d) => d.id}
                    renderItem={renderDriver}
                    style={styles.driverList}
                    keyboardShouldPersistTaps="handled"
                    keyboardDismissMode="on-drag"
                    nestedScrollEnabled
                    ListEmptyComponent={
                      <Text style={styles.emptyList}>
                        {drivers.length === 0
                          ? 'No hay conductores para tu negocio.'
                          : 'Ningún conductor coincide con la búsqueda.'}
                      </Text>
                    }
                  />
                </>
              )}
            </View>
          </View>
        </KeyboardAvoidingView>
      </Modal>
    </ScreenContainer>
  );
}

function createStyles(t: AppTheme) {
  const { colors, spacing, typography, touch, motion } = t;
  return StyleSheet.create({
    cageLabel: {
      ...typography.caption,
      color: colors.muted,
      textTransform: 'uppercase',
      letterSpacing: 0.6,
    },
    cageName: {
      ...typography.subtitle,
      color: colors.text,
      marginBottom: spacing.md,
    },

    // ── Scanner ────────────────────────────────────────────────────────
    screenContent: {
      paddingBottom: 0,
    },

    scannerWrap: {
      flex: 1,
      minHeight: SCANNER_MIN_HEIGHT,
      maxHeight: SCANNER_MAX_HEIGHT,
      borderRadius: spacing.radiusCard,
      overflow: 'hidden',
      backgroundColor: colors.media,
      marginBottom: spacing.md,
    },
    scanner: { flex: 1 },
    flashSuccess: {
      ...StyleSheet.absoluteFill,
      backgroundColor: colors.mediaSuccessFlash,
    },
    flashError: {
      ...StyleSheet.absoluteFill,
      backgroundColor: colors.mediaDangerFlash,
    },
    corner: {
      position: 'absolute',
      width: CORNER_SIZE,
      height: CORNER_SIZE,
      borderColor: colors.mediaOn,
    },
    cornerTL: {
      top: spacing.md,
      left: spacing.md,
      borderTopWidth: CORNER_THICKNESS,
      borderLeftWidth: CORNER_THICKNESS,
      borderTopLeftRadius: spacing.xs,
    },
    cornerTR: {
      top: spacing.md,
      right: spacing.md,
      borderTopWidth: CORNER_THICKNESS,
      borderRightWidth: CORNER_THICKNESS,
      borderTopRightRadius: spacing.xs,
    },
    cornerBL: {
      bottom: spacing.md,
      left: spacing.md,
      borderBottomWidth: CORNER_THICKNESS,
      borderLeftWidth: CORNER_THICKNESS,
      borderBottomLeftRadius: spacing.xs,
    },
    cornerBR: {
      bottom: spacing.md,
      right: spacing.md,
      borderBottomWidth: CORNER_THICKNESS,
      borderRightWidth: CORNER_THICKNESS,
      borderBottomRightRadius: spacing.xs,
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

    // ── Banners ────────────────────────────────────────────────────────
    resultBanner: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: spacing.sm,
      borderWidth: 1,
      borderRadius: spacing.radiusXl,
      paddingVertical: spacing.sm,
      paddingHorizontal: spacing.md,
      marginBottom: spacing.md,
      minHeight: touch.primary,
    },
    resultBannerOk: {
      backgroundColor: colors.successSoft,
      borderColor: colors.success,
    },
    resultBannerError: {
      backgroundColor: colors.dangerSoft,
      borderColor: colors.danger,
    },
    lastScannedTextWrap: { flex: 1, minWidth: 0 },
    lastScannedLabel: {
      ...typography.captionStrong,
      color: colors.success,
    },
    lastScannedId: {
      ...typography.bodyStrong,
      color: colors.text,
      marginTop: spacing.xxs,
      fontVariant: ['tabular-nums'],
    },
    scanErrorText: {
      ...typography.body,
      color: colors.danger,
      flex: 1,
    },
    hintRow: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: spacing.sm,
      paddingHorizontal: spacing.xs,
      marginBottom: spacing.md,
      minHeight: touch.primary,
    },
    hintText: {
      ...typography.caption,
      color: colors.muted,
    },

    // ── Stats ──────────────────────────────────────────────────────────
    missingBanner: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: spacing.sm,
      paddingHorizontal: spacing.md,
      paddingVertical: spacing.sm,
      borderRadius: spacing.radiusXl,
      borderWidth: 1,
      borderColor: colors.danger,
      backgroundColor: colors.dangerSoft,
      marginBottom: spacing.md,
    },
    missingText: {
      ...typography.caption,
      flex: 1,
      color: colors.danger,
    },
    statsRow: {
      flexDirection: 'row',
      gap: spacing.sm,
    },
    statBox: {
      flex: 1,
      padding: spacing.md,
      borderRadius: spacing.radiusCard,
      backgroundColor: colors.surface,
      borderWidth: 1,
      borderColor: colors.border,
    },
    statValue: {
      ...typography.title,
      color: colors.text,
      fontVariant: ['tabular-nums'],
    },
    statOk: {
      color: colors.success,
    },
    statBad: {
      color: colors.danger,
    },
    statLabel: {
      ...typography.caption,
      color: colors.muted,
      marginTop: spacing.xs,
    },

    // ── Cerrar jaula ───────────────────────────────────────────────────
    closeCageBtn: {
      marginTop: spacing.xs,
    },
    sessionLockedBanner: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: spacing.sm,
      paddingVertical: spacing.sm,
      paddingHorizontal: spacing.md,
      marginBottom: spacing.md,
      borderRadius: spacing.radiusXl,
      backgroundColor: colors.surfaceMuted,
      borderWidth: 1,
      borderColor: colors.border,
    },
    sessionLockedText: {
      ...typography.caption,
      color: colors.muted,
      flex: 1,
    },
    footerCloseErr: {
      ...typography.caption,
      color: colors.danger,
      marginTop: -spacing.sm,
      marginBottom: spacing.md,
      textAlign: 'center',
    },

    // ── Lista ──────────────────────────────────────────────────────────
    sectionLabel: {
      ...typography.bodyStrong,
      color: colors.text,
    },
    shipRow: {
      flexDirection: 'row',
      justifyContent: 'space-between',
      alignItems: 'center',
      gap: spacing.sm,
      paddingVertical: spacing.sm,
      borderBottomWidth: 1,
      borderBottomColor: colors.border,
    },
    shipRowMain: {
      flex: 1,
      minWidth: 0,
    },
    shipTracking: {
      ...typography.bodyStrong,
      color: colors.text,
      fontFamily: 'monospace',
    },
    shipStatus: {
      marginTop: spacing.xs,
    },
    emptyList: {
      ...typography.caption,
      color: colors.muted,
      paddingVertical: spacing.md,
    },
    loader: {
      marginVertical: spacing.md,
    },

    // ── Modal cerrar jaula ─────────────────────────────────────────────
    closeKeyboardRoot: {
      flex: 1,
    },
    closeOverlay: {
      flex: 1,
      backgroundColor: colors.scrim,
      justifyContent: 'center',
      padding: spacing.lg,
    },
    closeBackdrop: {
      ...StyleSheet.absoluteFill,
    },
    closeSheet: {
      backgroundColor: colors.surface,
      borderRadius: spacing.radiusCard,
      padding: spacing.lg,
      maxHeight: '88%',
      zIndex: 1,
    },
    closeApiErr: {
      ...typography.caption,
      color: colors.danger,
      marginBottom: spacing.sm,
    },
    closeTitle: {
      ...typography.subtitle,
      color: colors.text,
      marginBottom: spacing.sm,
    },
    closeHint: {
      ...typography.caption,
      color: colors.muted,
      marginBottom: spacing.md,
    },
    driverSearchInput: {
      marginBottom: spacing.sm,
    },
    driverList: {
      flexGrow: 0,
      maxHeight: 260,
    },
    driverRow: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: spacing.sm,
      minHeight: touch.min,
      paddingVertical: spacing.sm,
      paddingHorizontal: spacing.md,
      borderRadius: spacing.radiusMd,
      borderWidth: 1,
      borderColor: 'transparent',
      marginBottom: spacing.xs,
    },
    driverRowSelected: {
      backgroundColor: colors.primarySoft,
      borderColor: colors.primary,
    },
    driverRowPressed: {
      backgroundColor: colors.overlay,
    },
    driverName: {
      ...typography.body,
      color: colors.text,
      flex: 1,
    },
    closeActions: {
      flexDirection: 'row',
      justifyContent: 'flex-end',
      gap: spacing.md,
      marginBottom: spacing.md,
    },
  });
}

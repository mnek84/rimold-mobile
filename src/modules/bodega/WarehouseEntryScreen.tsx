import { Ionicons } from '@expo/vector-icons';
import { useMutation } from '@tanstack/react-query';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ActivityIndicator, StyleSheet, Text, View } from 'react-native';
import Animated, {
  useAnimatedStyle,
  useSharedValue,
  withSequence,
  withSpring,
  withTiming,
} from 'react-native-reanimated';

import { PackageProgress } from '@components/PackageProgress';
import { QrScanner } from '@components/QrScanner';
import {
  ScannedItemsSheet,
  SCANNER_MAX_HEIGHT,
  SCANNER_MIN_HEIGHT,
} from '@components/ScannedItemsSheet';
import { ScreenContainer } from '@components/ui';
import { newClientScanId } from '@core/api/crossdockAllocate';
import {
  warehouseEntryScan,
  type WarehouseEntryCage,
  type WarehouseEntryScanResult,
} from '@core/api/warehouseEntry';
import { playScanFeedback, prepareScanAudio } from '@core/feedback/scanFeedback';
import { normalizeShipmentScanToLookupKey } from '@core/scanner/normalizeShipmentScan';
import { useTheme, type AppTheme } from '@theme';

/**
 * Posiciones ya ingresadas, derivadas de los códigos faltantes que informa el
 * backend. El código de bulto termina en "-NN", así que el sufijo da la posición.
 */
function indexesFromMissing(total: number, missing: string[], tracking: string): number[] {
  const missingIndexes = new Set(
    missing
      .map((code) => {
        const suffix = code.startsWith(`${tracking}-`) ? code.slice(tracking.length + 1) : null;
        const n = suffix === null ? NaN : Number(suffix);
        return Number.isFinite(n) ? n : NaN;
      })
      .filter((n) => Number.isFinite(n)),
  );

  return Array.from({ length: total }, (_, i) => i + 1).filter((i) => !missingIndexes.has(i));
}

const SCAN_COOLDOWN_MS = 1500;
const LAST_SCANNED_TTL_MS = 3000;
const SCAN_ERROR_TTL_MS = 4500;
const HISTORY_LIMIT = 50;
/** Alto estimado de la hoja asomada, hasta que mide el suyo en el primer layout. */
const DEFAULT_SHEET_PEEK = 140;
const CORNER_SIZE = 22;
const CORNER_THICKNESS = 3;

type HistoryRow = {
  id: string;
  tracking: string;
  outcome: 'ingressed' | 'duplicate' | 'error';
  detail: string;
};

type LastScanned = {
  tracking: string;
  duplicate: boolean;
  /** La jaula donde dejarlo. Null si este deposito no sortea, o si nadie decidio. */
  cage: WarehouseEntryCage | null;
  /** `false` => `cage` es null y `suggested` es una propuesta sin aplicar. */
  applied: boolean;
  suggested: WarehouseEntryCage | null;
  warning: string | null;
};

function formatTrackingDisplay(t: string): string {
  if (t.startsWith('TRK_')) return '#' + t.slice(4, 14).toUpperCase();
  if (t.length > 16) return t.slice(0, 13).toUpperCase() + '…';
  return t.toUpperCase();
}

function messageForFailure(result: WarehouseEntryScanResult & { valid: false }): string {
  switch (result.reason) {
    case 'not_found':
      return 'No encontramos ese envío.';
    case 'invalid_qr':
      return 'El código escaneado no es válido.';
    case 'invalid_state':
      if (typeof result.currentStatus === 'string' && result.currentStatus !== '') {
        return `Este envío está en "${result.currentStatus}" y no se puede ingresar.`;
      }
      return 'Este envío no está en un estado que permita el ingreso.';
    // El envio esta bien; lo que falta es configuracion del deposito. Decirle
    // "no se puede ingresar" mandaria al operario a buscar el problema donde no
    // esta.
    case 'missing_destination':
      return 'El envío no tiene código postal: no podemos darle jaula.';
    case 'no_cage_for_cp':
      return result.message !== undefined && result.message !== ''
        ? result.message
        : 'No hay jaula configurada para ese código postal.';
    case 'network':
      return 'Sin conexión, reintentá.';
    default:
      return typeof result.message === 'string' && result.message !== ''
        ? result.message
        : 'No pudimos procesar el escaneo.';
  }
}

export function WarehouseEntryScreen() {
  const theme = useTheme();
  const styles = useMemo(() => createStyles(theme), [theme]);

  const [lastScanned, setLastScanned] = useState<LastScanned | null>(null);
  const [transientError, setTransientError] = useState<string | null>(null);
  const [history, setHistory] = useState<HistoryRow[]>([]);
  const [sheetPeekHeight, setSheetPeekHeight] = useState(DEFAULT_SHEET_PEEK);

  const lastScannedTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const errorTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const scanInFlightRef = useRef(false);

  const successFlash = useSharedValue(0);
  const errorFlash = useSharedValue(0);
  const counterScale = useSharedValue(1);

  const successFlashStyle = useAnimatedStyle(() => ({ opacity: successFlash.value }));
  const errorFlashStyle = useAnimatedStyle(() => ({ opacity: errorFlash.value }));
  const counterStyle = useAnimatedStyle(() => ({ transform: [{ scale: counterScale.value }] }));

  useEffect(() => {
    prepareScanAudio();
  }, []);

  useEffect(() => {
    return () => {
      if (lastScannedTimerRef.current !== null) clearTimeout(lastScannedTimerRef.current);
      if (errorTimerRef.current !== null) clearTimeout(errorTimerRef.current);
    };
  }, []);

  const pushHistory = useCallback((row: HistoryRow) => {
    setHistory((prev) => [row, ...prev].slice(0, HISTORY_LIMIT));
  }, []);

  const triggerSuccessVisuals = useCallback(
    (next: LastScanned) => {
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
      setLastScanned(next);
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

  const [lastProgress, setLastProgress] = useState<{
    tracking: string;
    total: number;
    scanned: number;
    missing: string[];
    indexes: number[];
  } | null>(null);

  const scanMutation = useMutation({
    // Un id por INTENTO de escaneo: un reintento por timeout devuelve la misma
    // jaula en vez de contar el bulto dos veces.
    mutationFn: (raw: string) => warehouseEntryScan(raw, { clientScanId: newClientScanId() }),
    onSuccess: (result, raw) => {
      const scannedKey = normalizeShipmentScanToLookupKey(raw);
      if (result.valid) {
        const tracking = result.shipment.tracking;
        const pkgs = result.packages;
        triggerSuccessVisuals({
          tracking,
          duplicate: result.duplicate,
          cage: result.cage,
          applied: result.applied,
          suggested: result.suggestedCage,
          warning: result.warning,
        });

        // Progreso del envío recién escaneado: cuántos bultos ingresaron y cuál falta.
        setLastProgress(
          pkgs !== null && pkgs.total > 1
            ? {
                tracking,
                total: pkgs.total,
                scanned: pkgs.scanned,
                missing: pkgs.missing,
                indexes: indexesFromMissing(pkgs.total, pkgs.missing, tracking),
              }
            : null,
        );

        const bultoLabel =
          pkgs?.package != null && pkgs.total > 1
            ? ` · Bulto ${pkgs.package.sequence}/${pkgs.total}`
            : '';

        // La jaula le gana al "Ingresado a depósito": cuando el depósito
        // sortea, eso es lo que el operario necesita releer de la lista.
        const headline =
          result.cage !== null
            ? result.cage.name
            : result.duplicate
              ? 'Ya estaba ingresado'
              : 'Ingresado a depósito';

        pushHistory({
          id: `${Date.now()}-${Math.random().toString(16).slice(2)}`,
          tracking,
          outcome: result.duplicate ? 'duplicate' : 'ingressed',
          detail:
            headline +
            bultoLabel +
            (pkgs !== null && pkgs.total > 1 ? ` (${pkgs.scanned}/${pkgs.total})` : ''),
        });
      } else {
        const message = messageForFailure(result);
        triggerErrorVisuals(message);
        pushHistory({
          id: `${Date.now()}-${Math.random().toString(16).slice(2)}`,
          tracking: scannedKey !== '' ? scannedKey : raw,
          outcome: 'error',
          detail: message,
        });
      }
    },
    onSettled: () => {
      scanInFlightRef.current = false;
    },
  });

  const onQrScanned = useCallback(
    (raw: string) => {
      if (scanInFlightRef.current) return;
      const normalized = normalizeShipmentScanToLookupKey(raw);
      if (normalized === '') return;
      scanInFlightRef.current = true;
      scanMutation.mutate(raw);
    },
    [scanMutation],
  );

  const okCount = history.filter((h) => h.outcome === 'ingressed').length;
  const errorCount = history.filter((h) => h.outcome === 'error').length;

  const renderHistoryRow = useCallback(
    ({ item }: { item: HistoryRow }) => {
      const iconName =
        item.outcome === 'error'
          ? 'close-circle'
          : item.outcome === 'duplicate'
            ? 'repeat'
            : 'checkmark-circle';
      const iconColor =
        item.outcome === 'error'
          ? theme.colors.danger
          : item.outcome === 'duplicate'
            ? theme.colors.muted
            : theme.colors.success;
      return (
        <View style={styles.histRow}>
          <Ionicons name={iconName} size={20} color={iconColor} />
          <View style={styles.histTextWrap}>
            <Text style={styles.histTracking}>{formatTrackingDisplay(item.tracking)}</Text>
            <Text style={styles.histDetail}>{item.detail}</Text>
          </View>
        </View>
      );
    },
    [styles, theme.colors],
  );

  const sheetHeader = (
    <View style={styles.statsRow}>
      <Animated.View style={[styles.statBox, counterStyle]}>
        <Text style={[styles.statValue, styles.statOk]}>{okCount}</Text>
        <Text style={styles.statLabel}>Ingresados</Text>
      </Animated.View>
      <View style={styles.statBox}>
        <Text style={[styles.statValue, styles.statBad]}>{errorCount}</Text>
        <Text style={styles.statLabel}>Rechazos</Text>
      </View>
    </View>
  );

  return (
    <ScreenContainer
      contentContainerStyle={styles.screenContent}
      overlay={
        <ScannedItemsSheet
          title="Últimos escaneos"
          count={okCount}
          countLabel={(n) => (n === 1 ? 'ingresado' : 'ingresados')}
          data={history}
          keyExtractor={(h) => h.id}
          renderItem={renderHistoryRow}
          header={sheetHeader}
          onPeekHeightChange={setSheetPeekHeight}
          emptyComponent={
            <Text style={styles.emptyList}>Todavía no escaneaste ningún paquete.</Text>
          }
        />
      }
    >
      <Text style={styles.headline}>Ingreso a depósito</Text>
      <Text style={styles.hint}>
        Escaneá los paquetes que llegan de la colecta: te decimos a qué jaula va cada uno.
      </Text>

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
          <Text style={styles.errorText}>{transientError}</Text>
        </View>
      ) : lastScanned !== null ? (
        <View
          style={[
            styles.resultBanner,
            styles.resultBannerOk,
            lastScanned.cage !== null && styles.cageBanner,
          ]}
        >
          <Ionicons
            name={
              lastScanned.cage !== null
                ? 'albums'
                : lastScanned.duplicate
                  ? 'repeat'
                  : 'checkmark-circle'
            }
            size={lastScanned.cage !== null ? 28 : 22}
            color={theme.colors.success}
          />
          <View style={styles.successTextWrap}>
            <Text style={styles.successLabel}>
              {lastScanned.cage !== null
                ? lastScanned.duplicate
                  ? 'Ya ingresado · dejalo en'
                  : 'Dejalo en'
                : lastScanned.duplicate
                  ? 'Ya estaba ingresado'
                  : 'Ingresado a depósito'}
            </Text>

            {/*
              La jaula va en el tamaño que se lee de reojo con el paquete en la
              mano: es el unico dato que decide que hace el operario ahora.
            */}
            {lastScanned.cage !== null ? (
              <Text style={styles.cageName} numberOfLines={2}>
                {lastScanned.cage.name}
              </Text>
            ) : null}

            {/*
              Sugerida sin aplicar: la maquina no decidio y nadie la asigno.
              Pintarla como la jaula real mandaria el bulto a un lugar que el
              sistema no registro.
            */}
            {lastScanned.cage === null && lastScanned.suggested !== null ? (
              <Text style={styles.cageSuggested} numberOfLines={2}>
                Sugerida: {lastScanned.suggested.name} · sin asignar
              </Text>
            ) : null}

            <Text style={styles.successId}>{formatTrackingDisplay(lastScanned.tracking)}</Text>

            {lastScanned.warning !== null ? (
              <View style={styles.cageWarningRow}>
                <Ionicons name="warning-outline" size={16} color={theme.colors.warning} />
                <Text style={styles.cageWarning} numberOfLines={2}>
                  {lastScanned.warning}
                </Text>
              </View>
            ) : null}
          </View>
        </View>
      ) : (
        <View style={styles.hintRow}>
          <Ionicons name="scan-outline" size={16} color={theme.colors.muted} />
          <Text style={styles.hintTextInline}>Apuntá al QR del paquete</Text>
        </View>
      )}

      {lastProgress !== null ? (
        <PackageProgress
          total={lastProgress.total}
          scannedIndexes={lastProgress.indexes}
          trackingId={lastProgress.tracking}
          missingCodes={lastProgress.missing}
        />
      ) : null}

      {/* Reserva el espacio que ocupa la hoja asomada, para que nada quede debajo. */}
      <View style={{ height: sheetPeekHeight }} />
    </ScreenContainer>
  );
}

function createStyles(t: AppTheme) {
  const { colors, spacing, typography, touch } = t;
  return StyleSheet.create({
    headline: {
      ...typography.title,
      color: colors.text,
      marginBottom: spacing.xs,
    },
    hint: {
      ...typography.caption,
      color: colors.muted,
      marginBottom: spacing.md,
    },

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
    // Mismo marco que el banner de exito pero mas alto: cuando hay jaula, el
    // nombre es el protagonista de la pantalla.
    cageBanner: {
      borderWidth: 2,
      paddingVertical: spacing.md,
      minHeight: 84,
    },
    cageName: {
      ...typography.display,
      color: colors.text,
      marginTop: spacing.xxs,
    },
    cageSuggested: {
      ...typography.bodyStrong,
      color: colors.muted,
      marginTop: spacing.xxs,
    },
    cageWarningRow: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: spacing.xs,
      marginTop: spacing.xs,
    },
    cageWarning: {
      ...typography.caption,
      color: colors.warning,
      flex: 1,
    },
    successTextWrap: { flex: 1, minWidth: 0 },
    successLabel: {
      ...typography.captionStrong,
      color: colors.success,
    },
    successId: {
      ...typography.bodyStrong,
      color: colors.text,
      marginTop: spacing.xxs,
      fontVariant: ['tabular-nums'],
    },
    errorText: {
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
    hintTextInline: {
      ...typography.caption,
      color: colors.muted,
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

    histRow: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: spacing.sm,
      paddingVertical: spacing.sm,
      borderBottomWidth: 1,
      borderBottomColor: colors.border,
    },
    histTextWrap: {
      flex: 1,
      minWidth: 0,
    },
    histTracking: {
      ...typography.bodyStrong,
      color: colors.text,
      fontFamily: 'monospace',
    },
    histDetail: {
      ...typography.caption,
      color: colors.muted,
    },
    emptyList: {
      ...typography.caption,
      color: colors.muted,
      paddingVertical: spacing.md,
    },
  });
}

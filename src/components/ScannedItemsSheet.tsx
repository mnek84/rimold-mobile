import { Ionicons } from '@expo/vector-icons';
import { useCallback, useEffect, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState } from 'react';
import {
  ActivityIndicator,
  FlatList,
  PanResponder,
  Platform,
  StyleSheet,
  Text,
  View,
  type LayoutChangeEvent,
  type ListRenderItem,
  type StyleProp,
  type ViewStyle,
} from 'react-native';
import Animated, {
  useAnimatedStyle,
  useSharedValue,
  withSequence,
  withSpring,
  withTiming,
} from 'react-native-reanimated';

import { useTheme, type AppTheme } from '@theme';

export type ScannedItemsSheetSnap = 'peek' | 'half' | 'full';

export type ScannedItemsSheetHandle = {
  snapTo: (snap: ScannedItemsSheetSnap) => void;
};

export type ScannedItemsSheetProps<T> = {
  /** Handle-row label: "Escaneados", "Últimos escaneos", "Paquetes en esta jaula". */
  title: string;
  /** Hero number in the handle row. Bounces when it grows. */
  count: number;
  /** Unit beside the number, e.g. `(n) => (n === 1 ? 'bulto' : 'bultos')`. */
  countLabel?: (count: number) => string;

  data: readonly T[];
  renderItem: ListRenderItem<T>;
  keyExtractor: (item: T, index: number) => string;

  /** Pinned under the handle, visible at every snap. Stats row, primary action. */
  header?: React.ReactNode;
  /** Right edge of the handle row, left of the chevron (e.g. a fetching spinner). */
  accessory?: React.ReactNode;
  /** Replaces the list body with a centred spinner. */
  loading?: boolean;
  emptyComponent?: React.ReactElement;

  /** Reports handle+header height so the screen can reserve a spacer for it. */
  onPeekHeightChange?: (height: number) => void;

  /** Default 'peek'. */
  initialSnap?: ScannedItemsSheetSnap;
  /** Fractions of the available height. Default { half: 0.5, full: 0.88 }. */
  snapFractions?: { half: number; full: number };
  /** Small upward nudge at `peek` when `count` grows. Default true. */
  nudgeOnCount?: boolean;
  /** Scroll to the newest row when `count` grows. For append-order lists only. */
  autoScrollToEnd?: boolean;
  onSnapChange?: (snap: ScannedItemsSheetSnap) => void;
  /**
   * Bottom safe-area inset to absorb. Leave at 0 inside a tab screen: the tab
   * bar already owns that inset, and adding it again floats the sheet.
   */
  bottomInset?: number;
  controlRef?: React.Ref<ScannedItemsSheetHandle>;
  contentContainerStyle?: StyleProp<ViewStyle>;
};

const SPRING = { damping: 22, stiffness: 220, mass: 0.9 } as const;
const DEFAULT_FRACTIONS = { half: 0.5, full: 0.88 } as const;
const NEXT_SNAP: Record<ScannedItemsSheetSnap, ScannedItemsSheetSnap> = {
  peek: 'half',
  half: 'full',
  full: 'peek',
};
/** Below this the release reads as a tap, not a drag. */
const TAP_SLOP = 6;
/** How far a fling's velocity projects, in px per (px/ms). */
const FLING_PROJECTION_MS = 120;

/**
 * Bounds for the camera box on a screen that uses this sheet. Once the list
 * stops competing for space the viewfinder can take `flex: 1`, but it still
 * needs a floor — below ~200 the `QrScanner` hint collides with the corner
 * overlays — and a ceiling, so a screen with few banners does not end up all
 * camera and nothing else.
 */
export const SCANNER_MIN_HEIGHT = 200;
export const SCANNER_MAX_HEIGHT = 420;

/**
 * Bottom sheet holding what a scanner screen has scanned so far.
 *
 * It exists because the list used to be the last flex child of the screen's
 * column: with the camera, banners, stats and the primary button above it, it
 * collapsed to nothing on a small phone. As an overlay it no longer competes
 * for space, which also frees the camera to take `flex: 1`.
 *
 * Drag is wired with `PanResponder` (core RN) rather than gesture-handler: the
 * grab strip is the only draggable surface, so the one thing gesture-handler
 * would add — coordinating the list's own scroll with the sheet drag — is not
 * needed, and adding it would mean a native rebuild the Expo Go QA path cannot
 * verify. `settle()` plus the `translateY` shared value are the seam if that
 * ever changes.
 */
export function ScannedItemsSheet<T>({
  title,
  count,
  countLabel,
  data,
  renderItem,
  keyExtractor,
  header,
  accessory,
  loading = false,
  emptyComponent,
  onPeekHeightChange,
  initialSnap = 'peek',
  snapFractions = DEFAULT_FRACTIONS,
  nudgeOnCount = true,
  autoScrollToEnd = false,
  onSnapChange,
  bottomInset = 0,
  controlRef,
  contentContainerStyle,
}: ScannedItemsSheetProps<T>) {
  const theme = useTheme();
  const styles = useMemo(() => createStyles(theme), [theme]);

  const [availableHeight, setAvailableHeight] = useState(0);
  const [peekHeight, setPeekHeight] = useState(0);
  const [snap, setSnap] = useState<ScannedItemsSheetSnap>(initialSnap);

  // `peek` incluye el inset inferior porque la hoja esta pegada al borde: sin
  // el, la barra de gestos del telefono queda encima del agarre.
  const headFootprint = peekHeight + bottomInset;

  const heights = useMemo(() => {
    // El piso en `headFootprint` cubre el frame previo a la primera medicion:
    // con `full` en 0 los offsets salen negativos y la hoja flota despegada.
    const full = Math.max(headFootprint, Math.round(availableHeight * snapFractions.full));
    const half = Math.min(
      full,
      Math.max(headFootprint, Math.round(availableHeight * snapFractions.half)),
    );
    return { peek: headFootprint, half, full };
  }, [availableHeight, headFootprint, snapFractions]);

  const maxHeight = heights.full;

  const translateY = useSharedValue(0);
  const countScale = useSharedValue(1);
  /** JS-thread mirror of `translateY`: PanResponder callbacks need it synchronously. */
  const translateYRef = useRef(0);
  const snapRef = useRef(snap);
  const dragFromRef = useRef(0);
  const listRef = useRef<FlatList<T>>(null);

  const sheetStyle = useAnimatedStyle(() => ({ transform: [{ translateY: translateY.value }] }));
  const countStyle = useAnimatedStyle(() => ({ transform: [{ scale: countScale.value }] }));

  const restingOffset = useCallback(
    (next: ScannedItemsSheetSnap) => maxHeight - heights[next],
    [heights, maxHeight],
  );

  const settle = useCallback(
    (next: ScannedItemsSheetSnap) => {
      const target = restingOffset(next);
      snapRef.current = next;
      translateYRef.current = target;
      translateY.value = withSpring(target, SPRING);
      setSnap(next);
      onSnapChange?.(next);
    },
    [onSnapChange, restingOffset, translateY],
  );

  useImperativeHandle(controlRef, () => ({ snapTo: settle }), [settle]);

  // Re-seat without animation whenever the geometry changes: rotation, or the
  // header measuring a frame after the first paint.
  useLayoutEffect(() => {
    if (availableHeight === 0 || peekHeight === 0) return;
    const target = restingOffset(snapRef.current);
    translateYRef.current = target;
    translateY.value = target;
  }, [availableHeight, peekHeight, restingOffset, translateY]);

  // Feedback on a new scan. Deliberately never auto-expands: the sheet would
  // cover the viewfinder exactly when the operator is aiming at the next label,
  // and it would override a choice they just made.
  const prevCountRef = useRef(count);
  useEffect(() => {
    const grew = count > prevCountRef.current;
    prevCountRef.current = count;
    if (!grew) return;

    countScale.value = withSequence(
      withSpring(1.18, { damping: 4, stiffness: 320 }),
      withSpring(1, { damping: 9, stiffness: 200 }),
    );

    if (nudgeOnCount && snapRef.current === 'peek' && peekHeight > 0) {
      const rest = restingOffset('peek');
      translateY.value = withSequence(
        withTiming(rest - theme.spacing.md, { duration: 110 }),
        withTiming(rest, { duration: 180 }),
      );
    }

    if (autoScrollToEnd && snapRef.current !== 'peek') {
      listRef.current?.scrollToEnd({ animated: true });
    }
  }, [
    autoScrollToEnd,
    count,
    countScale,
    nudgeOnCount,
    peekHeight,
    restingOffset,
    theme.spacing.md,
    translateY,
  ]);

  const nearestSnap = useCallback(
    (offset: number): ScannedItemsSheetSnap => {
      const candidates: ScannedItemsSheetSnap[] = ['peek', 'half', 'full'];
      let best: ScannedItemsSheetSnap = 'peek';
      let bestDistance = Number.POSITIVE_INFINITY;
      for (const candidate of candidates) {
        const distance = Math.abs(restingOffset(candidate) - offset);
        if (distance < bestDistance) {
          bestDistance = distance;
          best = candidate;
        }
      }
      return best;
    },
    [restingOffset],
  );

  const cycle = useCallback(() => settle(NEXT_SNAP[snapRef.current]), [settle]);

  const pan = useMemo(
    () =>
      PanResponder.create({
        onStartShouldSetPanResponder: () => true,
        onPanResponderGrant: () => {
          dragFromRef.current = translateYRef.current;
        },
        onPanResponderMove: (_event, gesture) => {
          const lowest = restingOffset('peek');
          const next = Math.min(lowest, Math.max(0, dragFromRef.current + gesture.dy));
          translateYRef.current = next;
          translateY.value = next;
        },
        onPanResponderRelease: (_event, gesture) => {
          if (Math.abs(gesture.dy) < TAP_SLOP && Math.abs(gesture.dx) < TAP_SLOP) {
            cycle();
            return;
          }
          const projected = dragFromRef.current + gesture.dy + gesture.vy * FLING_PROJECTION_MS;
          settle(nearestSnap(projected));
        },
        onPanResponderTerminate: () => settle(snapRef.current),
      }),
    [cycle, nearestSnap, restingOffset, settle, translateY],
  );

  const onRootLayout = useCallback((event: LayoutChangeEvent) => {
    setAvailableHeight(event.nativeEvent.layout.height);
  }, []);

  const onHeadLayout = useCallback(
    (event: LayoutChangeEvent) => {
      const next = Math.round(event.nativeEvent.layout.height);
      setPeekHeight((current) => (current === next ? current : next));
      onPeekHeightChange?.(next + bottomInset);
    },
    [bottomInset, onPeekHeightChange],
  );

  const bodyHeight = Math.max(heights[snap] - headFootprint, 0);

  return (
    <View style={styles.root} pointerEvents="box-none" onLayout={onRootLayout}>
      <Animated.View
        style={[
          styles.sheet,
          maxHeight > 0 && { height: maxHeight },
          bottomInset > 0 && { paddingBottom: bottomInset },
          sheetStyle,
        ]}
      >
        <View onLayout={onHeadLayout}>
          <View
            {...pan.panHandlers}
            style={styles.handleRow}
            accessible
            accessibilityRole="button"
            accessibilityState={{ expanded: snap !== 'peek' }}
            accessibilityLabel={`${title}, ${count}`}
            accessibilityHint="Tocá o arrastrá para mostrar u ocultar la lista"
            // PanResponder never sees a TalkBack/VoiceOver activation: without
            // this the sheet is unreachable with a screen reader.
            onAccessibilityTap={cycle}
          >
            <View style={styles.grabberWrap} pointerEvents="none" importantForAccessibility="no">
              <View style={styles.grabber} />
            </View>
            <Text style={styles.title} numberOfLines={1}>
              {title}
            </Text>
            <Animated.Text style={[styles.count, countStyle]} maxFontSizeMultiplier={1.3}>
              {count}
            </Animated.Text>
            {countLabel != null ? (
              <Text style={styles.countUnit} numberOfLines={1}>
                {countLabel(count)}
              </Text>
            ) : null}
            <View style={styles.spacer} />
            {accessory}
            <Ionicons
              name={snap === 'full' ? 'chevron-down' : 'chevron-up'}
              size={18}
              color={theme.colors.muted}
            />
          </View>
          {header != null ? <View style={styles.header}>{header}</View> : null}
        </View>

        {/*
          The body is sized from the discrete snap rather than letting the list
          fill `maxHeight`: with a pure translate the viewport would stay at its
          full size and the tail of a short list would sit below the fold,
          unreachable. One layout pass per snap change, and the sheet surface
          below it stays painted so a spring overshoot never shows a gap.
        */}
        <View style={{ height: bodyHeight }} pointerEvents={snap === 'peek' ? 'none' : 'auto'}>
          {loading ? (
            <ActivityIndicator color={theme.colors.primary} style={styles.loader} />
          ) : (
            <FlatList
              ref={listRef}
              data={data as T[]}
              renderItem={renderItem}
              keyExtractor={keyExtractor}
              style={styles.list}
              contentContainerStyle={[styles.listContent, contentContainerStyle]}
              ListEmptyComponent={emptyComponent}
              keyboardShouldPersistTaps="handled"
            />
          )}
        </View>
      </Animated.View>
    </View>
  );
}

function createStyles(t: AppTheme) {
  const { colors, spacing, typography, touch, elevation } = t;
  return StyleSheet.create({
    root: {
      ...StyleSheet.absoluteFill,
    },
    sheet: {
      position: 'absolute',
      left: 0,
      right: 0,
      bottom: 0,
      backgroundColor: colors.surface,
      borderTopLeftRadius: spacing.radiusCard,
      borderTopRightRadius: spacing.radiusCard,
      borderTopWidth: StyleSheet.hairlineWidth,
      borderColor: colors.border,
      overflow: 'hidden',
      ...Platform.select({
        ios: {
          shadowColor: elevation.shadowColor,
          // Upward: the sheet floats over the camera, not over a card below it.
          shadowOffset: { width: 0, height: -elevation.shadowOffsetY },
          shadowOpacity: elevation.shadowOpacity,
          shadowRadius: elevation.shadowRadius,
        },
        android: { elevation: elevation.androidElevation + 2 },
        default: {},
      }),
    },
    handleRow: {
      minHeight: touch.primary,
      flexDirection: 'row',
      alignItems: 'center',
      gap: spacing.sm,
      paddingHorizontal: spacing.lg,
      paddingTop: spacing.md,
    },
    // El pill va en un contenedor a lo ancho: `alignSelf` sobre un hijo
    // absoluto no es confiable en Yoga.
    grabberWrap: {
      position: 'absolute',
      top: spacing.xs,
      left: 0,
      right: 0,
      alignItems: 'center',
    },
    grabber: {
      width: spacing.xxl + spacing.sm,
      height: spacing.xs,
      borderRadius: spacing.radiusPill,
      backgroundColor: colors.border,
    },
    title: {
      ...typography.bodyStrong,
      color: colors.text,
      flexShrink: 1,
    },
    count: {
      ...typography.title,
      color: colors.primary,
      fontVariant: ['tabular-nums'],
    },
    countUnit: {
      ...typography.caption,
      color: colors.muted,
    },
    spacer: { flex: 1 },
    header: {
      paddingHorizontal: spacing.lg,
      paddingTop: spacing.sm,
      paddingBottom: spacing.md,
      gap: spacing.sm,
    },
    list: { flex: 1 },
    listContent: {
      paddingHorizontal: spacing.lg,
      paddingBottom: spacing.lg,
    },
    loader: { marginTop: spacing.lg },
  });
}

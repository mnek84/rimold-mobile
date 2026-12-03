import { Ionicons } from '@expo/vector-icons';
import { Marker } from '@maplibre/maplibre-react-native';
import { memo, useMemo } from 'react';
import { StyleSheet, Text, View } from 'react-native';

import type { RouteStopView } from '@core/api/routes';
import { toLngLat } from '@core/geo/coordinates';
import { useTheme, type AppTheme } from '@theme';

import { stopVisualKind, stopVisualStyle, type StopVisualKind } from './stopPresentation';

const BASE_SIZE = 34;
const SELECTED_SIZE = 46;

type Props = {
  stop: RouteStopView & { latitude: number; longitude: number };
  selected: boolean;
  onPress: (stopId: string) => void;
};

/**
 * El pin de una parada.
 *
 * Es una vista de React de verdad: MapLibre la posiciona sobre la proyección
 * del mapa en vez de rasterizarla. La versión anterior, sobre react-native-maps,
 * necesitaba `tracksViewChanges` con una ventana de 400 ms —prendido convertía
 * cada marcador en bitmap en cada frame y con 45 paradas el mapa dejaba de
 * responder al arrastre; apagado de entrada Android dibujaba el pin vacío
 * porque la tipografía de íconos no había cargado—. Acá no hay paso de bitmap,
 * así que no hay nada que sincronizar.
 *
 * El apilamiento va por `zIndex` de estilo: `MLRNMarkerViewManager` lo recibe
 * como prop de vista estándar y lo aplica como `translationZ`. Ordenar la
 * lista en su lugar obligaría a recrear vistas nativas en cada selección.
 */
/** Lo pendiente y lo seleccionado se dibujan encima de lo cerrado. */
function markerZIndex(kind: StopVisualKind, selected: boolean): number {
  if (selected) return 100;
  if (kind === 'active') return 60;
  if (kind === 'pending') return 40;
  return 10;
}

function StopMarkerComponent({ stop, selected, onPress }: Props) {
  const theme = useTheme();
  const styles = useMemo(() => createStyles(theme), [theme]);

  const kind = stopVisualKind(stop);
  const visual = stopVisualStyle(theme, kind, stop.addressTypeCode);
  const size = selected ? SELECTED_SIZE : BASE_SIZE;

  const count = stop.shipmentCount ?? 1;
  const hasFlex = stop.hasFlex === true;
  const hasWindow = stop.deliveryWindow != null;

  return (
    <Marker
      id={stop.id}
      lngLat={toLngLat(stop)}
      anchor="center"
      style={{ zIndex: markerZIndex(kind, selected) }}
      onPress={() => onPress(stop.id)}
    >
      <View
        style={[
          styles.pin,
          {
            width: size,
            height: size,
            borderRadius: size / 2,
            backgroundColor: visual.fill,
            borderColor: visual.ring,
          },
          selected && styles.pinSelected,
        ]}
      >
        <Ionicons name={visual.icon} size={selected ? 24 : 17} color={visual.iconColor} />
        {/*
          Dos marcas aparte en vez de otro color: el relleno ya es el estado y
          el ícono el tipo de domicilio. Arriba a la derecha, cuántos envíos
          hay en el punto; abajo a la izquierda, "F" si alguno es Flex (lo
          entrega la app de Mercado Libre).
        */}
        {count > 1 ? (
          <View style={styles.countBadge}>
            <Text style={styles.countText} maxFontSizeMultiplier={1.3}>
              {count}
            </Text>
          </View>
        ) : null}
        {hasFlex ? (
          <View style={styles.flexBadge}>
            <Text style={styles.flexText} maxFontSizeMultiplier={1.3}>
              F
            </Text>
          </View>
        ) : null}
        {/* Tercera marca, arriba a la izquierda: ventana horaria cargada. */}
        {hasWindow ? (
          <View style={styles.windowBadge}>
            <Ionicons name="time" size={11} color={styles.windowIconColor.color} />
          </View>
        ) : null}
      </View>
    </Marker>
  );
}

export const StopMarker = memo(StopMarkerComponent);

function createStyles(t: AppTheme) {
  const { colors, spacing, typography } = t;
  return StyleSheet.create({
    pin: {
      alignItems: 'center',
      justifyContent: 'center',
      borderWidth: 2.5,
      // Floats over the map: keeps a neutral shadow.
      shadowColor: colors.shadow,
      shadowOpacity: 0.3,
      shadowRadius: 3,
      shadowOffset: { width: 0, height: 1 },
      elevation: 4,
    },
    pinSelected: {
      borderWidth: 3.5,
      borderColor: colors.mapInk,
    },
    countBadge: {
      position: 'absolute',
      top: -6,
      right: -6,
      // 20, not 18: the `micro` line (16) has to fit inside the 1.5 border.
      minWidth: 20,
      height: 20,
      paddingHorizontal: spacing.xs,
      borderRadius: spacing.radiusPill,
      backgroundColor: colors.mapInk,
      alignItems: 'center',
      justifyContent: 'center',
      borderWidth: 1.5,
      borderColor: colors.mapMarkerRing,
    },
    countText: {
      ...typography.micro,
      fontWeight: '700',
      color: colors.mapInkOn,
    },
    flexBadge: {
      position: 'absolute',
      bottom: -6,
      left: -6,
      width: 20,
      height: 20,
      borderRadius: spacing.xs,
      backgroundColor: colors.partnerFlex,
      alignItems: 'center',
      justifyContent: 'center',
      borderWidth: 1.5,
      borderColor: colors.mapMarkerRing,
    },
    flexText: {
      ...typography.micro,
      fontWeight: '800',
      color: colors.partnerFlexOn,
    },
    windowBadge: {
      position: 'absolute',
      top: -6,
      left: -6,
      width: 18,
      height: 18,
      borderRadius: spacing.radiusPill,
      backgroundColor: colors.mapMarkerRing,
      alignItems: 'center',
      justifyContent: 'center',
      borderWidth: 1.5,
      borderColor: colors.mapInk,
    },
    windowIconColor: {
      color: colors.mapInk,
    },
  });
}

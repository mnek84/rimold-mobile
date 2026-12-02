/**
 * Configuración del proveedor de mapa. Único lugar que lo conoce.
 *
 * El mapa se dibuja con MapLibre Native contra OpenFreeMap: tiles vectoriales
 * de OpenStreetMap, sin API key, sin registro y sin facturación. Reemplaza a
 * Google Maps (SDK para Android vía react-native-maps), que facturaba por
 * "Dynamic Maps" cada vez que un chofer abría la pantalla de ruta.
 *
 * OpenFreeMap permite uso comercial, pero NO ofrece SLA: es infraestructura
 * pública mantenida por donaciones. Si se degrada, `EXPO_PUBLIC_MAP_STYLE_URL`
 * apunta la app a una instancia propia (MapLibre + Planetiler, el mismo stack
 * es open source) sin tocar un solo componente.
 *
 * El web (admin/ y business/) tiene su propio proveedor —Leaflet sobre tiles
 * raster de OSM— y se configura aparte: los dos lados se mueven por separado.
 */
export const MAP_STYLE_URL =
  process.env.EXPO_PUBLIC_MAP_STYLE_URL ?? 'https://tiles.openfreemap.org/styles/liberty';

/**
 * Buenos Aires. Sólo se usa si no hay ni una parada dibujable: con paradas, el
 * encuadre lo decide `fitBounds` y esto no se llega a ver.
 */
export const FALLBACK_CENTER: [number, number] = [-58.3816, -34.6037];

/**
 * Equivale al `latitudeDelta: 0.12` que usaba react-native-maps (~0.12° de
 * alto en un viewport de teléfono son ~12 en la escala de zoom de Mercator).
 */
export const FALLBACK_ZOOM = 12;

/**
 * Margen del encuadre automático, en píxeles. Los valores grandes de arriba y
 * abajo dejan libres el header de progreso y la ficha de parada, que flotan
 * sobre el mapa: sin eso, las paradas de los extremos quedan tapadas.
 */
export const FIT_PADDING = { top: 190, right: 64, bottom: 320, left: 64 } as const;

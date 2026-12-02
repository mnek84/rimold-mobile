import polyline from '@mapbox/polyline';

/**
 * Decodifica una polilínea OSRM / Google (precisión 5) a posiciones GeoJSON.
 *
 * Devuelve `[longitude, latitude]`, el orden de GeoJSON y de MapLibre, que es
 * el inverso del que usa el resto de la app. Sale ya en ese formato para poder
 * entrar directo como geometría de un `LineString`: convertir 2.000 puntos en
 * cada render del mapa es trabajo que no hace falta hacer.
 */
export function decodeOsrmPolyline(encoded: string): [number, number][] {
  if (encoded.length === 0) {
    return [];
  }
  const pairs = polyline.decode(encoded, 5) as [number, number][];
  return pairs
    .filter(
      ([latitude, longitude]) =>
        Number.isFinite(latitude) &&
        Number.isFinite(longitude) &&
        latitude >= -90 &&
        latitude <= 90 &&
        longitude >= -180 &&
        longitude <= 180,
    )
    .map(([latitude, longitude]): [number, number] => [longitude, latitude]);
}

import { Platform, TurboModuleRegistry } from 'react-native';

/**
 * Si el binario nativo trae MapLibre.
 *
 * El mapa es código nativo: no existe en web y **no existe en Expo Go**, cuyo
 * binario sólo trae los módulos del SDK de Expo. react-native-maps sí venía
 * incluido, así que hasta la migración la app entera se podía abrir en Expo Go;
 * MapLibre no viene, y como `@maplibre/maplibre-react-native` hace
 * `TurboModuleRegistry.getEnforcing("MLRNCameraModule")` al importarse, basta
 * con que el módulo se evalúe para que la app muera antes del primer render.
 *
 * Por eso esto se consulta ANTES de importar la pantalla del mapa, y por eso
 * la importación de `InternalRouteContent` es diferida: un `import` normal se
 * evalúa al arrancar y se lleva puesta también a las pantallas que no tienen
 * nada que ver con el mapa.
 *
 * Se pregunta por el módulo nativo y no por "¿es Expo Go?": lo que importa es
 * si MapLibre está, no cómo se llama el entorno que lo trae o no.
 */
export const NATIVE_MAP_AVAILABLE: boolean =
  Platform.OS !== 'web' && TurboModuleRegistry.get('MLRNCameraModule') != null;

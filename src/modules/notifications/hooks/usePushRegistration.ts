import AsyncStorage from '@react-native-async-storage/async-storage';
import * as Notifications from 'expo-notifications';
import { useCallback, useEffect, useRef } from 'react';
import { AppState, type AppStateStatus } from 'react-native';

import { useAuthStore } from '@store/useAuthStore';

import { registerForPushNotifications } from '../lib/registerForPushNotifications';
import { usePushRegistrationStore } from '../state/pushRegistrationStore';

const CACHE_KEY = '@logistica/push_token_registration';

/** Re-postear el mismo token cada tanto alcanza para refrescar `last_seen_at`. */
const REFRESH_AFTER_MS = 12 * 60 * 60 * 1000;

type CachedRegistration = { token: string; postedAt: number };

async function readCache(): Promise<CachedRegistration | null> {
  try {
    const raw = await AsyncStorage.getItem(CACHE_KEY);
    if (raw === null) return null;
    const parsed = JSON.parse(raw) as Partial<CachedRegistration>;
    if (typeof parsed.token !== 'string' || typeof parsed.postedAt !== 'number') return null;
    return { token: parsed.token, postedAt: parsed.postedAt };
  } catch {
    return null;
  }
}

async function writeCache(token: string): Promise<void> {
  try {
    await AsyncStorage.setItem(CACHE_KEY, JSON.stringify({ token, postedAt: Date.now() }));
  } catch {
    // La caché es sólo higiene de red: si falla, el próximo intento re-postea.
  }
}

/**
 * Mantiene registrado el push token de este teléfono.
 *
 * El registro solía correr una sola vez, en la transición a autenticado. Si ese
 * único intento fallaba —permiso negado, sin red, token rotado después— el
 * equipo quedaba sin token para siempre, y un chofer con dos teléfonos recibía
 * las notificaciones en uno solo. Por eso hay tres disparadores:
 *
 *  1. Transición a autenticado (login o restore de sesión).
 *  2. Vuelta de la app a primer plano — cubre el caso real de conceder el
 *     permiso desde Ajustes y volver sin cerrar la app.
 *  3. `addPushTokenListener` — cubre la rotación del token por parte de Expo.
 *
 * El POST del backend es idempotente, así que un intento de más es inocuo; la
 * caché en AsyncStorage existe sólo para no pegarle en cada foreground.
 */
export function usePushRegistration(): void {
  const isAuthenticated = useAuthStore((s) => s.isAuthenticated);
  const setResult = usePushRegistrationStore((s) => s.setResult);

  // Evita solapar dos intentos (p. ej. foreground justo después del login).
  const inFlight = useRef(false);

  const sync = useCallback(async () => {
    if (inFlight.current) return;
    inFlight.current = true;
    try {
      const result = await registerForPushNotifications();
      setResult(result);
      if (result.status === 'registered') {
        await writeCache(result.token);
      }
    } finally {
      inFlight.current = false;
    }
  }, [setResult]);

  // 1. Transición a autenticado.
  useEffect(() => {
    if (!isAuthenticated) return;
    void sync();
  }, [isAuthenticated, sync]);

  // 2. Vuelta a primer plano.
  useEffect(() => {
    if (!isAuthenticated) return;

    const onChange = (next: AppStateStatus) => {
      if (next !== 'active') return;
      void (async () => {
        const { result } = usePushRegistrationStore.getState();
        // Reintentar siempre que el último intento no haya terminado bien: es
        // exactamente el caso del permiso recién concedido desde Ajustes.
        if (result === null || result.status !== 'registered') {
          await sync();
          return;
        }
        const cached = await readCache();
        if (cached === null || Date.now() - cached.postedAt > REFRESH_AFTER_MS) {
          await sync();
        }
      })();
    };

    const sub = AppState.addEventListener('change', onChange);
    return () => sub.remove();
  }, [isAuthenticated, sync]);

  // 3. Rotación del token por parte de Expo.
  useEffect(() => {
    if (!isAuthenticated) return;

    const sub = Notifications.addPushTokenListener(() => {
      // `sync()` vuelve a leer el token y lo manda con device_id/device_name,
      // así que no hace falta usar el valor del evento.
      void sync();
    });

    return () => sub.remove();
  }, [isAuthenticated, sync]);
}

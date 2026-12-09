import Constants from 'expo-constants';
import * as Notifications from 'expo-notifications';
import { Platform } from 'react-native';

import { getLinkedDeviceId } from '@core/device/linkedDeviceId';

import { registerPushToken } from './pushTokenApi';
import { setupNotificationChannels } from './setupNotificationChannels';

/**
 * Resultado del intento de registro.
 *
 * Antes esta función devolvía `string | null` y se tragaba cualquier falla: un
 * teléfono que negaba el permiso quedaba sin token para siempre y nadie se
 * enteraba — ése era el bug del chofer con dos equipos que recibía en uno solo.
 * El motivo viaja para que el caller pueda reintentar y avisarle al chofer.
 */
export type PushRegistrationResult =
  | { status: 'registered'; token: string }
  | { status: 'permission_denied' }
  | { status: 'unsupported' }
  | { status: 'error'; message: string };

function resolveProjectId(): string | undefined {
  return (
    (Constants.expoConfig?.extra?.eas as { projectId?: string } | undefined)?.projectId ??
    (Constants.easConfig as { projectId?: string } | undefined)?.projectId
  );
}

function resolvePlatform(): 'ios' | 'android' | 'web' {
  return Platform.OS === 'ios' || Platform.OS === 'android' ? Platform.OS : 'web';
}

/**
 * Nombre legible del equipo, para que el operador distinga un teléfono del otro
 * en el panel. `Constants.deviceName` es opcional según plataforma, así que cae
 * al nombre de la plataforma antes que mandar vacío.
 */
function resolveDeviceName(): string {
  const name = Constants.deviceName;
  if (typeof name === 'string' && name.trim() !== '') {
    return name.trim().slice(0, 128);
  }
  return resolvePlatform();
}

/**
 * Registro de push notifications con Expo:
 *  1. Pide permisos (Android 13+ los pide en runtime).
 *  2. Obtiene el ExpoPushToken con el projectId de `app.json` → `extra.eas.projectId`.
 *  3. Persiste el token en el backend con `POST /push-tokens`.
 *
 * Sigue sin lanzar nunca: devuelve el motivo en vez de romper el login. Lo que
 * cambió es que el motivo ya no se pierde.
 */
export async function registerForPushNotifications(): Promise<PushRegistrationResult> {
  try {
    await setupNotificationChannels();

    const settings = await Notifications.getPermissionsAsync();
    let granted = settings.status === 'granted';
    if (!granted) {
      const req = await Notifications.requestPermissionsAsync();
      granted = req.status === 'granted';
    }
    if (!granted) {
      return { status: 'permission_denied' };
    }

    const projectId = resolveProjectId();

    const tokenResult = await Notifications.getExpoPushTokenAsync(
      projectId ? { projectId } : undefined,
    );
    const expoToken = tokenResult.data;
    if (!expoToken) {
      return { status: 'unsupported' };
    }

    await registerPushToken({
      expo_token: expoToken,
      platform: resolvePlatform(),
      device_name: resolveDeviceName(),
      // Mismo identificador estable que usa el vínculo del login QR: así el
      // backend sabe que un token rotado reemplaza al anterior DE ESTE equipo,
      // sin tocar los tokens de los otros teléfonos del chofer.
      device_id: await getLinkedDeviceId(),
    });

    return { status: 'registered', token: expoToken };
  } catch (error) {
    return {
      status: 'error',
      message: error instanceof Error ? error.message : String(error),
    };
  }
}

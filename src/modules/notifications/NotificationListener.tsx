import type { JSX } from 'react';

import { PickupCancelledModal } from '@modules/pickups/components/PickupCancelledModal';

import { PushPermissionNotice } from './components/PushPermissionNotice';
import { UrgentAlertModal } from './components/UrgentAlertModal';
import { useNotificationListener } from './hooks/useNotificationListener';

/**
 * Instala los listeners de push (Expo + Reverb) mientras esté montado y
 * renderiza los modales bloqueantes globales. Debe montarse una sola vez,
 * dentro del árbol autenticado.
 */
export function NotificationListener(): JSX.Element {
  useNotificationListener();
  return (
    <>
      <UrgentAlertModal />
      <PushPermissionNotice />
      <PickupCancelledModal />
    </>
  );
}

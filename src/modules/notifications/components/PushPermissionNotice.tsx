import type { JSX } from 'react';
import { Linking, Modal, StyleSheet, Text, View } from 'react-native';

import { Button } from '@components/ui';
import { useTheme } from '@theme';

import { usePushRegistrationStore } from '../state/pushRegistrationStore';

/**
 * Avisa cuando este teléfono quedó sin notificaciones.
 *
 * A diferencia del gate de ubicación, no bloquea: el chofer puede trabajar sin
 * push. Lo que no puede es quedarse sin saber — un equipo con el permiso negado
 * no registra token y desaparece del panel, que es justo lo que hacía que un
 * chofer con dos teléfonos recibiera en uno solo sin que nadie lo notara.
 */
export function PushPermissionNotice(): JSX.Element | null {
  const theme = useTheme();
  const result = usePushRegistrationStore((s) => s.result);
  const dismissed = usePushRegistrationStore((s) => s.noticeDismissed);
  const dismissNotice = usePushRegistrationStore((s) => s.dismissNotice);

  if (dismissed || result === null || result.status !== 'permission_denied') {
    return null;
  }

  return (
    <Modal animationType="fade" statusBarTranslucent transparent visible>
      <View
        style={[
          styles.backdrop,
          { backgroundColor: theme.colors.scrim, paddingHorizontal: theme.spacing.xl },
        ]}
      >
        <View
          style={[
            styles.card,
            {
              backgroundColor: theme.colors.surface,
              borderColor: theme.colors.border,
              borderRadius: theme.spacing.radiusCard,
              padding: theme.spacing.xl,
              gap: theme.spacing.lg,
            },
          ]}
        >
          <Text style={[styles.title, theme.typography.title, { color: theme.colors.text }]}>
            Notificaciones desactivadas
          </Text>
          <Text style={[styles.body, theme.typography.body, { color: theme.colors.muted }]}>
            Este teléfono no va a recibir avisos de colectas ni mensajes del equipo. Activá las
            notificaciones en Ajustes y volvé a la app.
          </Text>
          <Button
            size="lg"
            icon="settings-outline"
            onPress={() => {
              void Linking.openSettings();
            }}
          >
            Abrir ajustes
          </Button>
          <Button size="lg" variant="ghost" onPress={dismissNotice}>
            Ahora no
          </Button>
        </View>
      </View>
    </Modal>
  );
}

const styles = StyleSheet.create({
  backdrop: {
    flex: 1,
    justifyContent: 'center',
  },
  card: {
    borderWidth: 1,
  },
  title: {
    textAlign: 'center',
  },
  body: {
    textAlign: 'center',
  },
});

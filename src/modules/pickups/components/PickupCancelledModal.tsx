import { Ionicons } from '@expo/vector-icons';
import { useEffect, useMemo, type JSX } from 'react';
import { Modal, StyleSheet, Text, Vibration, View } from 'react-native';

import { Button } from '@components/ui';
import { useTheme, type AppTheme } from '@theme';

import { usePickupCancelledStore } from '../store/pickupCancelledStore';

const CANCEL_VIBRATION_PATTERN = [0, 400, 200, 400];

/**
 * Modal bloqueante: el panel canceló una colecta que el chofer tenía en mano.
 *
 * No se cierra con el botón atrás. Un chofer puede estar manejando hacia el
 * cliente o con el scanner abierto, y la diferencia entre enterarse ahora y
 * enterarse al volver al listado es un viaje al pedo o bultos escaneados
 * contra una colecta que ya no existe.
 */
export function PickupCancelledModal(): JSX.Element {
  const theme = useTheme();
  const styles = useMemo(() => createStyles(theme), [theme]);
  const pending = usePickupCancelledStore((s) => s.pending);
  const dismiss = usePickupCancelledStore((s) => s.dismiss);

  useEffect(() => {
    if (pending == null) return;
    try {
      Vibration.vibrate(CANCEL_VIBRATION_PATTERN);
    } catch {
      /* Device sin vibrador: ignorar. */
    }
    return () => {
      try {
        Vibration.cancel();
      } catch {
        /* noop */
      }
    };
  }, [pending]);

  return (
    <Modal
      visible={pending != null}
      transparent
      animationType="fade"
      onRequestClose={() => {
        /* Bloqueado: requiere tap explícito en "Entendido". */
      }}
    >
      <View style={styles.backdrop}>
        <View style={styles.card}>
          <View style={styles.header}>
            <Ionicons name="close-circle" size={20} color={theme.colors.danger} />
            <Text style={styles.tag}>COLECTA CANCELADA</Text>
          </View>
          <View style={styles.content}>
            {pending ? (
              <>
                <Text style={styles.title}>
                  {pending.wasOnTheRoad
                    ? 'El panel canceló la colecta que estabas haciendo'
                    : 'El panel canceló una colecta que tenías asignada'}
                </Text>
                <Text style={styles.body}>
                  {pending.wasOnTheRoad
                    ? 'No escanees más bultos de esta colecta. Si ya estabas en el cliente, avisá al panel antes de levantar nada.'
                    : 'Ya no figura en tu listado. No hace falta que vayas.'}
                </Text>
                {pending.reason != null && pending.reason !== '' ? (
                  <Text style={styles.reason}>Motivo: {pending.reason}</Text>
                ) : null}
              </>
            ) : null}
            <Button variant="danger" size="lg" onPress={dismiss}>
              Entendido
            </Button>
          </View>
        </View>
      </View>
    </Modal>
  );
}

function createStyles(t: AppTheme) {
  const { colors, spacing, typography } = t;
  return StyleSheet.create({
    backdrop: {
      flex: 1,
      backgroundColor: colors.scrim,
      justifyContent: 'center',
      alignItems: 'center',
      paddingHorizontal: spacing.xl,
    },
    card: {
      width: '100%',
      maxWidth: 420,
      backgroundColor: colors.surface,
      borderRadius: spacing.radiusCard,
      borderWidth: 2,
      borderColor: colors.danger,
      overflow: 'hidden',
    },
    header: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: spacing.sm,
      paddingHorizontal: spacing.lg,
      paddingVertical: spacing.md,
      backgroundColor: colors.dangerSoft,
    },
    tag: {
      ...typography.captionStrong,
      fontWeight: '800',
      letterSpacing: 1,
      color: colors.danger,
    },
    content: {
      padding: spacing.lg,
    },
    title: {
      ...typography.subtitle,
      fontWeight: '700',
      color: colors.text,
      marginBottom: spacing.sm,
    },
    body: {
      ...typography.body,
      color: colors.text,
      marginBottom: spacing.md,
    },
    reason: {
      ...typography.body,
      color: colors.muted,
      marginBottom: spacing.lg,
    },
  });
}

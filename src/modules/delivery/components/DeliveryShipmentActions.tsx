import { Ionicons } from '@expo/vector-icons';
import { useMemo } from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';

import { useTheme, withAlpha, type AppTheme } from '@theme';

import { DELIVERY_DETAIL_ACTIONS } from '../deliveryDetailActions';
import { isDriverActionEnabled, type DriverActionKey } from '../deliveryStatus';

type Props = {
  effectiveStatusCode: string | null;
  onAction: (key: DriverActionKey) => void;
  /** `channel.driver_actions_allowed`; false en Flex (el estado lo informa Mercado Libre). */
  driverActionsAllowed?: boolean;
  /**
   * `channel.driver_failure_allowed`; true también en Flex. Por default sigue a
   * `driverActionsAllowed`, que es lo que respondía un backend anterior.
   */
  driverFailureAllowed?: boolean;
};

type ActionVariant = 'primary' | 'secondary' | 'success' | 'danger';

const ACTION_ICONS: Record<DriverActionKey, keyof typeof Ionicons.glyphMap> = {
  en_camino: 'navigate',
  cerca: 'location',
  entregado: 'checkmark-circle',
  fallido: 'close-circle',
};

type ActionLook = {
  backgroundColor: string;
  borderColor: string;
  iconColor: string;
  labelColor: string;
  sublabelColor: string;
};

function actionLook(t: AppTheme, variant: ActionVariant, enabled: boolean): ActionLook {
  const { colors } = t;

  if (!enabled) {
    return {
      backgroundColor: colors.surface,
      borderColor: colors.border,
      iconColor: colors.muted,
      labelColor: colors.muted,
      sublabelColor: 'transparent',
    };
  }

  switch (variant) {
    case 'primary':
      return {
        backgroundColor: colors.primary,
        borderColor: colors.primary,
        iconColor: colors.primaryOn,
        labelColor: colors.primaryOn,
        sublabelColor: colors.primaryOn,
      };
    case 'secondary':
      return {
        backgroundColor: colors.surface,
        borderColor: colors.borderStrong,
        iconColor: colors.text,
        labelColor: colors.text,
        sublabelColor: colors.muted,
      };
    case 'success':
      return {
        backgroundColor: colors.success,
        borderColor: colors.success,
        iconColor: colors.successOn,
        labelColor: colors.successOn,
        sublabelColor: colors.successOn,
      };
    case 'danger':
      return {
        backgroundColor: colors.danger,
        borderColor: colors.danger,
        iconColor: colors.dangerOn,
        labelColor: colors.dangerOn,
        sublabelColor: colors.dangerOn,
      };
  }
}

export function DeliveryShipmentActions({
  effectiveStatusCode,
  onAction,
  driverActionsAllowed = true,
  driverFailureAllowed = driverActionsAllowed,
}: Props) {
  const theme = useTheme();
  const styles = useMemo(() => createStyles(theme), [theme]);

  // Flex: no se ofrecen los botones que el servidor no va a aplicar. Mostrarlos
  // deshabilitados sin explicación sería peor que no mostrarlos. El fallido es
  // la excepción: la no entrega la ve el chofer y el servidor sí la registra.
  const actions = driverActionsAllowed
    ? DELIVERY_DETAIL_ACTIONS
    : DELIVERY_DETAIL_ACTIONS.filter((a) => a.key === 'fallido' && driverFailureAllowed);

  return (
    <View>
      <Text style={styles.sectionLabel}>ACCIONES DEL ENVÍO</Text>
      {!driverActionsAllowed ? (
        <Text style={styles.readOnlyNote}>
          La entrega de este envío se confirma en la app Mercado Libre Flex (usá «Abrir Mercado Libre
          Flex» de arriba): desde acá no se puede marcar en camino ni entregado.
          {driverFailureAllowed ? ' Si no pudiste entregarlo, reportalo acá para que vuelva al depósito.' : ''}
        </Text>
      ) : null}
      <View style={styles.buttonStack}>
        {actions.map((action) => {
          const enabled = isDriverActionEnabled(
            action.key,
            effectiveStatusCode,
            driverActionsAllowed,
            driverFailureAllowed,
          );
          const look = actionLook(theme, action.variant, enabled);
          const iconName = ACTION_ICONS[action.key];

          return (
            <Pressable
              key={action.key}
              accessibilityRole="button"
              accessibilityLabel={`${action.label}: ${action.sublabel}`}
              accessibilityState={{ disabled: !enabled }}
              disabled={!enabled}
              android_ripple={
                enabled ? { color: withAlpha(look.labelColor, 0.12), foreground: true } : undefined
              }
              style={({ pressed }) => [
                styles.actionBtn,
                { backgroundColor: look.backgroundColor, borderColor: look.borderColor },
                !enabled && styles.actionBtnDisabled,
                enabled && pressed && styles.actionBtnPressed,
              ]}
              onPress={() => onAction(action.key)}
            >
              <View style={styles.iconWrap}>
                <Ionicons name={iconName} size={28} color={look.iconColor} />
              </View>
              <View style={styles.textBlock}>
                <Text style={[styles.actionLabel, { color: look.labelColor }]}>
                  {action.label}
                </Text>
                {enabled ? (
                  <Text style={[styles.actionSublabel, { color: look.sublabelColor }]}>
                    {action.sublabel}
                  </Text>
                ) : null}
              </View>
              {enabled ? (
                <Ionicons name="chevron-forward" size={18} color={look.iconColor} style={styles.chevron} />
              ) : null}
            </Pressable>
          );
        })}
      </View>
    </View>
  );
}

function createStyles(t: AppTheme) {
  const { colors, spacing, typography, motion } = t;
  return StyleSheet.create({
    sectionLabel: {
      ...typography.captionStrong,
      color: colors.muted,
      letterSpacing: 1,
      marginBottom: spacing.md,
    },
    readOnlyNote: {
      ...typography.body,
      color: colors.muted,
      marginBottom: spacing.lg,
    },
    buttonStack: {
      gap: spacing.sm,
    },
    actionBtn: {
      flexDirection: 'row',
      alignItems: 'center',
      minHeight: 68,
      paddingVertical: spacing.md,
      paddingHorizontal: spacing.lg,
      borderRadius: spacing.radiusLg,
      borderWidth: 1,
      overflow: 'hidden',
    },
    actionBtnDisabled: {
      opacity: motion.disabledOpacity,
    },
    actionBtnPressed: {
      opacity: motion.pressOpacityStrong,
      transform: [{ scale: motion.pressScale }],
    },
    iconWrap: {
      width: 40,
      alignItems: 'center',
      marginRight: spacing.md,
    },
    textBlock: {
      flex: 1,
      gap: spacing.xxs,
    },
    actionLabel: {
      ...typography.subtitle,
      fontWeight: '700' as const,
    },
    actionSublabel: {
      ...typography.caption,
    },
    chevron: {
      marginLeft: spacing.sm,
      opacity: 0.7,
    },
  });
}

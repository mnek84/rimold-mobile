import { Ionicons } from '@expo/vector-icons';
import { pickPhotoFromGallery } from '@core/media/compressPhoto';
import { PhotoCaptureModal, type PhotoCaptureResult } from '@core/media/PhotoCaptureModal';
import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  ActivityIndicator,
  Alert,
  KeyboardAvoidingView,
  Modal,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  View,
} from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';

import { Banner, Button, Input } from '@components/ui';

import { TOAST_DELIVERY } from '@core/feedback/toastMessages';
import { showToast } from '@core/feedback/toastStore';
import { captureEventGeo } from '@core/location/captureEventGeo';
import { enqueueEvent, EventType } from '@core/sync';
import { useTheme, type AppTheme } from '@theme';

import { PhotoPreview } from '@components/PhotoPreview';
import { useDeliveryFailureReasonsQuery } from '@modules/delivery/hooks/useDeliveryFailureReasonsQuery';

type Props = {
  visible: boolean;
  shipmentId: string;
  onClose: () => void;
  onQueued: () => void;
};

export function DeliveryFailedModal({ visible, shipmentId, onClose, onQueued }: Props) {
  const theme = useTheme();
  const styles = useMemo(() => createStyles(theme), [theme]);

  const reasonsQuery = useDeliveryFailureReasonsQuery(visible);
  const options = reasonsQuery.data;

  const [selectedCode, setSelectedCode] = useState<string | null>(null);
  const [note, setNote] = useState('');
  const [photo, setPhoto] = useState<PhotoCaptureResult | null>(null);
  const [cameraOpen, setCameraOpen] = useState(false);
  const [galleryBusy, setGalleryBusy] = useState(false);

  useEffect(() => {
    if (!visible) {
      return;
    }
    setNote('');
    setPhoto(null);
    setCameraOpen(false);
    setGalleryBusy(false);
  }, [visible]);

  useEffect(() => {
    if (!visible || options == null || options.length === 0) {
      return;
    }
    setSelectedCode((prev) => {
      if (prev != null && options.some((r) => r.code === prev)) {
        return prev;
      }
      return options[0]?.code ?? null;
    });
  }, [visible, options]);

  const openCamera = useCallback(() => setCameraOpen(true), []);
  const closeCamera = useCallback(() => setCameraOpen(false), []);
  const handleCameraCapture = useCallback((result: PhotoCaptureResult) => {
    setPhoto(result);
    setCameraOpen(false);
  }, []);

  // Cámara y galería son caminos alternativos para el mismo adjunto: el chofer
  // que ya sacó la foto con la app de fotos no tiene por qué volver a sacarla.
  const handlePickFromGallery = useCallback(() => {
    if (galleryBusy) {
      return;
    }
    setGalleryBusy(true);
    void pickPhotoFromGallery(
      'Se necesita acceso a la galería para adjuntar la foto del intento de entrega.',
    )
      .then((result) => {
        if (result.ok) {
          setPhoto(result.photo);
        }
      })
      .catch((err) => {
        console.warn('[DeliveryFailedModal.pickFromGallery]', err);
        Alert.alert('Foto', 'No se pudo usar esa imagen. Probá con otra o sacá la foto.');
      })
      .finally(() => {
        setGalleryBusy(false);
      });
  }, [galleryBusy]);

  const clearPhoto = useCallback(() => setPhoto(null), []);

  const handleSubmit = useCallback(() => {
    const sid = shipmentId.trim();
    if (sid === '') {
      return;
    }
    if (photo == null || photo.dataUrl.trim() === '') {
      Alert.alert('Foto obligatoria', 'Adjuntá una foto del intento de entrega.');
      return;
    }
    const list = options ?? [];
    const opt = list.find((r) => r.code === selectedCode);
    if (opt == null) {
      Alert.alert(
        'Motivo requerido',
        reasonsQuery.isError
          ? 'No se pudieron cargar los motivos. Revisá la conexión e intentá de nuevo.'
          : 'Elegí un motivo de la lista.',
      );
      return;
    }

    const payload: Record<string, unknown> = {
      shipmentId: sid,
      failed_reason: opt.label,
      failed_reason_code: opt.code,
      photo: photo.dataUrl,
    };
    const noteTrim = note.trim();
    if (noteTrim !== '') {
      payload.failure_reason = noteTrim;
    }

    // El GPS no bloquea el registro: si el fix no llega, `captureEventGeo`
    // devuelve null y la no-entrega se encola igual. Un chofer frente a un
    // portón cerrado no puede quedarse esperando a que enganche el satélite.
    void captureEventGeo()
      .then((geo) => {
        if (geo != null) {
          payload.geo = geo;
        }
        return enqueueEvent({
          type: EventType.SHIPMENT_FAILED,
          payload,
        });
      })
      .then(() => {
        onQueued();
        onClose();
      })
      .catch(() => {
        showToast(TOAST_DELIVERY.sendError);
      });
  }, [
    note,
    onClose,
    onQueued,
    options,
    photo,
    reasonsQuery.isError,
    selectedCode,
    shipmentId,
  ]);

  return (
    <Modal visible={visible} animationType="slide" onRequestClose={onClose}>
      <SafeAreaView style={styles.safe} edges={['top', 'left', 'right', 'bottom']}>
        <KeyboardAvoidingView
          style={styles.flex}
          behavior={Platform.OS === 'ios' ? 'padding' : undefined}
        >
          <View style={styles.header}>
            <Text style={styles.headerTitle}>Entrega fallida</Text>
            <Button variant="ghost" onPress={onClose}>
              Cerrar
            </Button>
          </View>

          <ScrollView
            style={styles.scroll}
            contentContainerStyle={styles.scrollContent}
            keyboardShouldPersistTaps="handled"
          >
            <Text style={styles.sectionTitle}>Motivo</Text>
            {reasonsQuery.isLoading ? (
              <View style={styles.loadingRow}>
                <ActivityIndicator color={theme.colors.primary} />
                <Text style={styles.loadingHint}>Cargando motivos…</Text>
              </View>
            ) : reasonsQuery.isError ? (
              <Banner
                tone="danger"
                style={styles.errorHint}
                message="No se pudieron cargar los motivos. Cerrá y volvé a abrir, o revisá la conexión."
              />
            ) : (options?.length ?? 0) === 0 ? (
              <Banner
                tone="danger"
                style={styles.errorHint}
                message="No hay motivos activos. Pedí a operaciones que carguen el catálogo."
              />
            ) : (
              <View style={styles.reasonList} accessibilityRole="radiogroup">
                {(options ?? []).map((opt) => {
                  const selected = selectedCode === opt.code;
                  return (
                    <Pressable
                      key={opt.code}
                      accessibilityRole="radio"
                      accessibilityState={{ selected, checked: selected }}
                      onPress={() => setSelectedCode(opt.code)}
                      style={({ pressed }) => [
                        styles.reasonRow,
                        selected && styles.reasonRowSelected,
                        pressed && styles.pressed,
                      ]}
                    >
                      <Ionicons
                        name={selected ? 'radio-button-on' : 'radio-button-off'}
                        size={22}
                        color={selected ? theme.colors.danger : theme.colors.borderStrong}
                      />
                      <Text style={[styles.reasonLabel, selected && styles.reasonLabelSelected]}>
                        {opt.label}
                      </Text>
                    </Pressable>
                  );
                })}
              </View>
            )}

            <Text style={[styles.sectionTitle, styles.sectionSpaced]}>Nota (opcional)</Text>
            <Input
              style={styles.noteInput}
              value={note}
              onChangeText={setNote}
              placeholder="Detalles adicionales…"
              multiline
              numberOfLines={4}
              textAlignVertical="top"
            />

            <Text style={[styles.sectionTitle, styles.sectionSpaced]}>
              Foto <Text style={styles.requiredMark}>*</Text>
            </Text>
            <Text style={styles.hint}>
              Requerida como respaldo del intento de entrega. Sacala con la cámara o elegí una de la
              galería.
            </Text>
            <View style={styles.photoRow}>
              <Button
                variant="secondary"
                icon="camera-outline"
                onPress={openCamera}
                disabled={galleryBusy}
              >
                {photo != null ? 'Cambiar foto' : 'Tomar foto'}
              </Button>
              <Button
                variant="secondary"
                icon="images-outline"
                onPress={handlePickFromGallery}
                loading={galleryBusy}
                disabled={galleryBusy}
              >
                {photo != null ? 'Cambiar por una de galería' : 'Elegir de galería'}
              </Button>
              {photo != null ? (
                <Button variant="ghost" icon="trash-outline" onPress={clearPhoto}>
                  Quitar
                </Button>
              ) : null}
            </View>
            {photo != null ? (
              <View style={styles.photoPreviewWrap}>
                <PhotoPreview uri={photo.previewUri} size={120} />
              </View>
            ) : null}

            <Button
              variant="danger"
              size="lg"
              icon="close-circle"
              style={styles.submitBtn}
              onPress={handleSubmit}
            >
              Registrar fallo
            </Button>
          </ScrollView>
        </KeyboardAvoidingView>
      </SafeAreaView>
      <PhotoCaptureModal
        visible={cameraOpen}
        onCapture={handleCameraCapture}
        onClose={closeCamera}
      />
    </Modal>
  );
}

function createStyles(t: AppTheme) {
  const { colors, spacing, typography, motion, touch } = t;
  return StyleSheet.create({
    safe: {
      flex: 1,
      backgroundColor: colors.background,
    },
    flex: {
      flex: 1,
    },
    header: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
      paddingLeft: spacing.lg,
      paddingRight: spacing.xs,
      paddingVertical: spacing.xs,
      borderBottomWidth: 1,
      borderBottomColor: colors.border,
      backgroundColor: colors.surface,
    },
    headerTitle: {
      ...typography.subtitle,
      color: colors.text,
      flex: 1,
    },
    scroll: {
      flex: 1,
    },
    scrollContent: {
      padding: spacing.lg,
      paddingBottom: spacing.xxl + spacing.lg,
    },
    sectionTitle: {
      ...typography.captionStrong,
      color: colors.muted,
      marginBottom: spacing.sm,
      textTransform: 'uppercase',
      letterSpacing: 0.5,
    },
    sectionSpaced: {
      marginTop: spacing.xl,
    },
    requiredMark: {
      color: colors.danger,
    },
    hint: {
      ...typography.body,
      color: colors.muted,
      marginBottom: spacing.sm,
    },
    loadingRow: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: spacing.md,
      paddingVertical: spacing.lg,
    },
    loadingHint: {
      ...typography.body,
      color: colors.muted,
    },
    errorHint: {
      marginBottom: spacing.sm,
    },
    reasonList: {
      gap: spacing.sm,
    },
    reasonRow: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: spacing.md,
      minHeight: touch.min,
      paddingVertical: spacing.md,
      paddingHorizontal: spacing.md,
      borderRadius: spacing.radiusLg,
      borderWidth: 1,
      borderColor: colors.borderStrong,
      backgroundColor: colors.surface,
    },
    reasonRowSelected: {
      borderColor: colors.danger,
      backgroundColor: colors.dangerSoft,
      borderWidth: 2,
    },
    reasonLabel: {
      ...typography.bodyStrong,
      color: colors.text,
      flex: 1,
    },
    reasonLabelSelected: {
      fontWeight: '700',
    },
    noteInput: {
      minHeight: 100,
    },
    photoRow: {
      flexDirection: 'row',
      flexWrap: 'wrap',
      gap: spacing.sm,
      marginTop: spacing.xs,
    },
    photoPreviewWrap: {
      marginTop: spacing.sm,
    },
    submitBtn: {
      marginTop: spacing.xl + spacing.sm,
    },
    pressed: {
      opacity: motion.pressOpacityStrong,
      transform: [{ scale: motion.pressScale }],
    },
  });
}

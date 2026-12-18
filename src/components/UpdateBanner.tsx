import React from 'react';
import { View, Text, Pressable, StyleSheet } from 'react-native';
import { Download, X } from 'lucide-react-native';
import { useTheme } from '../theme/ThemeContext';
import { openTrustedUrl } from '../utils/safeLink';
import { NativeUpdateInfo } from '../hooks/useAppUpdates';

interface Props {
  info: NativeUpdateInfo;
  onDismiss: () => void;
}

/** Shown when a new APK (native change) is published; OTA updates never need this. */
export const UpdateBanner: React.FC<Props> = ({ info, onDismiss }) => {
  const { theme } = useTheme();
  return (
    <View style={[styles.wrap, { backgroundColor: theme.card, borderColor: theme.line }]}>
      <Pressable style={styles.main} onPress={() => openTrustedUrl(info.apkUrl)} accessibilityRole="button">
        <Download size={18} color={theme.accent} strokeWidth={2.2} />
        <View style={styles.texts}>
          <Text style={[styles.title, { color: theme.text }]}>New version available</Text>
          <Text style={[styles.sub, { color: theme.muted }]}>Tap to download and install the latest app</Text>
        </View>
      </Pressable>
      <Pressable onPress={onDismiss} hitSlop={12} accessibilityLabel="Dismiss update notice">
        <X size={18} color={theme.muted} />
      </Pressable>
    </View>
  );
};

const styles = StyleSheet.create({
  wrap: {
    flexDirection: 'row',
    alignItems: 'center',
    marginHorizontal: 12,
    marginTop: 8,
    paddingVertical: 10,
    paddingHorizontal: 12,
    borderRadius: 12,
    borderWidth: StyleSheet.hairlineWidth,
    gap: 10,
  },
  main: { flex: 1, flexDirection: 'row', alignItems: 'center', gap: 10 },
  texts: { flex: 1 },
  title: { fontSize: 14, fontWeight: '600' },
  sub: { fontSize: 12, marginTop: 2 },
});

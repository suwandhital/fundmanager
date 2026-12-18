import React, { useCallback, useEffect, useRef, useState } from 'react';
import { View, Text, Pressable, StyleSheet } from 'react-native';
import { Lock } from 'lucide-react-native';
import { useAuth } from '../context/AuthContext';
import { useTheme } from '../theme/ThemeContext';

/** Covers a signed-in account until the device owner proves who they are. */
export const LockScreen: React.FC = () => {
  const { unlock, logout } = useAuth();
  const { theme } = useTheme();
  const [error, setError] = useState('');
  const busyRef = useRef(false);

  const tryUnlock = useCallback(async () => {
    if (busyRef.current) return;
    busyRef.current = true;
    try {
      const res = await unlock();
      setError(res.success ? '' : res.error || 'Could not unlock');
    } finally {
      busyRef.current = false;
    }
  }, [unlock]);

  // Prompt straight away; the button is there for retries.
  useEffect(() => {
    const timer = setTimeout(tryUnlock, 300);
    return () => clearTimeout(timer);
  }, [tryUnlock]);

  return (
    <View style={[styles.wrap, { backgroundColor: theme.bg }]}>
      <Lock size={36} color={theme.accent} strokeWidth={2} />
      <Text style={[styles.title, { color: theme.text }]}>FundManager is locked</Text>
      <Text style={[styles.sub, { color: error ? theme.expense : theme.muted }]}>{error || 'Confirm it is you to continue'}</Text>
      <Pressable style={[styles.button, { backgroundColor: theme.text }]} onPress={tryUnlock} accessibilityRole="button">
        <Text style={[styles.buttonText, { color: theme.bg }]}>Unlock</Text>
      </Pressable>
      <Pressable style={styles.link} onPress={logout} accessibilityRole="button">
        <Text style={[styles.linkText, { color: theme.muted }]}>Sign in with password instead</Text>
      </Pressable>
    </View>
  );
};

const styles = StyleSheet.create({
  wrap: { flex: 1, alignItems: 'center', justifyContent: 'center', padding: 32, gap: 10 },
  title: { fontSize: 20, fontWeight: '700', marginTop: 8 },
  sub: { fontSize: 14, textAlign: 'center', marginBottom: 16 },
  button: { minHeight: 48, minWidth: 200, borderRadius: 12, alignItems: 'center', justifyContent: 'center' },
  buttonText: { fontSize: 15, fontWeight: '600' },
  link: { minHeight: 44, justifyContent: 'center' },
  linkText: { fontSize: 13 },
});

import React, { useState } from 'react';
import { View, Text, StyleSheet, Pressable } from 'react-native';
import { useAuth } from '../context/AuthContext';
import { useTransactions } from '../context/TransactionContext';
import { useLoans } from '../context/LoanContext';
import { useTheme } from '../theme/ThemeContext';
import { confirmAction } from '../utils/confirm';
import { Moon, Sun, LogOut, User as UserIcon, Cloud, CloudOff, RefreshCw } from 'lucide-react-native';
import { ProfileSheet } from './ProfileSheet';

export const Header: React.FC = () => {
  const { user, logout, isCloudAccount } = useAuth();
  const tx = useTransactions();
  const loans = useLoans();
  const { theme, themeMode, toggleTheme } = useTheme();
  const [profileVisible, setProfileVisible] = useState(false);

  const displayName = user?.name || user?.email?.split('@')[0] || 'User';
  const pending = tx.unsyncedCount + loans.unsyncedCount;
  const syncing = pending > 0 && (tx.isSyncing || loans.isSyncing);
  const status = !isCloudAccount
    ? 'Saved on this device only'
    : syncing
      ? 'Saving…'
      : pending > 0
        ? `${pending} change${pending === 1 ? '' : 's'} waiting to sync`
        : 'All changes saved';
  const StatusIcon = !isCloudAccount ? CloudOff : pending > 0 ? RefreshCw : Cloud;

  const syncAll = async () => {
    const result = await tx.syncNow();
    if (result.status === 'ok') loans.syncLoansNow(true);
  };

  const askLogout = () => confirmAction(
    'Log out?',
    pending > 0 && isCloudAccount
      ? `${pending} change${pending === 1 ? ' has' : 's have'} not reached the cloud yet. They stay on this device and sync the next time you sign in here.`
      : 'You will need your password or fingerprint to sign in again.',
    'Log out',
    logout
  );

  const button = [styles.iconBtn, { backgroundColor: theme.card, borderColor: theme.line }];

  return (
    <View style={styles.header}>
      <View style={styles.titleWrap}>
        <Text style={[styles.userName, { color: theme.text }]} numberOfLines={1}>{displayName}</Text>
        <Pressable style={styles.status} onPress={syncAll} hitSlop={10} accessibilityRole="button" accessibilityLabel={`${status}. Tap to sync now`}>
          <StatusIcon size={12} color={pending > 0 ? theme.accent : theme.muted} strokeWidth={2.2} />
          <Text style={[styles.statusText, { color: pending > 0 ? theme.accent : theme.muted }]} numberOfLines={1}>{status}</Text>
        </Pressable>
      </View>

      <View style={styles.actions}>
        <Pressable style={button} onPress={toggleTheme} accessibilityRole="button" accessibilityLabel={themeMode === 'dark' ? 'Use light theme' : 'Use dark theme'}>
          {themeMode === 'dark' ? <Sun size={17} color={theme.text} /> : <Moon size={17} color={theme.text} />}
        </Pressable>
        <Pressable style={button} onPress={() => setProfileVisible(true)} accessibilityRole="button" accessibilityLabel="Profile and security">
          <UserIcon size={17} color={theme.text} />
        </Pressable>
        <Pressable style={button} onPress={askLogout} accessibilityRole="button" accessibilityLabel="Log out">
          <LogOut size={17} color={theme.text} />
        </Pressable>
      </View>

      <ProfileSheet visible={profileVisible} onClose={() => setProfileVisible(false)} />
    </View>
  );
};

const styles = StyleSheet.create({
  header: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', paddingHorizontal: 16, paddingTop: 12, paddingBottom: 10, gap: 12 },
  titleWrap: { flex: 1, minWidth: 0 },
  userName: { fontSize: 17, fontWeight: '700', letterSpacing: -0.2 },
  status: { flexDirection: 'row', alignItems: 'center', gap: 5, marginTop: 2 },
  statusText: { fontSize: 11.5, flexShrink: 1 },
  actions: { flexDirection: 'row', gap: 8, alignItems: 'center' },
  iconBtn: { width: 42, height: 42, alignItems: 'center', justifyContent: 'center', borderWidth: 1 },
});

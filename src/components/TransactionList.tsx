import React, { useState } from 'react';
import { View, Text, StyleSheet, TouchableOpacity, FlatList, Modal, TextInput, ActivityIndicator, RefreshControl, KeyboardAvoidingView, Platform } from 'react-native';
import { openTrustedUrl } from '../utils/safeLink';
import { useTransactions } from '../context/TransactionContext';
import { useAuth } from '../context/AuthContext';
import { useTheme } from '../theme/ThemeContext';
import { Transaction } from '../types';
import { ThemeColors } from '../theme/colors';
import { ToastInModal } from '../context/ToastContext';
import { num, fmtDate, fmtTime, hexToRgba } from '../utils/formatters';
import { Mail, Send, X, ArrowUp, ArrowDown, ArrowUpRight } from 'lucide-react-native';

interface TransactionListProps {
  /** Scrolls away with the list, so the list can use the whole screen. */
  header?: React.ReactElement;
  onSelectTransaction: (tx: Transaction) => void;
}

const keyOf = (tx: Transaction) => tx.id;

/** Memoised: typing in search or syncing one item must not redraw every row. */
const TxRow = React.memo(function TxRow({ tx, theme, onPress }: { tx: Transaction; theme: ThemeColors; onPress: (tx: Transaction) => void }) {
  const isIncome = tx.type === 'income';
  const color = isIncome ? theme.income : theme.expense;
  const Arrow = isIncome ? ArrowUp : ArrowDown;
  return (
    <TouchableOpacity
      style={[styles.txRow, { backgroundColor: theme.card, borderColor: theme.line }]}
      onPress={() => onPress(tx)}
      activeOpacity={0.7}
      accessibilityRole="button"
      accessibilityLabel={`${isIncome ? 'Income' : 'Expense'} ${num(tx.amount)} rupees, ${tx.note || tx.category}, ${fmtDate(tx.date)}`}
    >
      <View style={[styles.txIcon, { backgroundColor: hexToRgba(color, 0.13) }]}>
        <Arrow size={15} color={color} strokeWidth={2.4} />
      </View>
      <View style={styles.txMain}>
        <Text style={[styles.txNote, { color: theme.text }]} numberOfLines={1}>{tx.note || tx.category}</Text>
        <View style={styles.txMeta}>
          <Text style={[styles.metaText, { color: theme.muted }]} numberOfLines={1}>
            {fmtDate(tx.date)} · {fmtTime(tx.time || tx.createdAt)} · {tx.category}
          </Text>
          {!tx.synced && <View style={[styles.unsyncedDot, { backgroundColor: theme.accent }]} accessibilityLabel="Waiting to sync" />}
        </View>
      </View>
      <Text style={[styles.txAmount, { color }]}>{isIncome ? '+' : '−'}{num(tx.amount)}</Text>
    </TouchableOpacity>
  );
});

export const TransactionList: React.FC<TransactionListProps> = ({
  onSelectTransaction,
  header,
}) => {
  const {
    filteredTransactions,
    transactions,
    isExporting,
    emailStatement,
    typeFilter,
    search,
    fromDate,
    toDate,
    setSearch,
    setTypeFilter,
    clearDates,
    syncNow,
  } = useTransactions();
  const { user } = useAuth();
  const { theme } = useTheme();

  const [refreshing, setRefreshing] = useState(false);
  const [showExportModal, setShowExportModal] = useState(false);
  const [recipientEmail, setRecipientEmail] = useState(user?.email || '');
  const [previewLink, setPreviewLink] = useState<string | null>(null);

  const countText = `${filteredTransactions.length} ${
    filteredTransactions.length === 1 ? 'transaction' : 'transactions'
  }`;

  const refresh = async () => {
    setRefreshing(true);
    try { await syncNow(); } finally { setRefreshing(false); }
  };

  const filtered = !!search.trim() || typeFilter !== 'all' || !!fromDate || !!toDate;
  const clearFilters = () => { setSearch(''); setTypeFilter('all'); clearDates(); };

  return (
    <View style={styles.container}>
      <FlatList
        data={filteredTransactions}
        keyExtractor={keyOf}
        renderItem={({ item }) => <TxRow tx={item} theme={theme} onPress={onSelectTransaction} />}
        showsVerticalScrollIndicator={false}
        contentContainerStyle={styles.flatListContent}
        keyboardShouldPersistTaps="handled"
        keyboardDismissMode="on-drag"
        initialNumToRender={10}
        windowSize={9}
        refreshControl={<RefreshControl refreshing={refreshing} onRefresh={refresh} tintColor={theme.muted} colors={[theme.accent]} />}
        ListHeaderComponent={
          <View style={styles.headerBlock}>
            {header}
            <View style={styles.sectionHead}>
              <View style={styles.headLeft}>
                <Text style={[styles.sectionTitle, { color: theme.text }]}>Transactions</Text>
                <Text style={[styles.countBadge, { color: theme.muted }]}>{countText}</Text>
              </View>
              {filteredTransactions.length > 0 && (
                <TouchableOpacity
                  style={[styles.exportBtn, { borderColor: theme.line, backgroundColor: theme.fieldBg }]}
                  onPress={() => {
                    setRecipientEmail(user?.email || '');
                    setPreviewLink(null);
                    setShowExportModal(true);
                  }}
                  activeOpacity={0.75}
                  hitSlop={8}
                  accessibilityRole="button"
                >
                  <Mail size={13} color={theme.text} strokeWidth={2} />
                  <Text style={[styles.exportBtnText, { color: theme.text }]}>Export PDF</Text>
                </TouchableOpacity>
              )}
            </View>
          </View>
        }
        ListEmptyComponent={
          <View style={[styles.emptyWrap, { backgroundColor: theme.card, borderColor: theme.line }]}>
            <Text style={[styles.emptyText, { color: theme.muted }]}>
              {transactions.length === 0 ? 'No transactions yet.\nTap + to add your first.' : 'Nothing matches your filters.'}
            </Text>
            {transactions.length > 0 && filtered && (
              <TouchableOpacity onPress={clearFilters} style={styles.clearBtn} accessibilityRole="button">
                <Text style={[styles.clearText, { color: theme.accent }]}>Clear filters</Text>
              </TouchableOpacity>
            )}
          </View>
        }
      />

      {/* Email PDF Export Modal — Sharp Boxy Modern Brutalist Design */}
      <Modal
        visible={showExportModal}
        transparent
        animationType="fade"
        onRequestClose={() => setShowExportModal(false)}
      >
        <KeyboardAvoidingView style={styles.modalOverlay} behavior={Platform.OS === 'ios' ? 'padding' : 'height'}>
          <View style={[styles.exportModalCard, { backgroundColor: theme.card, borderColor: theme.line }]}>
            <View style={styles.modalHeader}>
              <View style={styles.modalTitleRow}>
                <Mail size={16} color={theme.text} strokeWidth={2.4} />
                <Text style={[styles.modalTitle, { color: theme.text }]}>Export Statement PDF</Text>
              </View>
              <TouchableOpacity onPress={() => setShowExportModal(false)} hitSlop={{ top: 8, bottom: 8, left: 8, right: 8 }}>
                <X size={18} color={theme.muted} />
              </TouchableOpacity>
            </View>

            <Text style={[styles.modalDesc, { color: theme.muted }]}>
              A PDF statement of {countText} will be emailed to:
            </Text>

            <TextInput
              value={recipientEmail}
              onChangeText={setRecipientEmail}
              placeholder="recipient@example.com"
              placeholderTextColor={theme.muted}
              autoCapitalize="none"
              keyboardType="email-address"
              style={[
                styles.emailInput,
                { color: theme.text, borderColor: theme.line, backgroundColor: theme.fieldBg },
              ]}
            />

            <View style={[styles.filterNotice, { backgroundColor: theme.fieldBg, borderColor: theme.line }]}>
              <Text style={[styles.filterNoticeTitle, { color: theme.muted }]}>INCLUDED IN THE STATEMENT</Text>
              <Text style={[styles.filterNoticeText, { color: theme.text }]}>
                {typeFilter === 'all' ? 'Income and expenses' : typeFilter === 'income' ? 'Income only' : 'Expenses only'}{search.trim() ? ` • matching "${search.trim()}"` : ''} • {fromDate && toDate ? `${fromDate} to ${toDate}` : fromDate ? `From ${fromDate}` : toDate ? `Up to ${toDate}` : 'All dates'}
              </Text>
            </View>

            {previewLink && (
              <TouchableOpacity
                style={[styles.previewPill, { borderColor: theme.income }]}
                onPress={() => openTrustedUrl(previewLink)}
              >
                <Text style={[styles.previewPillText, { color: theme.income }]}>Open Email Preview & Download PDF</Text>
                <ArrowUpRight size={13} color={theme.income} />
              </TouchableOpacity>
            )}

            <View style={styles.modalActions}>
              <TouchableOpacity
                style={[styles.modalBtn, styles.cancelModalBtn, { borderColor: theme.line }]}
                onPress={() => setShowExportModal(false)}
                disabled={isExporting}
              >
                <Text style={[styles.modalBtnText, { color: theme.text }]}>Cancel</Text>
              </TouchableOpacity>

              <TouchableOpacity
                style={[styles.modalBtn, styles.sendModalBtn, { backgroundColor: theme.text }]}
                onPress={async () => {
                  const res = await emailStatement(recipientEmail);
                  if (res.success) {
                    if (res.previewUrl) {
                      setPreviewLink(res.previewUrl);
                    } else {
                      setShowExportModal(false);
                    }
                  }
                }}
                disabled={isExporting}
              >
                {isExporting ? (
                  <ActivityIndicator size="small" color={theme.card} />
                ) : (
                  <View style={styles.btnRow}>
                    <Send size={13} color={theme.card} strokeWidth={2.2} style={{ marginRight: 6 }} />
                    <Text style={[styles.modalBtnText, { color: theme.card, fontWeight: '700' }]}>Send Email</Text>
                  </View>
                )}
              </TouchableOpacity>
            </View>
          </View>
        </KeyboardAvoidingView>
        <ToastInModal />
      </Modal>
    </View>
  );
};

const styles = StyleSheet.create({
  container: {
    flex: 1,
    minHeight: 0,
  },
  sectionHead: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    marginBottom: 6,
    paddingHorizontal: 2,
  },
  headLeft: {
    flexDirection: 'row',
    alignItems: 'baseline',
    gap: 8,
  },
  sectionTitle: {
    fontSize: 12.5,
    fontWeight: '600',
    letterSpacing: -0.1,
  },
  countBadge: {
    fontSize: 11.5,
  },
  exportBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
    paddingHorizontal: 8,
    paddingVertical: 3.5,
    borderRadius: 0,
    borderWidth: 1,
  },
  exportBtnText: {
    fontSize: 11,
    fontWeight: '600',
    letterSpacing: 0.1,
  },
  headerBlock: { gap: 8 },
  clearBtn: { minHeight: 44, justifyContent: 'center', paddingHorizontal: 16 },
  clearText: { fontSize: 13.5, fontWeight: '700' },
  flatListContent: {
    paddingBottom: 88, // keeps the last row clear of the + button
  },
  txRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    paddingVertical: 9,
    paddingHorizontal: 12,
    minHeight: 56,
    borderWidth: 1,
    marginTop: -1, // neighbouring rows share one line
  },
  txIcon: {
    width: 30,
    height: 30,
    borderRadius: 0,
    alignItems: 'center',
    justifyContent: 'center',
    flexShrink: 0,
  },
  txMain: {
    flex: 1,
    minWidth: 0,
  },
  txNote: {
    fontSize: 14,
    fontWeight: '600',
    letterSpacing: -0.1,
  },
  txMeta: {
    flexDirection: 'row',
    alignItems: 'center',
    marginTop: 1,
    gap: 4,
  },
  metaText: {
    flexShrink: 1,
    fontSize: 11.5,
  },
  unsyncedDot: {
    width: 5,
    height: 5,
    borderRadius: 0,
    marginLeft: 2,
  },
  txAmount: {
    fontSize: 14,
    fontWeight: '600',
    letterSpacing: -0.2,
    flexShrink: 0,
  },
  emptyWrap: {
    paddingVertical: 32,
    paddingHorizontal: 16,
    alignItems: 'center',
    justifyContent: 'center',
    borderWidth: 1,
  },
  emptyText: {
    fontSize: 13,
    textAlign: 'center',
    lineHeight: 20,
  },
  modalOverlay: {
    flex: 1,
    backgroundColor: 'rgba(0,0,0,0.65)',
    alignItems: 'center',
    justifyContent: 'center',
    padding: 20,
  },
  exportModalCard: {
    width: '100%',
    maxWidth: 380,
    borderRadius: 0,
    borderWidth: 1.5,
    padding: 18,
    gap: 12,
  },
  modalHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
  },
  modalTitleRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
  },
  modalTitle: {
    fontSize: 15,
    fontWeight: '700',
    letterSpacing: -0.2,
  },
  modalDesc: {
    fontSize: 12,
    lineHeight: 17,
  },
  emailInput: {
    borderWidth: 1,
    borderRadius: 0,
    paddingHorizontal: 12,
    paddingVertical: 9,
    fontSize: 13.5,
  },
  filterNotice: {
    borderWidth: 1,
    borderRadius: 0,
    padding: 10,
    gap: 3,
  },
  filterNoticeTitle: {
    fontSize: 9.5,
    fontWeight: '700',
    letterSpacing: 0.5,
  },
  filterNoticeText: {
    fontSize: 11,
    lineHeight: 15,
  },
  previewPill: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 10,
    paddingVertical: 8,
    borderWidth: 1,
    borderRadius: 0,
  },
  previewPillText: {
    fontSize: 11.5,
    fontWeight: '700',
  },
  modalActions: {
    flexDirection: 'row',
    gap: 10,
    marginTop: 4,
  },
  modalBtn: {
    flex: 1,
    paddingVertical: 10,
    alignItems: 'center',
    justifyContent: 'center',
    borderRadius: 0,
  },
  cancelModalBtn: {
    borderWidth: 1,
  },
  sendModalBtn: {},
  modalBtnText: {
    fontSize: 13,
    fontWeight: '600',
  },
  btnRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
  },
});


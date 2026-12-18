import React, { useState } from 'react';
import {
  View,
  Text,
  StyleSheet,
  TouchableOpacity,
  Modal,
} from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useTheme } from '../theme/ThemeContext';
import { useAuth } from '../context/AuthContext';
import { useLoans } from '../context/LoanContext';
import { useToast } from '../context/ToastContext';
import { Header } from '../components/Header';
import { BalanceCard } from '../components/BalanceCard';
import { LineChart } from '../components/LineChart';
import { FilterBar } from '../components/FilterBar';
import { TransactionList } from '../components/TransactionList';
import { TransactionSheet } from '../components/TransactionSheet';
import { LoanSummaryCard } from '../components/LoanSummaryCard';
import { LoanList } from '../components/LoanList';
import { LoanSheet } from '../components/LoanSheet';
import { LoanDetailSheet } from '../components/LoanDetailSheet';
import { AnalysisView } from '../components/AnalysisView';
import { Transaction, Loan, LoanType } from '../types';
import { Plus, Fingerprint, CreditCard, ArrowDownLeft, ArrowUpRight, TrendingUp } from 'lucide-react-native';

type ActiveTab = 'transactions' | 'to_pay' | 'to_receive' | 'analysis';

const TABS: { key: ActiveTab; label: string; Icon: typeof CreditCard }[] = [
  { key: 'transactions', label: 'Home', Icon: CreditCard },
  { key: 'to_pay', label: 'To pay', Icon: ArrowDownLeft },
  { key: 'to_receive', label: 'To receive', Icon: ArrowUpRight },
  { key: 'analysis', label: 'Analysis', Icon: TrendingUp },
];

export const MainScreen: React.FC = () => {
  const { theme } = useTheme();
  const { shouldPromptBio, enableBiometric, dismissBioPrompt } = useAuth();
  const { toast } = useToast();
  const insets = useSafeAreaInsets();

  const [activeTab, setActiveTab] = useState<ActiveTab>('transactions');

  // Transaction Sheets State
  const [txSheetVisible, setTxSheetVisible] = useState(false);
  const [selectedTx, setSelectedTx] = useState<Transaction | null>(null);

  // Loan Sheets State
  const [loanSheetVisible, setLoanSheetVisible] = useState(false);
  const [loanDetailVisible, setLoanDetailVisible] = useState(false);
  // Only the id is kept, so the open sheet always shows the loan as it is now (payments, sync).
  const [selectedLoanId, setSelectedLoanId] = useState<string | null>(null);
  const { loans } = useLoans();
  const selectedLoan = loans.find(l => l.id === selectedLoanId) ?? null;
  const [loanToEdit, setLoanToEdit] = useState<Loan | null>(null);
  const [loanSheetDefaultType, setLoanSheetDefaultType] = useState<LoanType>('to_pay');

  // Open FAB depending on active tab
  const handleOpenAdd = () => {
    if (activeTab === 'transactions') {
      setSelectedTx(null);
      setTxSheetVisible(true);
    } else if (activeTab === 'to_pay' || activeTab === 'to_receive') {
      setLoanToEdit(null);
      setLoanSheetDefaultType(activeTab);
      setLoanSheetVisible(true);
    }
  };

  const handleSelectTx = (tx: Transaction) => {
    setSelectedTx(tx);
    setTxSheetVisible(true);
  };

  const handleSelectLoan = (loan: Loan) => {
    setSelectedLoanId(loan.id);
    setLoanDetailVisible(true);
  };

  const handleEditLoan = (loan: Loan) => {
    setLoanToEdit(loan);
    setLoanSheetDefaultType(loan.type);
    setLoanSheetVisible(true);
  };

  const handleEnableBio = async () => {
    const res = await enableBiometric();
    if (res.success) {
      toast('Biometric login enabled ✓');
    } else {
      toast(res.error ?? 'Could not enable biometric');
    }
  };

  const fabColor = activeTab === 'to_pay' ? theme.expense : activeTab === 'to_receive' ? theme.income : theme.text;

  return (
    <View style={[styles.root, { backgroundColor: theme.bg }]}>
      <Header />

      <View style={styles.content}>
        {activeTab === 'transactions' && (
          <TransactionList
            onSelectTransaction={handleSelectTx}
            header={
              <>
                <BalanceCard />
                <LineChart />
                <FilterBar />
              </>
            }
          />
        )}
        {(activeTab === 'to_pay' || activeTab === 'to_receive') && (
          <LoanList key={activeTab} type={activeTab} onSelectLoan={handleSelectLoan} header={<LoanSummaryCard type={activeTab} />} />
        )}
        {activeTab === 'analysis' && <AnalysisView />}

        {activeTab !== 'analysis' && (
          <TouchableOpacity
            style={[styles.fab, { backgroundColor: fabColor }]}
            onPress={handleOpenAdd}
            activeOpacity={0.88}
            accessibilityRole="button"
            accessibilityLabel={activeTab === 'transactions' ? 'Add transaction' : activeTab === 'to_pay' ? 'Add money you owe' : 'Add money owed to you'}
          >
            <Plus size={24} color={activeTab === 'transactions' ? theme.card : theme.onSignal} strokeWidth={2.4} />
          </TouchableOpacity>
        )}
      </View>

      <View style={[styles.nav, { backgroundColor: theme.card, borderTopColor: theme.line, paddingBottom: insets.bottom }]}>
        {TABS.map(({ key, label, Icon }) => {
          const active = activeTab === key;
          return (
            <TouchableOpacity
              key={key}
              style={[styles.navBtn, { borderTopColor: active ? theme.accent : 'transparent' }]}
              onPress={() => setActiveTab(key)}
              activeOpacity={0.7}
              accessibilityRole="tab"
              accessibilityLabel={label}
              accessibilityState={{ selected: active }}
            >
              <Icon size={20} color={active ? theme.accent : theme.muted} strokeWidth={2.2} />
              <Text style={[styles.navText, { color: active ? theme.text : theme.muted, fontWeight: active ? '700' : '500' }]} numberOfLines={1}>
                {label}
              </Text>
            </TouchableOpacity>
          );
        })}
      </View>

      {/* Transaction CRUD Sheet */}
      <TransactionSheet
        visible={txSheetVisible}
        onClose={() => {
          setTxSheetVisible(false);
          setSelectedTx(null);
        }}
        transactionToEdit={selectedTx}
      />

      {/* Loan Create / Edit Sheet */}
      <LoanSheet
        visible={loanSheetVisible}
        onClose={() => {
          setLoanSheetVisible(false);
          setLoanToEdit(null);
        }}
        loanToEdit={loanToEdit}
        defaultType={loanSheetDefaultType}
      />

      {/* Loan Detail & Child Repayments Sheet */}
      <LoanDetailSheet
        visible={loanDetailVisible}
        onClose={() => {
          setLoanDetailVisible(false);
          setSelectedLoanId(null);
        }}
        loan={selectedLoan}
        onEditLoan={handleEditLoan}
      />

      {/* Biometric setup prompt modal — asks user on each login until activated */}
      <Modal visible={shouldPromptBio} transparent animationType="fade" onRequestClose={dismissBioPrompt}>
        <View style={styles.modalOverlay}>
          <View
            style={[
              styles.modalCard,
              { backgroundColor: theme.card, borderColor: theme.line },
            ]}
          >
            <View style={[styles.modalIcon, { backgroundColor: theme.track }]}>
              <Fingerprint size={32} color={theme.text} strokeWidth={1.8} />
            </View>
            <Text style={[styles.modalTitle, { color: theme.text }]}>
              Enable Biometric Login
            </Text>
            <Text style={[styles.modalBody, { color: theme.muted }]}>
              Sign in instantly with your fingerprint or face recognition next time you open Suwan&apos;s FundManager.
            </Text>
            <TouchableOpacity
              style={[
                styles.modalBtn,
                { backgroundColor: theme.text },
              ]}
              onPress={handleEnableBio}
              activeOpacity={0.85}
            >
              <Fingerprint size={16} color={theme.card} strokeWidth={1.8} />
              <Text style={[styles.modalBtnText, { color: theme.card }]}>
                Enable Biometric
              </Text>
            </TouchableOpacity>
            <TouchableOpacity
              style={[
                styles.modalBtn,
                { backgroundColor: theme.track, marginTop: 8 },
              ]}
              onPress={dismissBioPrompt}
              activeOpacity={0.8}
            >
              <Text style={[styles.modalBtnText, { color: theme.muted }]}>
                Ask Me Later
              </Text>
            </TouchableOpacity>
          </View>
        </View>
      </Modal>
    </View>
  );
};

const styles = StyleSheet.create({
  root: {
    flex: 1,
  },
  content: { flex: 1, minHeight: 0, paddingHorizontal: 14 },
  nav: { flexDirection: 'row', borderTopWidth: 1 },
  navBtn: { flex: 1, minHeight: 56, alignItems: 'center', justifyContent: 'center', gap: 3, borderTopWidth: 2, marginTop: -1 },
  navText: { fontSize: 11 },
  fab: {
    position: 'absolute',
    right: 16,
    bottom: 16,
    width: 54,
    height: 54,
    alignItems: 'center',
    justifyContent: 'center',
    shadowColor: '#000',
    shadowOffset: { width: 0, height: 4 },
    shadowOpacity: 0.28,
    shadowRadius: 8,
    elevation: 6,
    zIndex: 99,
  },
  modalOverlay: {
    flex: 1,
    backgroundColor: 'rgba(0,0,0,0.6)',
    alignItems: 'center',
    justifyContent: 'center',
    padding: 24,
  },
  modalCard: {
    width: '100%',
    maxWidth: 340,
    borderRadius: 0,
    padding: 24,
    alignItems: 'center',
    borderWidth: 1,
  },
  modalIcon: {
    width: 60,
    height: 60,
    borderRadius: 0,
    alignItems: 'center',
    justifyContent: 'center',
    marginBottom: 16,
  },
  modalTitle: {
    fontSize: 18,
    fontWeight: '700',
    marginBottom: 8,
    textAlign: 'center',
  },
  modalBody: {
    fontSize: 13,
    lineHeight: 18,
    textAlign: 'center',
    marginBottom: 20,
  },
  modalBtn: {
    width: '100%',
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    paddingVertical: 12,
    borderRadius: 0,
    gap: 8,
  },
  modalBtnText: {
    fontSize: 14,
    fontWeight: '600',
  },
});


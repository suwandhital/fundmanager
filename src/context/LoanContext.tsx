import React, { createContext, useContext, useMemo, useCallback, ReactNode } from 'react';
import { Loan, LoanPayment, LoanType } from '../types';
import { useAuth } from './AuthContext';
import { useToast } from './ToastContext';
import { uid, sanitizeString, sanitizeAmount } from '../utils/crypto';
import { ymd, isValidYmd, money } from '../utils/formatters';
import { seedDemoLoans, migrateLoan } from '../utils/sampleData';
import { calculateLoanDetails } from '../utils/loanCalculations';
import { useSyncedCollection, SyncOutcome } from '../hooks/useSyncedCollection';

interface LoanTotals { totalPrincipal: number; totalInterest: number; totalOutstanding: number; activeCount: number; settledCount: number; }

interface LoanContextType {
  loans: Loan[]; toPayLoans: Loan[]; toReceiveLoans: Loan[]; toPayTotals: LoanTotals; toReceiveTotals: LoanTotals;
  isLoading: boolean; isSyncing: boolean; unsyncedCount: number;
  saveLoan: (loanData: { id?: string | null; type: LoanType; person: string; phone?: string; principal: number | string; startDate: string; dueDate?: string; interestRate: number | string; interestType: 'none' | 'monthly' | 'yearly'; note?: string }) => Promise<{ success: boolean; error?: string }>;
  deleteLoan: (id: string) => Promise<boolean>;
  addPayment: (loanId: string, payment: { amount: number | string; date: string; type: 'interest' | 'principal' | 'both'; principalPaid?: number | string; interestPaid?: number | string; note?: string }) => Promise<{ success: boolean; error?: string }>;
  deletePayment: (loanId: string, paymentId: string) => Promise<boolean>;
  toggleLoanStatus: (loanId: string) => Promise<boolean>;
  syncLoansNow: (silent?: boolean) => Promise<SyncOutcome>;
}

const LoanContext = createContext<LoanContextType | undefined>(undefined);

export const LoanProvider: React.FC<{ children: ReactNode }> = ({ children }) => {
  const { user } = useAuth();
  const { toast } = useToast();

  const {
    items: loans, isLoading, isSyncing, commit, removeItems, syncNow: runSync, getList,
  } = useSyncedCollection<Loan>({ kind: 'loans', user, sortKey: 'createdAt', migrate: migrateLoan, seedDemo: seedDemoLoans });

  // ── Filtered lists & totals ─────────────────────────────────────────────────
  const toPayLoans = useMemo(() => loans.filter(l => l.type === 'to_pay'), [loans]);
  const toReceiveLoans = useMemo(() => loans.filter(l => l.type === 'to_receive'), [loans]);

  const unsyncedCount = useMemo(() => loans.filter(l => !l.synced).length, [loans]);

  const computeTotals = useCallback((list: Loan[]): LoanTotals => {
    let tp = 0, ti = 0, to = 0, ac = 0, sc = 0;
    for (const l of list) {
      if (l.status === 'settled') { sc += 1; continue; }
      ac += 1;
      const d = calculateLoanDetails(l);
      tp += d.remainingPrincipal; ti += d.unpaidInterest; to += d.totalOutstanding;
    }
    const r = (n: number) => Math.round(n * 100) / 100;
    return { totalPrincipal: r(tp), totalInterest: r(ti), totalOutstanding: r(to), activeCount: ac, settledCount: sc };
  }, []);

  const toPayTotals = useMemo(() => computeTotals(toPayLoans), [toPayLoans, computeTotals]);
  const toReceiveTotals = useMemo(() => computeTotals(toReceiveLoans), [toReceiveLoans, computeTotals]);

  // ── CRUD: Loan ──────────────────────────────────────────────────────────────
  const saveLoan = useCallback(async (loanData: { id?: string | null; type: LoanType; person: string; phone?: string; principal: number | string; startDate: string; dueDate?: string; interestRate: number | string; interestType: 'none' | 'monthly' | 'yearly'; note?: string }) => {
    const personClean = sanitizeString(loanData.person, 60);
    if (!personClean) return { success: false, error: 'Person / Entity name is required' };

    const parsedPrincipal = sanitizeAmount(loanData.principal);
    if (!parsedPrincipal) return { success: false, error: 'Please enter a valid principal amount' };
    if (loanData.startDate && !isValidYmd(loanData.startDate)) return { success: false, error: 'Pick a valid start date' };
    if (loanData.dueDate && loanData.startDate && loanData.dueDate < loanData.startDate) return { success: false, error: 'The due date is before the start date' };

    const parsedRate = typeof loanData.interestRate === 'number' ? loanData.interestRate : parseFloat(String(loanData.interestRate || '0'));
    const cleanRate = isFinite(parsedRate) && !isNaN(parsedRate) && parsedRate >= 0 ? parsedRate : 0;
    if (cleanRate > 1000) return { success: false, error: 'Interest rate cannot be more than 1000%' };

    const isEditing = !!loanData.id;
    const now = Date.now();
    const fields = {
      type: loanData.type, person: personClean, phone: loanData.phone ? sanitizeString(loanData.phone, 30) : undefined,
      principal: parsedPrincipal, dueDate: loanData.dueDate || undefined, interestRate: cleanRate,
      interestType: loanData.interestType, note: loanData.note ? sanitizeString(loanData.note, 200) : '', updatedAt: now, synced: false,
    };

    if (isEditing) {
      const existing = getList().find(l => l.id === loanData.id);
      if (!existing) return { success: false, error: 'Loan not found' };
      const updated: Loan = { ...existing, ...fields, startDate: loanData.startDate || existing.startDate };
      commit(prev => prev.map(l => (l.id === updated.id ? updated : l)));
    } else {
      const created: Loan = { id: uid(), ...fields, startDate: loanData.startDate || ymd(new Date()), payments: [], status: 'active', createdAt: now };
      commit(prev => [created, ...prev]);
    }

    toast(isEditing ? 'Loan record updated' : 'Loan record added');
    return { success: true };
  }, [commit, getList, toast]);

  const deleteLoan = useCallback(async (id: string) => {
    removeItems([id]);
    toast('Loan record deleted');
    return true;
  }, [removeItems, toast]);

  // ── CRUD: Payment ───────────────────────────────────────────────────────────
  const addPayment = useCallback(async (loanId: string, payment: { amount: number | string; date: string; type: 'interest' | 'principal' | 'both'; principalPaid?: number | string; interestPaid?: number | string; note?: string }) => {
    const parsedAmount = sanitizeAmount(payment.amount);
    if (!parsedAmount) return { success: false, error: 'Please enter a valid payment amount' };

    const existingLoan = getList().find(l => l.id === loanId);
    if (!existingLoan) return { success: false, error: 'Loan not found' };

    const cleanDate = payment.date || ymd(new Date());
    if (cleanDate < existingLoan.startDate) return { success: false, error: 'The payment date is before the loan started' };
    if (cleanDate > ymd(new Date())) return { success: false, error: 'The payment date is in the future' };

    const owed = calculateLoanDetails({ ...existingLoan, status: 'active' });
    const limit = payment.type === 'principal' ? owed.remainingPrincipal : payment.type === 'both' ? owed.totalOutstanding : Infinity;
    if (parsedAmount > limit) return { success: false, error: `Only ${money(limit)} is left to pay${payment.type === 'principal' ? ' on the principal' : ''}` };

    const now = Date.now();
    let pPaid = typeof payment.principalPaid === 'number' ? payment.principalPaid : parseFloat(String(payment.principalPaid || 0));
    let iPaid = typeof payment.interestPaid === 'number' ? payment.interestPaid : parseFloat(String(payment.interestPaid || 0));

    if (payment.type === 'principal') { pPaid = parsedAmount; iPaid = 0; }
    else if (payment.type === 'interest') { iPaid = parsedAmount; pPaid = 0; }
    else if (payment.type === 'both' && pPaid + iPaid <= 0) {
      iPaid = Math.min(parsedAmount, owed.unpaidInterest);
      pPaid = Math.max(0, parsedAmount - iPaid);
    }

    const newPayment: LoanPayment = { id: uid(), loanId, date: cleanDate, amount: Math.round(parsedAmount * 100) / 100, type: payment.type, principalPaid: Math.round(pPaid * 100) / 100, interestPaid: Math.round(iPaid * 100) / 100, note: payment.note ? sanitizeString(payment.note, 120) : '', createdAt: now };
    const updatedPayments = [newPayment, ...(existingLoan.payments || [])];
    const updatedLoanTemp: Loan = { ...existingLoan, payments: updatedPayments, status: 'active' };
    const detailsAfter = calculateLoanDetails(updatedLoanTemp);
    const isNowSettled = detailsAfter.remainingPrincipal <= 0 && detailsAfter.unpaidInterest <= 0;

    const updatedLoan: Loan = { ...existingLoan, payments: updatedPayments, status: isNowSettled ? 'settled' : existingLoan.status, updatedAt: now, synced: false };
    commit(prev => prev.map(l => (l.id === loanId ? updatedLoan : l)));

    toast(isNowSettled ? 'Payment added — Loan is fully settled! 🎉' : 'Payment recorded');
    return { success: true };
  }, [commit, getList, toast]);

  const deletePayment = useCallback(async (loanId: string, paymentId: string) => {
    const existingLoan = getList().find(l => l.id === loanId);
    if (!existingLoan) return false;
    const updatedPayments = (existingLoan.payments || []).filter(p => p.id !== paymentId);
    const now = Date.now();
    const updatedLoanTemp: Loan = { ...existingLoan, payments: updatedPayments, status: 'active' };
    const details = calculateLoanDetails(updatedLoanTemp);
    const status = details.remainingPrincipal > 0 ? 'active' : existingLoan.status;
    const updatedLoan: Loan = { ...existingLoan, payments: updatedPayments, status, updatedAt: now, synced: false };
    commit(prev => prev.map(l => (l.id === loanId ? updatedLoan : l)));
    toast('Payment record removed');
    return true;
  }, [commit, getList, toast]);

  const toggleLoanStatus = useCallback(async (loanId: string) => {
    const existingLoan = getList().find(l => l.id === loanId);
    if (!existingLoan) return false;
    const newStatus = existingLoan.status === 'active' ? 'settled' : 'active';
    const now = Date.now();
    const updatedLoan: Loan = { ...existingLoan, status: newStatus, updatedAt: now, synced: false };
    commit(prev => prev.map(l => (l.id === loanId ? updatedLoan : l)));
    toast(newStatus === 'settled' ? 'Marked as settled ✓' : 'Marked as active');
    return true;
  }, [commit, getList, toast]);

  // ── Sync ────────────────────────────────────────────────────────────────────
  const syncLoansNow = useCallback(async (silent = false): Promise<SyncOutcome> => {
    const result = await runSync();
    if (!silent) {
      if (result.status === 'ok') toast('Loans synchronized with cloud ✓');
      else if (result.status === 'error') toast(`Sync failed: ${result.error}`);
      else if (result.reason === 'demo') toast('Demo mode: operates locally');
      else if (result.reason === 'local') toast('Sign in while online to enable cloud sync');
    }
    return result;
  }, [runSync, toast]);

  const value = useMemo(() => ({
    loans, toPayLoans, toReceiveLoans, toPayTotals, toReceiveTotals, isLoading, isSyncing, unsyncedCount, saveLoan, deleteLoan, addPayment, deletePayment, toggleLoanStatus, syncLoansNow,
  }), [
    loans, toPayLoans, toReceiveLoans, toPayTotals, toReceiveTotals, isLoading, isSyncing, unsyncedCount, saveLoan, deleteLoan, addPayment, deletePayment, toggleLoanStatus, syncLoansNow,
  ]);

  return (
    <LoanContext.Provider value={value}>
      {children}
    </LoanContext.Provider>
  );
};

export const useLoans = (): LoanContextType => {
  const context = useContext(LoanContext);
  if (!context) throw new Error('useLoans must be used within a LoanProvider');
  return context;
};


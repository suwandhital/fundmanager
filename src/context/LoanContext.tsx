import React, { createContext, useContext, useState, useEffect, useMemo, useCallback, ReactNode } from 'react';
import { Loan, LoanPayment, LoanType } from '../types';
import { useAuth, apiFetchWithTimeout } from './AuthContext';
import { useToast } from './ToastContext';
import { uid, sanitizeString } from '../utils/crypto';
import { ymd } from '../utils/formatters';
import { seedDemoLoans, migrateLoan } from '../utils/sampleData';
import { calculateLoanDetails } from '../utils/loanCalculations';
import { loadCollection, saveCollection } from '../utils/storage';
import { mergeRemoteAndLocal, sortByTime } from '../utils/syncMerge';

interface LoanTotals { totalPrincipal: number; totalInterest: number; totalOutstanding: number; activeCount: number; settledCount: number; }

interface LoanContextType {
  loans: Loan[]; toPayLoans: Loan[]; toReceiveLoans: Loan[]; toPayTotals: LoanTotals; toReceiveTotals: LoanTotals;
  isLoading: boolean; isSyncing: boolean;
  saveLoan: (loanData: { id?: string | null; type: LoanType; person: string; phone?: string; principal: number | string; startDate: string; dueDate?: string; interestRate: number | string; interestType: 'none' | 'monthly' | 'yearly'; note?: string }) => Promise<{ success: boolean; error?: string }>;
  deleteLoan: (id: string) => Promise<boolean>;
  addPayment: (loanId: string, payment: { amount: number | string; date: string; type: 'interest' | 'principal' | 'both'; principalPaid?: number | string; interestPaid?: number | string; note?: string }) => Promise<{ success: boolean; error?: string }>;
  deletePayment: (loanId: string, paymentId: string) => Promise<boolean>;
  toggleLoanStatus: (loanId: string) => Promise<boolean>;
  syncLoansNow: (silent?: boolean) => Promise<void>;
}

const LoanContext = createContext<LoanContextType | undefined>(undefined);

export const LoanProvider: React.FC<{ children: ReactNode }> = ({ children }) => {
  const { user } = useAuth();
  const { toast } = useToast();

  const [loans, setLoans] = useState<Loan[]>([]);
  const [isLoading, setIsLoading] = useState(true);
  const [isSyncing, setIsSyncing] = useState(false);

  // ── Load ────────────────────────────────────────────────────────────────────
  useEffect(() => {
    let isMounted = true;

    const loadData = async () => {
      if (!user) { if (isMounted) { setLoans([]); setIsLoading(false); } return; }

      const isDemo = user.email === 'demo@fund.local';
      try {
        const list = await loadCollection('loans', user.id, user.email, undefined, isDemo, seedDemoLoans);
        if (!isMounted) return;
        setLoans(sortByTime(list, 'createdAt'));
        setIsLoading(false);

        if (isDemo) return;

        const queryUrl = `/api/loans?userId=${encodeURIComponent(user.id)}&email=${encodeURIComponent(user.email)}`;
        const { data } = await apiFetchWithTimeout<{ loans: Loan[] }>(queryUrl, undefined, 8000);
        if (!isMounted || !data?.loans) return;

        const remoteList = data.loans.map(migrateLoan);
        let merged = loans;
        if (remoteList.length > 0) {
          merged = mergeRemoteAndLocal(loans, remoteList, 'updatedAt');
        } else if (loans.length > 0) {
          await apiFetchWithTimeout('/api/loans/sync', { userId: user.id, email: user.email, loans }, 8000).catch(() => {});
        }
        if (isMounted) {
          merged = sortByTime(merged, 'createdAt');
          setLoans(merged);
          await saveCollection('loans', user.id, user.email, merged).catch(() => {});
        }
      } catch (err) { console.error('Failed to load loans:', err); }
      finally { if (isMounted) setIsLoading(false); }
    };

    loadData();
    return () => { isMounted = false; };
  }, [user]);

  // ── Persist ─────────────────────────────────────────────────────────────────
  const persist = useCallback(async (list: Loan[]) => {
    if (!user) return;
    try { await saveCollection('loans', user.id, user.email, list); } catch (err) { console.error('Failed to persist loans:', err); }
  }, [user]);

  // ── Filtered lists & totals ─────────────────────────────────────────────────
  const toPayLoans = useMemo(() => loans.filter(l => l.type === 'to_pay'), [loans]);
  const toReceiveLoans = useMemo(() => loans.filter(l => l.type === 'to_receive'), [loans]);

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

    const parsedPrincipal = typeof loanData.principal === 'number' ? loanData.principal : parseFloat(loanData.principal);
    if (!isFinite(parsedPrincipal) || isNaN(parsedPrincipal) || parsedPrincipal <= 0) return { success: false, error: 'Please enter a valid principal amount' };

    const parsedRate = typeof loanData.interestRate === 'number' ? loanData.interestRate : parseFloat(String(loanData.interestRate || '0'));
    const cleanRate = isFinite(parsedRate) && !isNaN(parsedRate) && parsedRate >= 0 ? parsedRate : 0;

    const isEditing = !!loanData.id;
    const now = Date.now();
    let targetLoan: Loan; let updatedList: Loan[];

    if (isEditing) {
      const existing = loans.find(l => l.id === loanData.id);
      if (!existing) return { success: false, error: 'Loan not found' };
      targetLoan = { ...existing, type: loanData.type, person: personClean, phone: loanData.phone ? sanitizeString(loanData.phone, 30) : undefined, principal: Math.round(parsedPrincipal * 100) / 100, startDate: loanData.startDate || existing.startDate, dueDate: loanData.dueDate || undefined, interestRate: cleanRate, interestType: loanData.interestType, note: loanData.note ? sanitizeString(loanData.note, 200) : '', updatedAt: now, synced: false };
      updatedList = loans.map(l => (l.id === targetLoan.id ? targetLoan : l));
    } else {
      targetLoan = { id: uid(), type: loanData.type, person: personClean, phone: loanData.phone ? sanitizeString(loanData.phone, 30) : undefined, principal: Math.round(parsedPrincipal * 100) / 100, startDate: loanData.startDate || ymd(new Date()), dueDate: loanData.dueDate || undefined, interestRate: cleanRate, interestType: loanData.interestType, note: loanData.note ? sanitizeString(loanData.note, 200) : '', payments: [], status: 'active', createdAt: now, updatedAt: now, synced: false };
      updatedList = [targetLoan, ...loans];
    }

    setLoans(updatedList);
    await persist(updatedList);

    if (user && user.email !== 'demo@fund.local') {
      apiFetchWithTimeout<{ success: boolean }>('/api/loans/sync', { userId: user.id, email: user.email, loans: [targetLoan] }, 8000)
        .then(({ data }) => { if (data?.success) { const marked = updatedList.map(l => (l.id === targetLoan.id ? { ...l, synced: true } : l)); setLoans(marked); persist(marked).catch(() => {}); } }).catch(() => {});
    }

    toast(isEditing ? 'Loan record updated' : 'Loan record added');
    return { success: true };
  }, [loans, persist, toast, user]);

  const deleteLoan = useCallback(async (id: string) => {
    const updatedList = loans.filter(l => l.id !== id);
    setLoans(updatedList);
    await persist(updatedList);
    if (user && user.email !== 'demo@fund.local') {
      apiFetchWithTimeout(`/api/loans/${encodeURIComponent(id)}?userId=${encodeURIComponent(user.id)}&email=${encodeURIComponent(user.email)}`, undefined, 8000, 'DELETE').catch(() => {});
    }
    toast('Loan record deleted');
    return true;
  }, [loans, persist, toast, user]);

  // ── CRUD: Payment ───────────────────────────────────────────────────────────
  const addPayment = useCallback(async (loanId: string, payment: { amount: number | string; date: string; type: 'interest' | 'principal' | 'both'; principalPaid?: number | string; interestPaid?: number | string; note?: string }) => {
    const parsedAmount = typeof payment.amount === 'number' ? payment.amount : parseFloat(payment.amount);
    if (!isFinite(parsedAmount) || isNaN(parsedAmount) || parsedAmount <= 0) return { success: false, error: 'Please enter a valid payment amount' };

    const existingLoan = loans.find(l => l.id === loanId);
    if (!existingLoan) return { success: false, error: 'Loan not found' };

    const cleanDate = payment.date || ymd(new Date());
    const now = Date.now();
    let pPaid = typeof payment.principalPaid === 'number' ? payment.principalPaid : parseFloat(String(payment.principalPaid || 0));
    let iPaid = typeof payment.interestPaid === 'number' ? payment.interestPaid : parseFloat(String(payment.interestPaid || 0));

    if (payment.type === 'principal') { pPaid = parsedAmount; iPaid = 0; }
    else if (payment.type === 'interest') { iPaid = parsedAmount; pPaid = 0; }
    else if (payment.type === 'both' && pPaid + iPaid <= 0) {
      const details = calculateLoanDetails(existingLoan);
      iPaid = Math.min(parsedAmount, details.unpaidInterest);
      pPaid = Math.max(0, parsedAmount - iPaid);
    }

    const newPayment: LoanPayment = { id: uid(), loanId, date: cleanDate, amount: Math.round(parsedAmount * 100) / 100, type: payment.type, principalPaid: Math.round(pPaid * 100) / 100, interestPaid: Math.round(iPaid * 100) / 100, note: payment.note ? sanitizeString(payment.note, 120) : '', createdAt: now };
    const updatedPayments = [newPayment, ...(existingLoan.payments || [])];
    const updatedLoanTemp: Loan = { ...existingLoan, payments: updatedPayments };
    const detailsAfter = calculateLoanDetails(updatedLoanTemp);
    const isNowSettled = detailsAfter.remainingPrincipal <= 0 && detailsAfter.unpaidInterest <= 0;

    const updatedLoan: Loan = { ...existingLoan, payments: updatedPayments, status: isNowSettled ? 'settled' : existingLoan.status, updatedAt: now, synced: false };
    const updatedList = loans.map(l => (l.id === loanId ? updatedLoan : l));
    setLoans(updatedList);
    await persist(updatedList);

    if (user && user.email !== 'demo@fund.local') {
      apiFetchWithTimeout<{ success: boolean }>('/api/loans/sync', { userId: user.id, email: user.email, loans: [updatedLoan] }, 8000)
        .then(({ data }) => { if (data?.success) { const marked = updatedList.map(l => (l.id === loanId ? { ...l, synced: true } : l)); setLoans(marked); persist(marked).catch(() => {}); } }).catch(() => {});
    }

    toast(isNowSettled ? 'Payment added — Loan is fully settled! 🎉' : 'Payment recorded');
    return { success: true };
  }, [loans, persist, toast, user]);

  const deletePayment = useCallback(async (loanId: string, paymentId: string) => {
    const existingLoan = loans.find(l => l.id === loanId);
    if (!existingLoan) return false;
    const updatedPayments = (existingLoan.payments || []).filter(p => p.id !== paymentId);
    const now = Date.now();
    const updatedLoanTemp: Loan = { ...existingLoan, payments: updatedPayments };
    const details = calculateLoanDetails(updatedLoanTemp);
    const status = details.remainingPrincipal > 0 ? 'active' : existingLoan.status;
    const updatedLoan: Loan = { ...existingLoan, payments: updatedPayments, status, updatedAt: now, synced: false };
    const updatedList = loans.map(l => (l.id === loanId ? updatedLoan : l));
    setLoans(updatedList);
    await persist(updatedList);
    if (user && user.email !== 'demo@fund.local') {
      apiFetchWithTimeout('/api/loans/sync', { userId: user.id, email: user.email, loans: [updatedLoan] }, 8000).catch(() => {});
    }
    toast('Payment record removed');
    return true;
  }, [loans, persist, toast, user]);

  const toggleLoanStatus = useCallback(async (loanId: string) => {
    const existingLoan = loans.find(l => l.id === loanId);
    if (!existingLoan) return false;
    const newStatus = existingLoan.status === 'active' ? 'settled' : 'active';
    const now = Date.now();
    const updatedLoan: Loan = { ...existingLoan, status: newStatus, updatedAt: now, synced: false };
    const updatedList = loans.map(l => (l.id === loanId ? updatedLoan : l));
    setLoans(updatedList);
    await persist(updatedList);
    if (user && user.email !== 'demo@fund.local') {
      apiFetchWithTimeout('/api/loans/sync', { userId: user.id, email: user.email, loans: [updatedLoan] }, 8000).catch(() => {});
    }
    toast(newStatus === 'settled' ? 'Marked as settled ✓' : 'Marked as active');
    return true;
  }, [loans, persist, toast, user]);

  // ── Sync ────────────────────────────────────────────────────────────────────
  const syncLoansNow = useCallback(async (silent = false) => {
    if (!user || user.email === 'demo@fund.local') { if (!silent) toast('Demo mode: operates locally'); return; }

    setIsSyncing(true);
    try {
      const queryUrl = `/api/loans?userId=${encodeURIComponent(user.id)}&email=${encodeURIComponent(user.email)}`;
      const { data, error } = await apiFetchWithTimeout<{ loans: Loan[] }>(queryUrl, undefined, 8000);
      if (error) { if (!silent) toast(`Sync failed: ${error}`); return; }

      const remoteList = (data?.loans || []).map(migrateLoan);
      const map = new Map<string, Loan>();
      for (const r of remoteList) map.set(r.id, r);

      const toUpload: Loan[] = [];
      for (const l of loans) {
        if (!l.synced || !map.has(l.id)) { toUpload.push(l); map.set(l.id, l); }
        else { const rem = map.get(l.id)!; if ((l.updatedAt || 0) > (rem.updatedAt || 0)) { toUpload.push(l); map.set(l.id, l); } }
      }

      if (toUpload.length > 0) await apiFetchWithTimeout('/api/loans/sync', { userId: user.id, email: user.email, loans: toUpload }, 8000);

      const merged = sortByTime(Array.from(map.values()), 'createdAt');
      setLoans(merged);
      await persist(merged);
      if (!silent) toast('Loans synchronized with cloud ✓');
    } catch { if (!silent) toast('Sync failed — check connection'); }
    finally { setIsSyncing(false); }
  }, [user, loans, persist, toast]);

  return (
    <LoanContext.Provider value={{ loans, toPayLoans, toReceiveLoans, toPayTotals, toReceiveTotals, isLoading, isSyncing, saveLoan, deleteLoan, addPayment, deletePayment, toggleLoanStatus, syncLoansNow }}>
      {children}
    </LoanContext.Provider>
  );
};

export const useLoans = (): LoanContextType => {
  const context = useContext(LoanContext);
  if (!context) throw new Error('useLoans must be used within a LoanProvider');
  return context;
};

// Final release

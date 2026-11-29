import React, { createContext, useContext, useState, useEffect, useMemo, useCallback, ReactNode } from 'react';
import { Transaction, Period, TypeFilter, PeriodData, PeriodBucket, BackupData } from '../types';
import { useAuth, apiFetchWithTimeout } from './AuthContext';
import { useToast } from './ToastContext';
import { uid, sanitizeAmount, sanitizeString } from '../utils/crypto';
import { ymd, txDatetime, fmtDate, fmtTime } from '../utils/formatters';
import { seedDemoTransactions, migrateTx } from '../utils/sampleData';
import { loadCollection, saveCollection } from '../utils/storage';
import { mergeRemoteAndLocal, sortByTime } from '../utils/syncMerge';

interface TransactionContextType {
  transactions: Transaction[];
  filteredTransactions: Transaction[];
  isLoading: boolean;
  isSyncing: boolean;
  unsyncedCount: number;
  period: Period;
  search: string;
  typeFilter: TypeFilter;
  fromDate: string;
  toDate: string;
  periodData: PeriodData;
  balance: number;
  setPeriod: (p: Period) => void;
  setSearch: (s: string) => void;
  setTypeFilter: (t: TypeFilter) => void;
  setFromDate: (d: string) => void;
  setToDate: (d: string) => void;
  clearDates: () => void;
  saveTransaction: (input: { id?: string | null; type: 'income' | 'expense'; amount: number | string; note: string; category: string; date: string }) => Promise<{ success: boolean; error?: string }>;
  deleteTransaction: (id: string) => Promise<boolean>;
  syncNow: (silent?: boolean) => Promise<void>;
  reloadSampleData: () => Promise<void>;
  clearAllData: () => Promise<void>;
  exportBackup: () => BackupData | null;
  importBackup: (backup: BackupData) => Promise<{ success: boolean; count?: number; error?: string }>;
  isExporting: boolean;
  emailStatement: (customEmail?: string) => Promise<{ success: boolean; previewUrl?: string; message?: string; error?: string }>;
}

const TransactionContext = createContext<TransactionContextType | undefined>(undefined);

export const TransactionProvider: React.FC<{ children: ReactNode }> = ({ children }) => {
  const { user } = useAuth();
  const { toast } = useToast();

  const [transactions, setTransactions] = useState<Transaction[]>([]);
  const [isLoading, setIsLoading] = useState(true);
  const [isSyncing, setIsSyncing] = useState(false);
  const [period, setPeriod] = useState<Period>('day');
  const [search, setSearch] = useState('');
  const [typeFilter, setTypeFilter] = useState<TypeFilter>('all');
  const [fromDate, setFromDate] = useState('');
  const [toDate, setToDate] = useState('');

  // ── Load ────────────────────────────────────────────────────────────────────
  useEffect(() => {
    let isMounted = true;

    const loadData = async () => {
      if (!user) { if (isMounted) { setTransactions([]); setIsLoading(false); } return; }

      const isDemo = user.email === 'demo@fund.local';
      try {
        const list = await loadCollection('tx', user.id, user.email, undefined, isDemo, seedDemoTransactions);
        if (!isMounted) return;
        setTransactions(sortByTime(list, 'time'));
        setIsLoading(false);

        if (isDemo) return;

        // Background merge with MongoDB Atlas
        const queryUrl = `/api/transactions?userId=${encodeURIComponent(user.id)}&email=${encodeURIComponent(user.email)}`;
        const { data } = await apiFetchWithTimeout<{ transactions: Transaction[] }>(queryUrl, undefined, 8000);
        if (!isMounted || !data?.transactions) return;

        const remoteList = data.transactions.map(migrateTx);
        let merged = transactions;
        if (remoteList.length > 0) {
          merged = mergeRemoteAndLocal(transactions, remoteList, 'time');
        } else if (transactions.length > 0) {
          await apiFetchWithTimeout('/api/sync', { userId: user.id, email: user.email, transactions }, 8000).catch(() => {});
        }
        if (isMounted) {
          merged = sortByTime(merged, 'time');
          setTransactions(merged);
          await saveCollection('tx', user.id, user.email, merged).catch(() => {});
        }
      } catch (err) {
        console.error('Failed to load transactions:', err);
      } finally {
        if (isMounted) setIsLoading(false);
      }
    };

    loadData();
    return () => { isMounted = false; };
  }, [user]);

  // ── Persist ─────────────────────────────────────────────────────────────────
  const persist = useCallback(async (list: Transaction[]) => {
    if (!user) return;
    try { await saveCollection('tx', user.id, user.email, list); } catch (err) { console.error('Failed to persist transactions:', err); }
  }, [user]);

  // ── Computed ────────────────────────────────────────────────────────────────
  const balance = useMemo(() => {
    let inc = 0, exp = 0;
    for (const t of transactions) { if (t.type === 'income') inc += t.amount; else exp += t.amount; }
    return inc - exp;
  }, [transactions]);

  const unsyncedCount = useMemo(() => transactions.filter(t => !t.synced).length, [transactions]);

  const periodData = useMemo<PeriodData>(() => {
    const now = new Date();
    const y = now.getFullYear(), m = now.getMonth(), todayYmd = ymd(now);
    let buckets: PeriodBucket[] = [];

    if (period === 'day') {
      buckets = Array.from({ length: 24 }, (_, h) => ({ label: h % 4 === 0 ? `${(h % 12 || 12)}${h < 12 ? 'a' : 'p'}` : '', income: 0, expense: 0 }));
      for (const t of transactions) { if (t.date === todayYmd) { const h = new Date(t.createdAt).getHours(); if (h >= 0 && h < 24) buckets[h][t.type] += t.amount; } }
    } else if (period === 'week') {
      const start = new Date(y, m, now.getDate()); const dow = (start.getDay() + 6) % 7; start.setDate(start.getDate() - dow);
      const startMs = new Date(start.getFullYear(), start.getMonth(), start.getDate()).getTime();
      const labels = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];
      buckets = labels.map(l => ({ label: l, income: 0, expense: 0 }));
      for (const t of transactions) { const txDay = new Date(t.time); const txMs = new Date(txDay.getFullYear(), txDay.getMonth(), txDay.getDate()).getTime(); const idx = Math.round((txMs - startMs) / 86400000); if (idx >= 0 && idx < 7) buckets[idx][t.type] += t.amount; }
    } else if (period === 'month') {
      const days = new Date(y, m + 1, 0).getDate(); const weeks = Math.ceil(days / 7);
      buckets = Array.from({ length: weeks }, (_, i) => ({ label: 'W' + (i + 1), income: 0, expense: 0 }));
      for (const t of transactions) { const txDay = new Date(t.time); if (txDay.getFullYear() !== y || txDay.getMonth() !== m) continue; const idx = Math.floor((txDay.getDate() - 1) / 7); if (idx >= 0 && idx < weeks) buckets[idx][t.type] += t.amount; }
    } else {
      const labels = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
      buckets = labels.map(l => ({ label: l, income: 0, expense: 0 }));
      for (const t of transactions) { const txDay = new Date(t.time); if (txDay.getFullYear() === y) buckets[txDay.getMonth()][t.type] += t.amount; }
    }

    let totalIncome = 0, totalExpense = 0;
    for (const b of buckets) { totalIncome += b.income; totalExpense += b.expense; }
    return { buckets, totalIncome, totalExpense };
  }, [transactions, period]);

  const filteredTransactions = useMemo(() => {
    const q = search.trim().toLowerCase();
    const out: Transaction[] = [];
    for (const t of transactions) {
      if (typeFilter !== 'all' && t.type !== typeFilter) continue;
      if (fromDate && t.date < fromDate) continue;
      if (toDate && t.date > toDate) continue;
      if (q) {
        const hay = [t.note || '', t.category, String(t.amount), t.date, fmtDate(t.date), fmtTime(t.createdAt)].join(' ').toLowerCase();
        if (!hay.includes(q)) continue;
      }
      out.push(t);
    }
    return out.sort((a, b) => b.time - a.time);
  }, [transactions, search, typeFilter, fromDate, toDate]);

  // ── CRUD ────────────────────────────────────────────────────────────────────
  const saveTransaction = useCallback(async (input: { id?: string | null; type: 'income' | 'expense'; amount: number | string; note: string; category: string; date: string }) => {
    const cleanAmount = sanitizeAmount(input.amount);
    if (!cleanAmount) return { success: false, error: 'Enter a valid amount' };

    const cleanDate = input.date || ymd(new Date());
    const cleanNote = sanitizeString(input.note, 60);
    const cleanCat = sanitizeString(input.category || (input.type === 'income' ? 'Salary' : 'Other'), 40);
    const isEditing = !!input.id;

    let updatedList: Transaction[];
    if (isEditing) {
      const existing = transactions.find(t => t.id === input.id);
      if (!existing) return { success: false, error: 'Transaction not found' };
      const updatedItem: Transaction = { ...existing, type: input.type, amount: cleanAmount, note: cleanNote, category: cleanCat, date: cleanDate, updatedAt: Date.now(), synced: false };
      updatedItem.time = txDatetime(updatedItem);
      updatedList = transactions.map(t => (t.id === input.id ? updatedItem : t));
    } else {
      const now = Date.now();
      const newItem: Transaction = { id: uid(), type: input.type, amount: cleanAmount, note: cleanNote, category: cleanCat, date: cleanDate, createdAt: now, updatedAt: now, time: txDatetime({ date: cleanDate, createdAt: now }), synced: false };
      updatedList = [newItem, ...transactions];
    }

    updatedList.sort((a, b) => b.time - a.time);
    setTransactions(updatedList);
    await persist(updatedList);

    if (user && user.email !== 'demo@fund.local') {
      const itemToSync = updatedList.find(t => t.id === (isEditing ? input.id : updatedList[0].id));
      if (itemToSync) {
        apiFetchWithTimeout<{ success: boolean }>('/api/sync', { userId: user.id, email: user.email, transactions: [itemToSync] }, 8000)
          .then(({ data }) => {
            if (data?.success) {
              const marked = updatedList.map(t => (t.id === itemToSync.id ? { ...t, synced: true } : t));
              setTransactions(marked);
              persist(marked).catch(() => {});
            }
          }).catch(() => {});
      }
    }

    toast(isEditing ? 'Transaction updated' : 'Transaction added');
    return { success: true };
  }, [transactions, persist, toast, user]);

  const deleteTransaction = useCallback(async (id: string) => {
    const updatedList = transactions.filter(t => t.id !== id);
    setTransactions(updatedList);
    await persist(updatedList);
    if (user && user.email !== 'demo@fund.local') {
      apiFetchWithTimeout(`/api/transactions/${encodeURIComponent(id)}?userId=${encodeURIComponent(user.id)}&email=${encodeURIComponent(user.email)}`, undefined, 8000, 'DELETE').catch(() => {});
    }
    toast('Transaction deleted');
    return true;
  }, [transactions, persist, toast, user]);

  const clearDates = useCallback(() => { setFromDate(''); setToDate(''); }, []);

  // ── Sync ────────────────────────────────────────────────────────────────────
  const syncNow = useCallback(async (silent = false) => {
    if (!user) { if (!silent) toast('Please login to sync'); return; }
    if (user.email === 'demo@fund.local') { if (!silent) toast('Demo account runs locally. Register or login to sync with cloud.'); return; }

    setIsSyncing(true);
    try {
      const queryUrl = `/api/transactions?userId=${encodeURIComponent(user.id)}&email=${encodeURIComponent(user.email)}`;
      const { data: remoteData } = await apiFetchWithTimeout<{ transactions: Transaction[] }>(queryUrl, undefined, 8000);

      let workingList = [...transactions];
      if (remoteData?.transactions) {
        const remoteList = remoteData.transactions.map(migrateTx);
        workingList = remoteList.length > 0 ? mergeRemoteAndLocal(transactions, remoteList, 'time') : transactions;
        if (workingList.length > 0) {
          const { data } = await apiFetchWithTimeout<{ success: boolean }>('/api/sync', { userId: user.id, email: user.email, transactions: workingList }, 10000);
          if (data?.success) {
            const synced = workingList.map(t => ({ ...t, synced: true }));
            setTransactions(synced);
            await persist(synced);
            if (!silent) toast(`Synced ${workingList.length} transaction${workingList.length > 1 ? 's' : ''} to MongoDB Atlas ✓`);
            return;
          }
          if (!silent) toast('Sync failed — check connection');
          return;
        }
      }
      if (!silent) toast('No transactions to sync');
    } catch (err: any) { if (!silent) toast(err?.message || 'Sync failed — check connection'); }
    finally { setTimeout(() => setIsSyncing(false), 300); }
  }, [transactions, user, persist, toast]);

  // ── Maintenance ─────────────────────────────────────────────────────────────
  const reloadSampleData = useCallback(async () => {
    const sample = seedDemoTransactions().map(migrateTx);
    setTransactions(sample);
    await persist(sample);
    toast(`Sample data reloaded · ${sample.length} transactions`);
  }, [persist, toast]);

  const clearAllData = useCallback(async () => {
    if (!transactions.length) { toast('Nothing to clear'); return; }
    setTransactions([]);
    await persist([]);
    toast('All transactions cleared');
  }, [transactions.length, persist, toast]);

  // ── Backup ──────────────────────────────────────────────────────────────────
  const exportBackup = useCallback((): BackupData | null => {
    if (!user || transactions.length === 0) return null;
    return { app: 'fund', version: 6, currency: 'NRS', exportedAt: new Date().toISOString(), user: user.email, transactions };
  }, [user, transactions]);

  const importBackup = useCallback(async (backup: BackupData) => {
    if (!backup || !Array.isArray(backup.transactions)) return { success: false, error: 'Invalid backup file format' };
    const imported = backup.transactions.map(migrateTx).sort((a, b) => b.time - a.time);
    setTransactions(imported);
    await persist(imported);
    toast(`Imported ${imported.length} transactions`);
    return { success: true, count: imported.length };
  }, [persist, toast]);

  // ── Email export ────────────────────────────────────────────────────────────
  const [isExporting, setIsExporting] = useState(false);

  const emailStatement = useCallback(async (customEmail?: string) => {
    const targetEmail = (customEmail || user?.email || '').trim();
    if (!targetEmail || !targetEmail.includes('@')) { toast('Please enter a valid email address'); return { success: false, error: 'Valid email address required' }; }

    setIsExporting(true);
    try {
      const range = fromDate && toDate ? `${fromDate} to ${toDate}` : fromDate ? `From ${fromDate}` : toDate ? `Up to ${toDate}` : 'All Recorded Dates';
      const res = await apiFetchWithTimeout<{ success: boolean; message?: string; previewUrl?: string }>(
        '/api/export/email', { targetEmail, userName: user?.name, filterSummary: { type: typeFilter, search: search.trim(), range }, transactions: filteredTransactions }, 20000);
      if (res.data?.success) { toast(res.data.message || `Statement PDF sent to ${targetEmail} ✓`); return { success: true, previewUrl: res.data.previewUrl, message: res.data.message }; }
      const errMsg = res.error || 'Failed to email statement';
      toast(errMsg);
      return { success: false, error: errMsg };
    } catch (err: any) { const errMsg = err?.message || 'Export error'; toast(errMsg); return { success: false, error: errMsg }; }
    finally { setIsExporting(false); }
  }, [user, filteredTransactions, typeFilter, search, fromDate, toDate, toast]);

  return (
    <TransactionContext.Provider value={{
      transactions, filteredTransactions, isLoading, isSyncing, unsyncedCount, period, search, typeFilter,
      fromDate, toDate, periodData, balance, setPeriod, setSearch, setTypeFilter, setFromDate, setToDate, clearDates,
      saveTransaction, deleteTransaction, syncNow, reloadSampleData, clearAllData, exportBackup, importBackup,
      isExporting, emailStatement,
    }}>
      {children}
    </TransactionContext.Provider>
  );
};

export const useTransactions = (): TransactionContextType => {
  const context = useContext(TransactionContext);
  if (!context) throw new Error('useTransactions must be used within a TransactionProvider');
  return context;
};

// Final release

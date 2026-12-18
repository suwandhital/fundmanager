import React, { createContext, useContext, useState, useMemo, useCallback, useEffect, useDeferredValue, ReactNode } from 'react';
import { AppState } from 'react-native';
import { Transaction, Period, TypeFilter, PeriodData, PeriodBucket, BackupData } from '../types';
import { useAuth } from './AuthContext';
import { apiFetchWithTimeout } from '../utils/api';
import { useToast } from './ToastContext';
import { uid, sanitizeAmount, sanitizeString } from '../utils/crypto';
import { ymd, parseDate, isValidYmd, txDatetime, fmtDate, fmtTime } from '../utils/formatters';
import { seedDemoTransactions, migrateTx } from '../utils/sampleData';
import { useSyncedCollection, SyncOutcome } from '../hooks/useSyncedCollection';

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
  syncNow: (silent?: boolean) => Promise<SyncOutcome>;
  reloadSampleData: () => Promise<void>;
  clearAllData: () => Promise<void>;
  exportBackup: () => BackupData | null;
  importBackup: (backup: BackupData) => Promise<{ success: boolean; count?: number; error?: string }>;
  isExporting: boolean;
  emailStatement: (customEmail?: string) => Promise<{ success: boolean; previewUrl?: string; message?: string; error?: string }>;
}

/** Formatting dates is slow, so each record's searchable text is built once per day ("Today" changes). */
let searchCache = { day: '', text: new WeakMap<Transaction, string>() };
function searchText(t: Transaction, day: string): string {
  if (searchCache.day !== day) searchCache = { day, text: new WeakMap() };
  let text = searchCache.text.get(t);
  if (text === undefined) {
    text = [t.note || '', t.category, String(t.amount), t.date, fmtDate(t.date), fmtTime(t.createdAt)].join(' ').toLowerCase();
    searchCache.text.set(t, text);
  }
  return text;
}

const TransactionContext = createContext<TransactionContextType | undefined>(undefined);

export const TransactionProvider: React.FC<{ children: ReactNode }> = ({ children }) => {
  const { user } = useAuth();
  const { toast } = useToast();

  const {
    items: transactions, isLoading, isSyncing, commit, removeItems, syncNow: runSync, getList,
  } = useSyncedCollection<Transaction>({ kind: 'tx', user, sortKey: 'time', migrate: migrateTx, seedDemo: seedDemoTransactions });

  const [period, setPeriod] = useState<Period>('day');
  const [search, setSearch] = useState('');
  const deferredSearch = useDeferredValue(search); // keeps typing smooth with thousands of records
  const [typeFilter, setTypeFilter] = useState<TypeFilter>('all');
  const [fromDate, setFromDate] = useState('');
  const [toDate, setToDate] = useState('');

  // Re-evaluates "today" when the app is reopened on a later day.
  const [today, setToday] = useState(() => ymd(new Date()));
  useEffect(() => {
    const sub = AppState.addEventListener('change', state => { if (state === 'active') setToday(ymd(new Date())); });
    return () => sub.remove();
  }, []);

  // ── Computed ────────────────────────────────────────────────────────────────
  const balance = useMemo(() => {
    let inc = 0, exp = 0;
    for (const t of transactions) { if (t.type === 'income') inc += t.amount; else exp += t.amount; }
    return inc - exp;
  }, [transactions]);

  const unsyncedCount = useMemo(() => transactions.filter(t => !t.synced).length, [transactions]);

  const periodData = useMemo<PeriodData>(() => {
    const now = parseDate(today);
    const y = now.getFullYear(), m = now.getMonth(), todayYmd = today;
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
  }, [transactions, period, today]);

  const filteredTransactions = useMemo(() => {
    const q = deferredSearch.trim().toLowerCase();
    const out: Transaction[] = [];
    for (const t of transactions) {
      if (typeFilter !== 'all' && t.type !== typeFilter) continue;
      if (fromDate && t.date < fromDate) continue;
      if (toDate && t.date > toDate) continue;
      if (q) {
        if (!searchText(t, today).includes(q)) continue;
      }
      out.push(t);
    }
    return out; // the collection is already sorted by time
  }, [transactions, deferredSearch, typeFilter, fromDate, toDate, today]);

  // ── CRUD ────────────────────────────────────────────────────────────────────
  const saveTransaction = useCallback(async (input: { id?: string | null; type: 'income' | 'expense'; amount: number | string; note: string; category: string; date: string }) => {
    const cleanAmount = sanitizeAmount(input.amount);
    if (!cleanAmount) return { success: false, error: 'Enter a valid amount' };

    if (input.date && !isValidYmd(input.date)) return { success: false, error: 'Pick a valid date' };
    const cleanDate = input.date || ymd(new Date());
    const cleanNote = sanitizeString(input.note, 60);
    const cleanCat = sanitizeString(input.category || (input.type === 'income' ? 'Salary' : 'Other'), 40);
    const now = Date.now();

    if (input.id) {
      const existing = getList().find(t => t.id === input.id);
      if (!existing) return { success: false, error: 'Transaction not found' };
      const updated: Transaction = { ...existing, type: input.type, amount: cleanAmount, note: cleanNote, category: cleanCat, date: cleanDate, updatedAt: now, synced: false };
      updated.time = txDatetime(updated);
      commit(prev => prev.map(t => (t.id === updated.id ? updated : t)));
    } else {
      const created: Transaction = { id: uid(), type: input.type, amount: cleanAmount, note: cleanNote, category: cleanCat, date: cleanDate, createdAt: now, updatedAt: now, time: txDatetime({ date: cleanDate, createdAt: now }), synced: false };
      commit(prev => [created, ...prev]);
    }

    toast(input.id ? 'Transaction updated' : 'Transaction added');
    return { success: true };
  }, [commit, getList, toast]);

  const deleteTransaction = useCallback(async (id: string) => {
    removeItems([id]);
    toast('Transaction deleted');
    return true;
  }, [removeItems, toast]);

  const clearDates = useCallback(() => { setFromDate(''); setToDate(''); }, []);

  // ── Sync ────────────────────────────────────────────────────────────────────
  const syncNow = useCallback(async (silent = false): Promise<SyncOutcome> => {
    const result = await runSync();
    if (!silent) {
      if (result.status === 'ok') toast(result.pushed || result.pulled ? 'Transactions synchronized with cloud ✓' : 'Everything is up to date ✓');
      else if (result.status === 'error') toast(`Sync failed: ${result.error}`);
      else if (result.reason === 'demo') toast('Demo account runs locally. Register or login to sync with cloud.');
      else if (result.reason === 'local') toast('Sign in while online to enable cloud sync');
      else if (result.reason === 'signed-out') toast('Please login to sync');
    }
    return result;
  }, [runSync, toast]);

  // ── Maintenance ─────────────────────────────────────────────────────────────
  const reloadSampleData = useCallback(async () => {
    const now = Date.now();
    const sample = seedDemoTransactions().map(migrateTx).map(t => ({ ...t, updatedAt: now, synced: false }));
    commit(() => sample);
    toast(`Sample data reloaded · ${sample.length} transactions`);
  }, [commit, toast]);

  const clearAllData = useCallback(async () => {
    const ids = getList().map(t => t.id);
    if (!ids.length) { toast('Nothing to clear'); return; }
    removeItems(ids);
    toast('All transactions cleared');
  }, [getList, removeItems, toast]);

  // ── Backup ──────────────────────────────────────────────────────────────────
  const exportBackup = useCallback((): BackupData | null => {
    if (!user || transactions.length === 0) return null;
    return { app: 'fund', version: 6, currency: 'NRS', exportedAt: new Date().toISOString(), user: user.email, transactions };
  }, [user, transactions]);

  const importBackup = useCallback(async (backup: BackupData) => {
    if (!backup || !Array.isArray(backup.transactions)) return { success: false, error: 'Invalid backup file format' };
    const now = Date.now();
    const imported = backup.transactions.map(migrateTx).map(t => ({ ...t, updatedAt: now, synced: false }));
    const ids = new Set(imported.map(t => t.id));
    commit(prev => [...imported, ...prev.filter(t => !ids.has(t.id))]);
    toast(`Imported ${imported.length} transactions`);
    return { success: true, count: imported.length };
  }, [commit, toast]);

  // ── Email export ────────────────────────────────────────────────────────────
  const [isExporting, setIsExporting] = useState(false);

  const emailStatement = useCallback(async (customEmail?: string) => {
    const targetEmail = (customEmail || user?.email || '').trim();
    if (!targetEmail || !targetEmail.includes('@')) { toast('Please enter a valid email address'); return { success: false, error: 'Valid email address required' }; }

    setIsExporting(true);
    try {
      const range = fromDate && toDate ? `${fromDate} to ${toDate}` : fromDate ? `From ${fromDate}` : toDate ? `Up to ${toDate}` : 'All Recorded Dates';
      const res = await apiFetchWithTimeout<{ success: boolean; message?: string; previewUrl?: string }>(
        '/api/export/email', { targetEmail, userName: user?.name, filterSummary: { type: typeFilter, search: search.trim(), range }, transactions: filteredTransactions.slice(0, 3000).map(t => ({ date: t.date, type: t.type, category: t.category, note: t.note, amount: t.amount })) }, 30000);
      if (res.data?.success) { toast(res.data.message || `Statement PDF sent to ${targetEmail} ✓`); return { success: true, previewUrl: res.data.previewUrl, message: res.data.message }; }
      const errMsg = res.error || 'Failed to email statement';
      toast(errMsg);
      return { success: false, error: errMsg };
    } catch (err: any) { const errMsg = err?.message || 'Export error'; toast(errMsg); return { success: false, error: errMsg }; }
    finally { setIsExporting(false); }
  }, [user, filteredTransactions, typeFilter, search, fromDate, toDate, toast]);

  const value = useMemo(() => ({
    transactions, filteredTransactions, isLoading, isSyncing, unsyncedCount, period, search, typeFilter, fromDate, toDate, periodData, balance, setPeriod, setSearch, setTypeFilter, setFromDate, setToDate, clearDates, saveTransaction, deleteTransaction, syncNow, reloadSampleData, clearAllData, exportBackup, importBackup, isExporting, emailStatement,
  }), [
    transactions, filteredTransactions, isLoading, isSyncing, unsyncedCount, period, search, typeFilter, fromDate, toDate, periodData, balance, setPeriod, setSearch, setTypeFilter, setFromDate, setToDate, clearDates, saveTransaction, deleteTransaction, syncNow, reloadSampleData, clearAllData, exportBackup, importBackup, isExporting, emailStatement,
  ]);

  return (
    <TransactionContext.Provider value={value}>
      {children}
    </TransactionContext.Provider>
  );
};

export const useTransactions = (): TransactionContextType => {
  const context = useContext(TransactionContext);
  if (!context) throw new Error('useTransactions must be used within a TransactionProvider');
  return context;
};


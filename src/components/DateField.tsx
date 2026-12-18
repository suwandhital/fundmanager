import React, { useState } from 'react';
import { Modal, Pressable, StyleSheet, Text, View } from 'react-native';
import { Calendar, ChevronLeft, ChevronRight, X } from 'lucide-react-native';
import { useTheme } from '../theme/ThemeContext';
import { parseDate, ymd } from '../utils/formatters';

interface Props {
  label: string;
  value: string; // YYYY-MM-DD or ''
  onChange: (value: string) => void;
  placeholder?: string;
  clearable?: boolean;
  min?: string;
  max?: string;
}

const WEEKDAYS = ['Su', 'Mo', 'Tu', 'We', 'Th', 'Fr', 'Sa'];

/** A date is always picked, never typed, so an invalid one cannot be entered. */
export const DateField: React.FC<Props> = ({ label, value, onChange, placeholder = 'Select date', clearable, min, max }) => {
  const { theme } = useTheme();
  const [open, setOpen] = useState(false);
  const [view, setView] = useState({ y: 2000, m: 0 });

  const show = () => {
    const d = value ? parseDate(value) : new Date();
    setView({ y: d.getFullYear(), m: d.getMonth() });
    setOpen(true);
  };
  const move = (months: number) => setView(v => {
    const d = new Date(v.y, v.m + months, 1);
    return { y: d.getFullYear(), m: d.getMonth() };
  });
  const pick = (d: string) => { onChange(d); setOpen(false); };

  const today = ymd(new Date());
  const inRange = (d: string) => (!min || d >= min) && (!max || d <= max);
  const first = new Date(view.y, view.m, 1);
  const count = new Date(view.y, view.m + 1, 0).getDate();
  const cells: (string | null)[] = [
    ...Array(first.getDay()).fill(null),
    ...Array.from({ length: count }, (_, i) => ymd(new Date(view.y, view.m, i + 1))),
  ];
  const text = value ? parseDate(value).toLocaleDateString('en-US', { day: 'numeric', month: 'short', year: 'numeric' }) : placeholder;

  return (
    <View>
      <Pressable
        style={[styles.field, { backgroundColor: theme.fieldBg, borderColor: theme.line }]}
        onPress={show}
        accessibilityRole="button"
        accessibilityLabel={`${label}: ${text}`}
      >
        <Calendar size={15} color={theme.muted} strokeWidth={2} />
        <Text style={[styles.value, { color: value ? theme.text : theme.muted }]} numberOfLines={1}>{text}</Text>
        {clearable && !!value && (
          <Pressable onPress={() => onChange('')} hitSlop={12} accessibilityRole="button" accessibilityLabel={`Clear ${label}`}>
            <X size={15} color={theme.muted} />
          </Pressable>
        )}
      </Pressable>

      {open && (
        <Modal visible transparent animationType="fade" onRequestClose={() => setOpen(false)}>
          <View style={styles.center}>
            <Pressable style={[StyleSheet.absoluteFill, { backgroundColor: theme.overlay }]} onPress={() => setOpen(false)} accessibilityLabel="Close calendar" />
            <View style={[styles.card, { backgroundColor: theme.card, borderColor: theme.line }]}>
              <View style={styles.head}>
                <Pressable style={styles.nav} onPress={() => move(-12)} accessibilityRole="button" accessibilityLabel="Previous year">
                  <Text style={[styles.yearNav, { color: theme.muted }]}>«</Text>
                </Pressable>
                <Pressable style={styles.nav} onPress={() => move(-1)} accessibilityRole="button" accessibilityLabel="Previous month">
                  <ChevronLeft size={20} color={theme.text} />
                </Pressable>
                <Text style={[styles.month, { color: theme.text }]}>
                  {first.toLocaleDateString('en-US', { month: 'long', year: 'numeric' })}
                </Text>
                <Pressable style={styles.nav} onPress={() => move(1)} accessibilityRole="button" accessibilityLabel="Next month">
                  <ChevronRight size={20} color={theme.text} />
                </Pressable>
                <Pressable style={styles.nav} onPress={() => move(12)} accessibilityRole="button" accessibilityLabel="Next year">
                  <Text style={[styles.yearNav, { color: theme.muted }]}>»</Text>
                </Pressable>
              </View>
              <View style={styles.grid}>
                {WEEKDAYS.map(w => <Text key={w} style={[styles.cell, styles.weekday, { color: theme.muted }]}>{w}</Text>)}
                {cells.map((d, i) => {
                  if (!d) return <View key={`e${i}`} style={styles.cell} />;
                  const selected = d === value;
                  const ok = inRange(d);
                  return (
                    <Pressable
                      key={d}
                      disabled={!ok}
                      onPress={() => pick(d)}
                      accessibilityRole="button"
                      accessibilityLabel={d}
                      accessibilityState={{ selected, disabled: !ok }}
                      style={[styles.cell, selected && { backgroundColor: theme.text }, !selected && d === today && { borderWidth: 1, borderColor: theme.accent }]}
                    >
                      <Text style={[styles.day, { color: selected ? theme.card : theme.text, opacity: ok ? 1 : 0.3 }]}>{Number(d.slice(8))}</Text>
                    </Pressable>
                  );
                })}
              </View>
              <View style={styles.foot}>
                {inRange(today) ? (
                  <Pressable style={styles.footBtn} onPress={() => pick(today)} accessibilityRole="button">
                    <Text style={[styles.footText, { color: theme.accent }]}>Today</Text>
                  </Pressable>
                ) : <View />}
                <Pressable style={styles.footBtn} onPress={() => setOpen(false)} accessibilityRole="button">
                  <Text style={[styles.footText, { color: theme.muted }]}>Cancel</Text>
                </Pressable>
              </View>
            </View>
          </View>
        </Modal>
      )}
    </View>
  );
};

const styles = StyleSheet.create({
  field: { flexDirection: 'row', alignItems: 'center', gap: 8, minHeight: 44, paddingHorizontal: 12, borderWidth: 1 },
  value: { flex: 1, fontSize: 14 },
  center: { flex: 1, alignItems: 'center', justifyContent: 'center', padding: 20 },
  card: { width: '100%', maxWidth: 340, borderWidth: 1, padding: 12 },
  head: { flexDirection: 'row', alignItems: 'center', marginBottom: 6 },
  nav: { width: 40, height: 44, alignItems: 'center', justifyContent: 'center' },
  yearNav: { fontSize: 20 },
  month: { flex: 1, textAlign: 'center', fontSize: 14.5, fontWeight: '700' },
  grid: { flexDirection: 'row', flexWrap: 'wrap' },
  cell: { width: `${100 / 7}%`, height: 40, alignItems: 'center', justifyContent: 'center' },
  weekday: { height: 24, fontSize: 11, fontWeight: '600', textAlign: 'center' },
  day: { fontSize: 14, fontWeight: '500' },
  foot: { flexDirection: 'row', justifyContent: 'space-between', marginTop: 4 },
  footBtn: { minHeight: 44, paddingHorizontal: 12, justifyContent: 'center' },
  footText: { fontSize: 14, fontWeight: '700' },
});

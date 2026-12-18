import React, { createContext, useContext, useState, useRef, useCallback, useMemo, ReactNode } from 'react';
import { Text, StyleSheet, Animated, Platform } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useTheme } from '../theme/ThemeContext';

interface ToastContextType {
  toast: (message: string) => void;
}

const ToastContext = createContext<ToastContextType | undefined>(undefined);
// Separate from ToastContext so showing a message does not re-render every screen that can send one.
const ToastViewContext = createContext<React.ReactNode>(null);

/** Put this inside every <Modal>: native modals cover the app, including the normal message area. */
export const ToastInModal: React.FC = () => <>{useContext(ToastViewContext)}</>;

export const ToastProvider: React.FC<{ children: ReactNode }> = ({ children }) => {
  const { theme } = useTheme();
  const insets = useSafeAreaInsets();
  const [message, setMessage] = useState('');
  const [visible, setVisible] = useState(false);

  const [opacityAnim] = useState(() => new Animated.Value(0));
  const [translateYAnim] = useState(() => new Animated.Value(-10));
  const timeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const toast = useCallback((msg: string) => {
    if (timeoutRef.current) {
      clearTimeout(timeoutRef.current);
    }

    setMessage(msg);
    setVisible(true);

    Animated.parallel([
      Animated.timing(opacityAnim, {
        toValue: 1,
        duration: 180,
        useNativeDriver: Platform.OS !== 'web',
      }),
      Animated.timing(translateYAnim, {
        toValue: 0,
        duration: 180,
        useNativeDriver: Platform.OS !== 'web',
      }),
    ]).start();

    timeoutRef.current = setTimeout(() => {
      Animated.parallel([
        Animated.timing(opacityAnim, {
          toValue: 0,
          duration: 200,
          useNativeDriver: Platform.OS !== 'web',
        }),
        Animated.timing(translateYAnim, {
          toValue: -10,
          duration: 200,
          useNativeDriver: Platform.OS !== 'web',
        }),
      ]).start(({ finished }) => {
        if (finished) setVisible(false); // a newer message may have taken over
      });
    }, Math.min(6000, 1800 + msg.length * 35)); // longer messages stay long enough to read
  }, [opacityAnim, translateYAnim]);

  const value = useMemo(() => ({ toast }), [toast]);
  const view = visible ? (
    <Animated.View
      pointerEvents="none"
      accessibilityLiveRegion="polite"
      style={[styles.toastContainer, { top: insets.top + 12, backgroundColor: theme.toastBg, opacity: opacityAnim, transform: [{ translateY: translateYAnim }] }]}
    >
      <Text style={[styles.toastText, { color: theme.toastFg }]}>{message}</Text>
    </Animated.View>
  ) : null;

  return (
    <ToastContext.Provider value={value}>
      <ToastViewContext.Provider value={view}>
        {children}
        {view}
      </ToastViewContext.Provider>
    </ToastContext.Provider>
  );
};

export const useToast = (): ToastContextType => {
  const context = useContext(ToastContext);
  if (!context) {
    throw new Error('useToast must be used within a ToastProvider');
  }
  return context;
};

const styles = StyleSheet.create({
  toastContainer: {
    position: 'absolute',
    alignSelf: 'center',
    // At the top, so a message never covers the buttons people are about to press.
    paddingVertical: 10,
    paddingHorizontal: 16,
    borderRadius: 0,
    zIndex: 999,
    maxWidth: '88%',
    shadowColor: '#000',
    shadowOffset: { width: 0, height: 4 },
    shadowOpacity: 0.25,
    shadowRadius: 12,
    elevation: 10,
  },
  toastText: {
    fontSize: 13,
    fontWeight: '600',
    textAlign: 'center',
  },
});


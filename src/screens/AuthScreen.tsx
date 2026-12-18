import React, { useRef, useState } from 'react';
import {
  View,
  Text,
  StyleSheet,
  TextInput,
  TouchableOpacity,
  KeyboardAvoidingView,
  ScrollView,
  Platform,
  ActivityIndicator,
} from 'react-native';
import { useAuth, MIN_PASSWORD_LENGTH } from '../context/AuthContext';
import { useTheme } from '../theme/ThemeContext';
import { Eye, EyeOff, Fingerprint, WalletCards } from 'lucide-react-native';

type Mode = 'login' | 'register' | 'forgot' | 'reset';

const COPY: Record<Mode, { tagline: string; button: string }> = {
  login: { tagline: 'Sign in to your account', button: 'Log in' },
  register: { tagline: 'Create your account', button: 'Create account' },
  forgot: { tagline: 'We will email you a code to reset your password', button: 'Send code' },
  reset: { tagline: 'Enter the code we emailed you', button: 'Reset password' },
};

export const AuthScreen: React.FC = () => {
  const { login, register, loginWithBiometric, requestPasswordReset, resetPassword, isBiometricAvailable, isBiometricEnabled } = useAuth();
  const { theme, themeMode } = useTheme();

  const [mode, setMode] = useState<Mode>('login');
  const [name, setName] = useState('');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [code, setCode] = useState('');
  const [showPass, setShowPass] = useState(false);
  const [error, setError] = useState('');
  const [isSubmitting, setIsSubmitting] = useState(false);
  const emailRef = useRef<React.ComponentRef<typeof TextInput>>(null);
  const passwordRef = useRef<React.ComponentRef<typeof TextInput>>(null);

  const isLogin = mode === 'login';
  const clearError = () => setError('');

  // The email is kept: whoever switches screens is usually the same person.
  const goTo = (next: Mode) => {
    clearError();
    setPassword('');
    setCode('');
    setMode(next);
  };

  const problem = (cleanEmail: string): string | null => {
    if (mode === 'register' && !name.trim()) return 'Please enter your name';
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(cleanEmail)) return 'Please enter a valid email address';
    if (mode === 'reset' && !/^\d{6}$/.test(code.trim())) return 'Enter the 6-digit code from the email';
    if (mode !== 'forgot' && !password) return 'Please enter your password';
    if ((mode === 'register' || mode === 'reset') && password.length < MIN_PASSWORD_LENGTH) return `Use at least ${MIN_PASSWORD_LENGTH} characters for your password`;
    return null;
  };

  const handleSubmit = async () => {
    if (isSubmitting) return;
    const cleanEmail = email.trim().toLowerCase();
    const issue = problem(cleanEmail);
    setError(issue ?? '');
    if (issue) return;

    setIsSubmitting(true);
    try {
      const res =
        mode === 'login' ? await login(cleanEmail, password)
        : mode === 'register' ? await register(name.trim(), cleanEmail, password)
        : mode === 'forgot' ? await requestPasswordReset(cleanEmail)
        : await resetPassword(cleanEmail, code, password);
      if (!res.success) setError(res.error ?? 'Something went wrong');
      else if (mode === 'forgot') goTo('reset');
    } catch (err: any) {
      setError(err?.message || 'Something went wrong');
    } finally {
      setIsSubmitting(false);
    }
  };

  const handleBiometricLogin = async () => {
    clearError();
    const res = await loginWithBiometric();
    if (!res.success) setError(res.error ?? 'Biometric login failed');
  };

  return (
    <KeyboardAvoidingView
      behavior={Platform.OS === 'ios' ? 'padding' : 'height'}
      style={[styles.root, { backgroundColor: theme.bg }]}
    >
      <ScrollView
        contentContainerStyle={styles.scroll}
        keyboardShouldPersistTaps="handled"
        keyboardDismissMode="on-drag"
        showsVerticalScrollIndicator={false}
      >
        {/* ── Brand ── */}
        <View style={styles.brand}>
          <View style={[styles.logoMark, { backgroundColor: themeMode === 'dark' ? '#111827' : '#0f172a' }]}>
            <WalletCards size={34} color="#10b981" strokeWidth={2.2} />
          </View>
          <Text style={[styles.brandOwner, { color: theme.income }]}>{"Suwan's"}</Text>
          <Text style={[styles.brandName, { color: theme.text }]}>FundManager</Text>
          <Text style={[styles.brandTagline, { color: theme.muted }]}>
            {COPY[mode].tagline}
          </Text>
        </View>

        {/* ── Form ── */}
        <View style={styles.form}>
          {/* Name (register only) */}
          {mode === 'register' && (
            <View style={styles.fieldWrap}>
              <Text style={[styles.fieldLabel, { color: theme.muted }]}>Full Name</Text>
              <TextInput
                value={name}
                onChangeText={v => {
                  setName(v);
                  clearError();
                }}
                placeholder="Your name"
                placeholderTextColor={theme.muted}
                autoCapitalize="words"
                autoComplete="name"
                maxLength={60}
                onSubmitEditing={() => emailRef.current?.focus()}
                style={[
                  styles.field,
                  {
                    backgroundColor: theme.fieldBg,
                    borderColor: theme.line,
                    color: theme.text,
                  },
                ]}
                returnKeyType="next"
              />
            </View>
          )}

          {/* Email */}
          <View style={styles.fieldWrap}>
            <Text style={[styles.fieldLabel, { color: theme.muted }]}>Email</Text>
            <TextInput
              ref={emailRef}
              value={email}
              onChangeText={v => {
                setEmail(v);
                clearError();
              }}
              placeholder="you@example.com"
              placeholderTextColor={theme.muted}
              keyboardType="email-address"
              autoCapitalize="none"
              autoCorrect={false}
              autoComplete="email"
              textContentType="username"
              editable={mode !== 'reset'}
              onSubmitEditing={() => (mode === 'forgot' ? handleSubmit() : passwordRef.current?.focus())}
              style={[
                styles.field,
                {
                  backgroundColor: theme.fieldBg,
                  borderColor: theme.line,
                  color: theme.text,
                },
              ]}
              returnKeyType="next"
            />
          </View>

          {mode === 'reset' && (
            <View style={styles.fieldWrap}>
              <Text style={[styles.fieldLabel, { color: theme.muted }]}>Code</Text>
              <TextInput
                value={code}
                onChangeText={v => { setCode(v); clearError(); }}
                placeholder="6-digit code"
                placeholderTextColor={theme.muted}
                keyboardType="number-pad"
                autoComplete="one-time-code"
                textContentType="oneTimeCode"
                maxLength={6}
                style={[styles.field, { backgroundColor: theme.fieldBg, borderColor: theme.line, color: theme.text }]}
              />
              <Text style={[styles.hint, { color: theme.muted }]}>
                If this address has an account, the code arrives within a minute. Check spam too.
              </Text>
            </View>
          )}

          {/* Password */}
          {mode !== 'forgot' && (
          <View style={styles.fieldWrap}>
            <View style={styles.labelRow}>
              <Text style={[styles.fieldLabel, { color: theme.muted }]}>{mode === 'reset' ? 'New password' : 'Password'}</Text>
              {isLogin && (
                <TouchableOpacity onPress={() => goTo('forgot')} hitSlop={12} accessibilityRole="button">
                  <Text style={[styles.forgot, { color: theme.accent }]}>Forgot password?</Text>
                </TouchableOpacity>
              )}
            </View>
            <View
              style={[
                styles.passwordWrap,
                { backgroundColor: theme.fieldBg, borderColor: theme.line },
              ]}
            >
              <TextInput
                ref={passwordRef}
                value={password}
                onChangeText={v => {
                  setPassword(v);
                  clearError();
                }}
                placeholder={isLogin ? '••••••••' : 'Min. 8 characters'}
                placeholderTextColor={theme.muted}
                secureTextEntry={!showPass}
                autoCorrect={false}
                autoComplete={isLogin ? 'current-password' : 'new-password'}
                textContentType={isLogin ? 'password' : 'newPassword'}
                autoCapitalize="none"
                style={[styles.passwordInput, { color: theme.text }]}
                returnKeyType="done"
                onSubmitEditing={handleSubmit}
              />
              <TouchableOpacity
                onPress={() => setShowPass(p => !p)}
                hitSlop={{ top: 14, bottom: 14, left: 14, right: 14 }}
                accessibilityRole="button"
                accessibilityLabel={showPass ? 'Hide password' : 'Show password'}
              >
                {showPass ? (
                  <EyeOff size={17} color={theme.muted} strokeWidth={1.8} />
                ) : (
                  <Eye size={17} color={theme.muted} strokeWidth={1.8} />
                )}
              </TouchableOpacity>
            </View>
          </View>
          )}

          {/* Error */}
          {!!error && (
            <View
              style={[
                styles.errorBand,
                {
                  backgroundColor: 'rgba(239,68,68,0.08)',
                  borderColor: 'rgba(239,68,68,0.2)',
                },
              ]}
            >
              <Text style={[styles.errorText, { color: theme.expense }]}>
                {error}
              </Text>
            </View>
          )}

          {/* Submit */}
          <TouchableOpacity
            style={[
              styles.btn,
              styles.btnPrimary,
              { backgroundColor: theme.text },
              isSubmitting && styles.btnDisabled,
            ]}
            onPress={handleSubmit}
            disabled={isSubmitting}
            activeOpacity={0.85}
          >
            {isSubmitting ? (
              <ActivityIndicator size="small" color={theme.card} />
            ) : (
              <Text style={[styles.btnText, { color: theme.card }]}>
                {COPY[mode].button}
              </Text>
            )}
          </TouchableOpacity>

          {/* Biometric login button (if enabled) */}
          {isLogin && isBiometricAvailable && isBiometricEnabled && (
            <TouchableOpacity
              style={[
                styles.btn,
                styles.btnBio,
                { backgroundColor: theme.track, borderColor: theme.line },
              ]}
              onPress={handleBiometricLogin}
              activeOpacity={0.8}
            >
              <Fingerprint size={18} color={theme.text} strokeWidth={1.8} />
              <Text style={[styles.btnText, { color: theme.text }]}>
                Sign in with Biometrics
              </Text>
            </TouchableOpacity>
          )}
        </View>

        {/* ── Switch mode ── */}
        <View style={styles.switchRow}>
          <Text style={[styles.switchMuted, { color: theme.muted }]}>
            {isLogin ? "Don't have an account? " : mode === 'register' ? 'Already have an account? ' : 'Remembered it? '}
          </Text>
          <TouchableOpacity onPress={() => goTo(isLogin ? 'register' : 'login')} activeOpacity={0.7} hitSlop={12} accessibilityRole="button">
            <Text style={[styles.switchLink, { color: theme.accent }]}>
              {isLogin ? 'Sign up' : 'Log in'}
            </Text>
          </TouchableOpacity>
        </View>
      </ScrollView>
    </KeyboardAvoidingView>
  );
};

const styles = StyleSheet.create({
  root: {
    flex: 1,
  },
  scroll: {
    flexGrow: 1,
    justifyContent: 'center',
    paddingHorizontal: 28,
    paddingVertical: 40,
  },
  brand: {
    alignItems: 'center',
    marginBottom: 32,
  },
  logoMark: {
    width: 66,
    height: 66,
    borderRadius: 0,
    alignItems: 'center',
    justifyContent: 'center',
    marginBottom: 14,
    borderWidth: 1.5,
    borderColor: 'rgba(16, 185, 129, 0.45)',
    shadowColor: '#10b981',
    shadowOffset: { width: 0, height: 6 },
    shadowOpacity: 0.25,
    shadowRadius: 14,
    elevation: 8,
  },
  logoLetter: {
    fontSize: 20,
    fontWeight: '800',
    letterSpacing: -0.5,
  },
  brandOwner: {
    fontSize: 12,
    fontWeight: '700',
    letterSpacing: 1.5,
    textTransform: 'uppercase',
    marginBottom: 2,
  },
  brandName: {
    fontSize: 26,
    fontWeight: '800',
    letterSpacing: -0.6,
    marginBottom: 4,
  },
  brandTagline: {
    fontSize: 13,
  },
  form: {
    gap: 13,
    marginBottom: 20,
  },
  fieldWrap: {
    gap: 5,
  },
  fieldLabel: {
    fontSize: 11.5,
    fontWeight: '600',
    letterSpacing: 0.3,
    paddingLeft: 2,
  },
  field: {
    borderRadius: 0,
    borderWidth: 1,
    paddingHorizontal: 14,
    paddingVertical: 12,
    fontSize: 14,
    ...(Platform.OS === 'web' ? { outlineStyle: 'none' as any } : {}),
  },
  labelRow: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center' },
  forgot: { fontSize: 12.5, fontWeight: '600' },
  hint: { fontSize: 12, lineHeight: 17, paddingLeft: 2 },
  passwordWrap: {
    flexDirection: 'row',
    alignItems: 'center',
    borderRadius: 0,
    borderWidth: 1,
    paddingHorizontal: 14,
    paddingVertical: 12,
    gap: 10,
  },
  passwordInput: {
    flex: 1,
    fontSize: 14,
    paddingVertical: 0,
    ...(Platform.OS === 'web' ? { outlineStyle: 'none' as any } : {}),
  },
  errorBand: {
    borderRadius: 0,
    borderWidth: 1,
    paddingVertical: 9,
    paddingHorizontal: 12,
  },
  errorText: {
    fontSize: 12.5,
    fontWeight: '500',
    textAlign: 'center',
  },
  btn: {
    borderRadius: 0,
    paddingVertical: 12,
    paddingHorizontal: 16,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 8,
  },
  btnPrimary: {
    // filled with theme.text
  },
  btnBio: {
    borderWidth: 1,
  },
  btnDisabled: {
    opacity: 0.65,
  },
  btnText: {
    fontSize: 14,
    fontWeight: '600',
    letterSpacing: -0.1,
  },
  switchRow: {
    flexDirection: 'row',
    justifyContent: 'center',
    alignItems: 'center',
    marginTop: 4,
  },
  switchMuted: {
    fontSize: 13,
  },
  switchLink: {
    fontSize: 13,
    fontWeight: '600',
  },
});


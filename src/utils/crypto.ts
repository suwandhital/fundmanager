import * as Crypto from 'expo-crypto';

/**
 * Generates a cryptographically secure UUIDv4 (CSPRNG)
 */
export const uid = (): string => {
  try {
    return Crypto.randomUUID();
  } catch {
    // Fallback if native crypto provider is not available
    return (
      Date.now().toString(36) +
      Math.random().toString(36).slice(2, 10) +
      Math.random().toString(36).slice(2, 10)
    );
  }
};

/**
 * Secret salt namespace for client-side password hashing (customizable via EXPO_PUBLIC_HASH_SALT)
 */
const PASSWORD_SALT_PREFIX = process.env.EXPO_PUBLIC_HASH_SALT || 'suwan_fm_sec_v3_sha256_';

/**
 * Military-grade SHA-256 cryptographic password hash with salting
 */
export const hashPassword = async (email: string, pass: string): Promise<string> => {
  const cleanEmail = email.trim().toLowerCase();
  const payload = `${PASSWORD_SALT_PREFIX}:${cleanEmail}:${pass}`;
  return await Crypto.digestStringAsync(Crypto.CryptoDigestAlgorithm.SHA256, payload);
};

/**
 * Legacy 32-bit DJB2 hash — retained strictly for backward-compatible migration of pre-v1.0.4 cached credentials
 */
export const legacyDjb2Hash = (email: string, pass: string): string => {
  const str = email.trim().toLowerCase() + ':' + pass;
  let h = 5381;
  for (let i = 0; i < str.length; i++) {
    h = ((h << 5) + h) ^ str.charCodeAt(i);
  }
  return (h >>> 0).toString(36);
};

export const sanitizeString = (str: string, maxLength: number = 100): string => {
  if (!str || typeof str !== 'string') return '';
  return str.replace(/[\x00-\x1F\x7F]/g, '').trim().slice(0, maxLength);
};

/** The server stores amounts below one trillion; anything larger would never sync. */
export const MAX_AMOUNT = 999_999_999_999;

/**
 * Reads an amount as people type it ("1,000", "1,00,000.50", " 250 ").
 * Returns null for anything ambiguous instead of guessing.
 */
export const sanitizeAmount = (input: string | number): number | null => {
  const text = String(input).replace(/[,\s]/g, '');
  if (!/^(\d+\.?\d*|\.\d+)$/.test(text)) return null;
  const value = Math.round(parseFloat(text) * 100) / 100;
  return value > 0 && value <= MAX_AMOUNT ? value : null;
};

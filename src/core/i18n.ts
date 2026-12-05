/**
 * Interface language (menus, messages, errors shown to a person).
 *
 * Source strings are written in Portuguese and double as the message key: `t('Texto em português')`.
 * The English catalog translates each one; a missing entry falls back to the Portuguese text,
 * and a test guarantees every key used in the code has an English entry.
 *
 * Text sent to AI agents (skills, prompts, injected hook context) is NOT translated here.
 */
import { en } from '../locales/en.js';

export type Locale = 'pt-BR' | 'en';

/** `pt`, `pt_BR.UTF-8`, `pt-PT`… → Portuguese; anything else → English; C/POSIX/empty → undefined. */
export function normalizeLocale(raw: string | undefined): Locale | undefined {
  const value = (raw ?? '').trim();
  if (!value) return undefined;
  const lower = value.toLowerCase();
  if (lower === 'c' || lower === 'posix') return undefined;
  const language = lower.split(/[._@:-]/)[0];
  if (!language) return undefined;
  return language === 'pt' ? 'pt-BR' : 'en';
}

type Env = Record<string, string | undefined>;

/**
 * Order: TRAILSPEC_LANG → LC_ALL → LC_MESSAGES → LANG → LANGUAGE → the OS locale reported by Intl
 * (the only source on Windows, where LANG usually does not exist).
 */
export function detectLocale(
  env: Env = process.env,
  osLocale: () => string | undefined = () => {
    try {
      return Intl.DateTimeFormat().resolvedOptions().locale;
    } catch {
      return undefined;
    }
  }
): Locale {
  for (const key of ['TRAILSPEC_LANG', 'LC_ALL', 'LC_MESSAGES', 'LANG']) {
    const found = normalizeLocale(env[key]);
    if (found) return found;
  }
  const languageList = env.LANGUAGE?.split(':').find((entry) => entry.trim().length > 0);
  const fromList = normalizeLocale(languageList);
  if (fromList) return fromList;
  return normalizeLocale(osLocale()) ?? 'en';
}

let override: Locale | undefined;
let cached: Locale | undefined;

export function getLocale(): Locale {
  if (override) return override;
  // The explicit variable is re-read on every call so tests and wrappers can flip it at runtime.
  const forced = normalizeLocale(process.env.TRAILSPEC_LANG);
  if (forced) return forced;
  cached ??= detectLocale();
  return cached;
}

/** Forces a locale (tests, `--lang`). Call with no argument to go back to detection. */
export function setLocale(locale?: Locale): void {
  override = locale;
  if (!locale) cached = undefined;
}

function interpolate(template: string, params?: Record<string, string | number>): string {
  if (!params) return template;
  return template.replace(/\{(\w+)\}/g, (whole, name: string) =>
    name in params ? String(params[name]) : whole
  );
}

/** Translates `message` (Portuguese source) into the active locale, filling `{placeholders}`. */
export function t(message: string, params?: Record<string, string | number>): string {
  const text = getLocale() === 'en' ? (en[message] ?? message) : message;
  return interpolate(text, params);
}

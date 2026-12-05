/**
 * Content language of a project (the language of generated docs: spec headings, file names,
 * skills, instruction block). Separate from the per-user interface language (see i18n.ts).
 *
 * Readers accept BOTH languages everywhere, so a plan can mix PT and EN documents.
 * Projects created before this setting existed are Portuguese.
 */
import fs from 'node:fs';
import path from 'node:path';
import yaml from 'js-yaml';
import { detectLocale, type Locale } from './i18n.js';

export type ContentLang = Locale;

export function resolveContentLang(repoDir?: string): ContentLang {
  if (repoDir) {
    const configPath = path.join(repoDir, '.trailspec', 'config.yaml');
    if (fs.existsSync(configPath)) {
      try {
        const cfg = yaml.load(fs.readFileSync(configPath, 'utf8'), { schema: yaml.JSON_SCHEMA }) as
          | { content_language?: string }
          | null;
        return cfg?.content_language === 'en' ? 'en' : 'pt-BR';
      } catch {
        return 'pt-BR';
      }
    }
  }
  return detectLocale();
}

/** Picks the text for a language. */
export function pick<T>(lang: ContentLang, texts: { pt: T; en: T }): T {
  return lang === 'en' ? texts.en : texts.pt;
}

export const BUSINESS_SPEC = { pt: 'spec-negocio.md', en: 'business-spec.md' } as const;
export const TECHNICAL_SPEC = { pt: 'spec-tecnica.md', en: 'technical-spec.md' } as const;
export const BUSINESS_SPEC_NAMES: string[] = [BUSINESS_SPEC.en, BUSINESS_SPEC.pt];
export const TECHNICAL_SPEC_NAMES: string[] = [TECHNICAL_SPEC.en, TECHNICAL_SPEC.pt];

export const businessSpecName = (lang: ContentLang): string => pick(lang, BUSINESS_SPEC);
export const technicalSpecName = (lang: ContentLang): string => pick(lang, TECHNICAL_SPEC);

/** Existing file name of a spec inside a story folder (either language), if any. */
export function findSpecFile(storyDir: string, names: string[]): string | undefined {
  return names.find((n) => fs.existsSync(path.join(storyDir, n)));
}

export const BLOCKING_HEADING_TEXT = { pt: 'Perguntas Bloqueantes', en: 'Blocking Questions' } as const;
export const FACTS_HEADING_TEXT = { pt: 'Fatos Confirmados', en: 'Confirmed Facts' } as const;
export const ASSUMPTIONS_HEADING_TEXT = { pt: 'Suposições', en: 'Assumptions' } as const;

/** Heading regexes that accept both languages. */
export const BLOCKING_HEADING = /^##\s+(?:Perguntas Bloqueantes|Blocking Questions)[^\n]*$/im;
export const FACTS_HEADING = /^##\s+(?:Fatos Confirmados|Confirmed Facts)[^\n]*$/im;
/** "Nothing here" placeholder bullets (either language). */
export const NONE_PLACEHOLDER = /^\s*[-*]\s+\*?\(?\s*(?:nenhum|none)[^\n]*$/i;

import { spawn } from 'node:child_process';
import { getLocale } from '../core/i18n.js';
import { t } from '../core/i18n.js';

/** Where the documentation lives: the repository's `docs/` folder on GitHub. */
export const DOCS_BASE_URL = 'https://github.com/EldorLabs/trailspec/blob/main';

export type DocsTopic = 'guide' | 'forks' | 'drivers';

export const DOCS_TOPICS: Record<DocsTopic, { pt: string; en: string; label: string }> = {
  guide: { pt: 'docs/USER-GUIDE.pt-BR.md', en: 'docs/USER-GUIDE.md', label: 'Guia de uso' },
  forks: { pt: 'docs/FORKS.pt-BR.md', en: 'docs/FORKS.md', label: 'Guia para forks' },
  drivers: { pt: 'docs/agent-drivers.md', en: 'docs/agent-drivers.md', label: 'Drivers de agente' },
};

export interface DocsOptions {
  topic?: string;
  /** Print the link only, without opening the browser. */
  noOpen?: boolean;
  /** Test hook: how a URL is opened. */
  open?: (url: string) => void;
}

export interface DocsResult {
  topic: DocsTopic;
  url: string;
  opened: boolean;
}

/** URL of a documentation topic in the language of the interface. */
export function docsUrl(topic: DocsTopic): string {
  const file = DOCS_TOPICS[topic][getLocale() === 'pt-BR' ? 'pt' : 'en'];
  return `${DOCS_BASE_URL}/${file}`;
}

function openInBrowser(url: string): void {
  const [command, args] =
    process.platform === 'win32' ? ['cmd', ['/c', 'start', '', url]] : process.platform === 'darwin' ? ['open', [url]] : ['xdg-open', [url]];
  const child = spawn(command as string, args as string[], { stdio: 'ignore', detached: true });
  child.on('error', () => undefined);
  child.unref();
}

/** `trailspec docs [guide|forks|drivers]`: prints the GitHub link and opens it in the browser. */
export function executeDocs(options: DocsOptions = {}): DocsResult {
  const wanted = (options.topic ?? 'guide').toLowerCase();
  const topic = (Object.keys(DOCS_TOPICS) as DocsTopic[]).find((k) => k === wanted);
  if (!topic) {
    throw new Error(t('Tema de documentação desconhecido: "{topic}". Use: {known}.', { topic: wanted, known: Object.keys(DOCS_TOPICS).join(', ') }));
  }
  const url = docsUrl(topic);
  if (options.noOpen) return { topic, url, opened: false };
  (options.open ?? openInBrowser)(url);
  return { topic, url, opened: true };
}

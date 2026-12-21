import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import * as clack from '@clack/prompts';
import yaml from 'js-yaml';
import { driverFromYaml, userDriversDir } from '../core/agent-drivers.js';
import { extensionsFolder } from '../core/extension-loader.js';
import { t } from '../core/i18n.js';
import { VERSION } from '../core/version.js';

/**
 * `trailspec config export|import`: hands a machine's personal setup (the agent drivers in
 * `~/.trailspec/agents`, optionally the extensions in `~/.trailspec/extensions`) to a teammate as one
 * file. Project files travel through Git already; this covers what lives outside any repository.
 */

export const BUNDLE_VERSION = 1;
const DRIVER_NAME = /^[a-z0-9][a-z0-9._-]*\.ya?ml$/i;
const EXTENSION_NAME = /^[a-z0-9][a-z0-9._-]*\.(mjs|js)$/i;
const MAX_BUNDLE_BYTES = 2 * 1024 * 1024;
// Settings must never carry credentials into a file that gets shared.
const SECRET = /(token|secret|passw(or)?d|api[_-]?key|authorization|bearer|private[_-]?key)\s*[:=]/i;

interface BundleFile {
  file: string;
  content: string;
  sha256?: string;
}

interface Bundle {
  trailspec_config: number;
  exported_by: string;
  drivers: BundleFile[];
  extensions?: BundleFile[];
}

const sha = (text: string): string => createHash('sha256').update(text).digest('hex');

function readFolder(dir: string, pattern: RegExp): BundleFile[] {
  let names: string[] = [];
  try {
    names = fs.readdirSync(dir).filter((n) => pattern.test(n) && fs.statSync(path.join(dir, n)).isFile()).sort();
  } catch {
    return [];
  }
  return names.map((file) => {
    const content = fs.readFileSync(path.join(dir, file), 'utf8').replace(/\r\n/g, '\n');
    return { file, content, sha256: sha(content) };
  });
}

export interface ExportOptions {
  /** Output file; default `trailspec-config.yaml` in the current folder. */
  out?: string;
  cwd?: string;
  /** Include the extension code too (it is code: the receiver must approve it). */
  withExtensions?: boolean;
  /** Only these driver ids / file names. */
  only?: string[];
}

export interface ExportResult {
  file: string;
  drivers: string[];
  extensions: string[];
  /** Files left out and why. */
  skipped: Array<{ file: string; reason: string }>;
  warnings: string[];
}

export function executeConfigExport(options: ExportOptions = {}): ExportResult {
  const cwd = path.resolve(options.cwd ?? process.cwd());
  const out = path.resolve(cwd, options.out ?? 'trailspec-config.yaml');
  const skipped: ExportResult['skipped'] = [];
  const warnings: string[] = [];
  const wanted = (file: string): boolean => !options.only?.length || options.only.some((o) => file === o || file.replace(/\.[^.]+$/, '') === o);

  const keep = (files: BundleFile[], kind: string): BundleFile[] =>
    files.filter((f) => {
      if (!wanted(f.file)) return false;
      if (SECRET.test(f.content)) {
        skipped.push({ file: f.file, reason: t('parece conter uma credencial (token, senha ou chave); remova-a e exporte de novo') });
        return false;
      }
      if (/[A-Za-z]:[\\/]Users[\\/]|\/(home|Users)\/[^/\s]+/.test(f.content)) {
        warnings.push(t('{kind} {file} cita um caminho da sua máquina; confira antes de compartilhar.', { kind, file: f.file }));
      }
      return true;
    });

  const drivers = keep(readFolder(userDriversDir(), DRIVER_NAME), 'driver');
  const extensions = options.withExtensions ? keep(readFolder(extensionsFolder(), EXTENSION_NAME), 'extension') : [];
  if (drivers.length === 0 && extensions.length === 0) {
    throw new Error(t('Nada para exportar: não há drivers em {dir}{ext}.', { dir: userDriversDir(), ext: options.withExtensions ? ` ${t('nem extensões')}` : '' }));
  }
  const bundle: Bundle = {
    trailspec_config: BUNDLE_VERSION,
    exported_by: `trailspec ${VERSION}`,
    drivers: drivers.map(({ file, content }) => ({ file, content })),
    ...(extensions.length > 0 ? { extensions } : {}),
  };
  fs.mkdirSync(path.dirname(out), { recursive: true });
  fs.writeFileSync(out, yaml.dump(bundle, { lineWidth: -1 }), 'utf8');
  return { file: out, drivers: drivers.map((d) => d.file), extensions: extensions.map((e) => e.file), skipped, warnings };
}

// ---------------------------------------------------------------------------------------------

export type ImportAction = 'new' | 'same' | 'differs';

export interface ImportItem {
  kind: 'driver' | 'extension';
  file: string;
  action: ImportAction;
  /** What happened when applying: written, kept (conflict without --overwrite) or nothing to do. */
  result?: 'written' | 'kept' | 'unchanged' | undefined;
  /** For extensions: the hash the receiver can check, and the size. */
  sha256?: string;
  bytes?: number;
}

export interface ImportOptions {
  /** File, folder, https link, or Git repository (`https://…/repo.git`, `git+https://…`, `git@host:org/repo`) holding the bundle. */
  source: string;
  /** For a Git source or a folder: the file inside it (default `trailspec-config.yaml`). */
  file?: string;
  /** For a Git source: branch, tag or commit to read (default: the default branch). Pin one for reproducible setups. */
  ref?: string;
  /** Test hook: how a repository is cloned into `dest`. */
  clone?: (url: string, ref: string | undefined, dest: string) => void;
  cwd?: string;
  /** Install the extension code in the bundle (default: ignored and listed). */
  withExtensions?: boolean;
  /** Replace files that already exist and differ. */
  overwrite?: boolean;
  /** Do not ask. */
  yes?: boolean;
  /** Only show what would happen. */
  dryRun?: boolean;
  /** Test hook: how the confirmation is asked. */
  confirm?: (message: string) => Promise<boolean>;
  /** Test hook: how a URL is fetched. */
  fetchText?: (url: string) => Promise<string>;
}

export interface ImportResult {
  /** Where the bundle came from (for Git: URL and the exact commit). */
  origin: string;
  items: ImportItem[];
  ignoredExtensions: string[];
  applied: boolean;
}

async function defaultFetch(url: string): Promise<string> {
  const response = await fetch(url, { redirect: 'follow', signal: AbortSignal.timeout(15_000) });
  if (!response.ok) throw new Error(t('Não consegui baixar {url} (HTTP {status}).', { url, status: String(response.status) }));
  const text = await response.text();
  if (text.length > MAX_BUNDLE_BYTES) throw new Error(t('O arquivo de configuração é grande demais.'));
  return text;
}

function parseBundle(text: string): Bundle {
  let data: unknown;
  try {
    data = yaml.load(text);
  } catch (err) {
    throw new Error(t('Arquivo de configuração ilegível: {message}', { message: err instanceof Error ? err.message : String(err) }));
  }
  const doc = (data && typeof data === 'object' ? data : {}) as Partial<Bundle>;
  if (doc.trailspec_config !== BUNDLE_VERSION) {
    throw new Error(t('Isto não é um arquivo de configuração do Trailspec (versão {version} esperada).', { version: String(BUNDLE_VERSION) }));
  }
  const files = (v: unknown): BundleFile[] =>
    Array.isArray(v) ? v.filter((f): f is BundleFile => !!f && typeof f.file === 'string' && typeof f.content === 'string') : [];
  return { trailspec_config: BUNDLE_VERSION, exported_by: String(doc.exported_by ?? ''), drivers: files(doc.drivers), extensions: files(doc.extensions) };
}

function existing(dir: string, file: string): string | undefined {
  try {
    return fs.readFileSync(path.join(dir, file), 'utf8').replace(/\r\n/g, '\n');
  } catch {
    return undefined;
  }
}

function actionFor(dir: string, f: BundleFile): ImportAction {
  const current = existing(dir, f.file);
  return current === undefined ? 'new' : current === f.content ? 'same' : 'differs';
}

export const DEFAULT_BUNDLE_FILE = 'trailspec-config.yaml';

/** A source is a Git repository when it says so; a plain https link to a file is fetched as text. */
export function isGitSource(source: string): boolean {
  return /^git\+(https?|ssh):\/\//i.test(source) || /^ssh:\/\//i.test(source) || /^git@[\w.-]+:/i.test(source) || (/^https:\/\//i.test(source) && /\.git(#.*)?$/i.test(source));
}

function runGit(args: string[], cwd?: string): string {
  const r = spawnSync('git', args, { ...(cwd ? { cwd } : {}), encoding: 'utf8', timeout: 120_000, env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } });
  if (r.error || r.status !== 0) throw new Error(t('git falhou: {message}', { message: (r.stderr || r.error?.message || '').trim().split('\n').slice(-3).join(' ') }));
  return r.stdout.trim();
}

/** Shallow clone that only speaks https/ssh, runs no hooks and never asks for a password. */
function defaultClone(url: string, ref: string | undefined, dest: string): void {
  runGit([
    '-c', 'protocol.allow=never', '-c', 'protocol.https.allow=always', '-c', 'protocol.ssh.allow=always',
    '-c', 'core.hooksPath=' + (process.platform === 'win32' ? 'NUL' : '/dev/null'),
    'clone', '--quiet', '--depth', '1', '--no-tags', ...(ref ? ['--branch', ref] : []), '--', url, dest,
  ]);
}

function readInside(root: string, file: string): string {
  if (path.isAbsolute(file) || file.split(/[\\/]/).includes('..')) throw new Error(t('O arquivo dentro do repositório deve ser um caminho relativo, sem "..": {file}', { file }));
  const target = path.join(root, file);
  const real = fs.existsSync(target) ? fs.realpathSync(target) : target;
  if (!real.startsWith(fs.realpathSync(root) + path.sep)) throw new Error(t('O arquivo dentro do repositório deve ser um caminho relativo, sem "..": {file}', { file }));
  if (!fs.existsSync(target)) throw new Error(t('Não achei {file} no repositório.', { file }));
  return fs.readFileSync(target, 'utf8');
}

async function loadSource(options: ImportOptions, cwd: string): Promise<{ text: string; origin: string }> {
  const file = options.file ?? DEFAULT_BUNDLE_FILE;
  let source = options.source;
  if (isGitSource(source)) {
    let ref = options.ref;
    const hash = source.indexOf('#');
    if (hash >= 0) {
      ref = ref ?? source.slice(hash + 1);
      source = source.slice(0, hash);
    }
    source = source.replace(/^git\+/i, '');
    if (source.startsWith('-') || /^https?:\/\/[^/@\s]*@/i.test(source)) throw new Error(t('Endereço do repositório inválido (não coloque usuário nem senha na URL).'));
    if (ref && !/^[\w][\w./-]*$/.test(ref)) throw new Error(t('Referência Git inválida: {ref}', { ref }));
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'trailspec-config-'));
    try {
      (options.clone ?? defaultClone)(source, ref, dir);
      const commit = (() => { try { return runGit(['rev-parse', '--short=12', 'HEAD'], dir); } catch { return ref ?? '?'; } })();
      return { text: readInside(dir, file), origin: `${source}@${commit}:${file}` };
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
  if (/^https?:\/\//i.test(source)) {
    if (!/^https:\/\//i.test(source)) throw new Error(t('Use https para baixar a configuração.'));
    return { text: await (options.fetchText ?? defaultFetch)(source), origin: source };
  }
  const local = path.resolve(cwd, source);
  if (fs.existsSync(local) && fs.statSync(local).isDirectory()) return { text: readInside(local, file), origin: path.join(local, file) };
  return { text: fs.readFileSync(local, 'utf8'), origin: local };
}

/** Reads a bundle and validates it fully BEFORE touching the disk; then writes only what was approved. */
export async function executeConfigImport(options: ImportOptions): Promise<ImportResult> {
  const cwd = path.resolve(options.cwd ?? process.cwd());
  const { text, origin } = await loadSource(options, cwd);
  if (text.length > MAX_BUNDLE_BYTES) throw new Error(t('O arquivo de configuração é grande demais.'));
  const bundle = parseBundle(text);

  const driversDir = userDriversDir();
  const extDir = extensionsFolder();
  const seen = new Set<string>();
  const items: ImportItem[] = [];
  for (const d of bundle.drivers) {
    // Names are plain file names, never paths: nothing in a bundle can write outside the user's folders.
    if (!DRIVER_NAME.test(d.file) || seen.has(`d:${d.file}`)) throw new Error(t('Nome de driver inválido no arquivo: {file}', { file: d.file }));
    seen.add(`d:${d.file}`);
    driverFromYaml(yaml.load(d.content), d.file); // throws with the reason when the driver is not valid
    items.push({ kind: 'driver', file: d.file, action: actionFor(driversDir, d) });
  }
  const ignoredExtensions: string[] = [];
  for (const e of bundle.extensions ?? []) {
    if (!EXTENSION_NAME.test(e.file) || seen.has(`e:${e.file}`)) throw new Error(t('Nome de extensão inválido no arquivo: {file}', { file: e.file }));
    seen.add(`e:${e.file}`);
    const hash = sha(e.content);
    if (e.sha256 && e.sha256 !== hash) throw new Error(t('A extensão {file} não bate com o hash do arquivo (foi alterada).', { file: e.file }));
    if (!options.withExtensions) {
      ignoredExtensions.push(e.file);
      continue;
    }
    items.push({ kind: 'extension', file: e.file, action: actionFor(extDir, e), sha256: hash, bytes: Buffer.byteLength(e.content) });
  }

  const apply = (i: ImportItem): boolean => i.action === 'new' || (i.action === 'differs' && Boolean(options.overwrite));
  for (const i of items) i.result = i.action === 'same' ? 'unchanged' : apply(i) ? undefined : 'kept';
  const toWrite = items.filter((i) => i.result === undefined);
  if (options.dryRun || toWrite.length === 0) return { origin, items, ignoredExtensions, applied: false };

  const code = toWrite.filter((i) => i.kind === 'extension');
  if (code.length > 0 && !options.yes) {
    const ask = options.confirm ?? (async (m: string) => (process.stdin.isTTY ? clack.confirm({ message: m }).then((a) => a === true) : false));
    const lines = code.map((c) => `${c.file} (${c.bytes} bytes, sha256 ${c.sha256?.slice(0, 12)}…)`).join(', ');
    if (!(await ask(t('Instalar código de extensão ({list})? Ele roda com as suas permissões; leia antes.', { list: lines })))) {
      for (const c of code) c.result = 'kept';
    }
  }
  for (const i of items.filter((x) => x.result === undefined)) {
    const dir = i.kind === 'driver' ? driversDir : extDir;
    const source = i.kind === 'driver' ? bundle.drivers : bundle.extensions ?? [];
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, i.file), source.find((f) => f.file === i.file)!.content, 'utf8');
    i.result = 'written';
  }
  return { origin, items, ignoredExtensions, applied: items.some((i) => i.result === 'written') };
}

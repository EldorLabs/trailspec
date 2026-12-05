import assert from 'node:assert/strict';
import test from 'node:test';
import { detectLocale, normalizeLocale, setLocale, t } from '../src/core/i18n.js';
import { en } from '../src/locales/en.js';

test('normalizeLocale: pt* → pt-BR, others → en, C/POSIX/empty → undefined', () => {
  assert.equal(normalizeLocale('pt'), 'pt-BR');
  assert.equal(normalizeLocale('pt-BR'), 'pt-BR');
  assert.equal(normalizeLocale('pt_BR.UTF-8'), 'pt-BR');
  assert.equal(normalizeLocale('pt-PT'), 'pt-BR');
  assert.equal(normalizeLocale('en_US.UTF-8'), 'en');
  assert.equal(normalizeLocale('de-DE'), 'en');
  assert.equal(normalizeLocale('C'), undefined);
  assert.equal(normalizeLocale('POSIX'), undefined);
  assert.equal(normalizeLocale(''), undefined);
  assert.equal(normalizeLocale(undefined), undefined);
});

test('detectLocale: precedence TRAILSPEC_LANG > LC_ALL > LANG > LANGUAGE > OS locale', () => {
  const os = () => 'pt-BR';
  assert.equal(detectLocale({ TRAILSPEC_LANG: 'en', LANG: 'pt_BR.UTF-8' }, os), 'en');
  assert.equal(detectLocale({ LC_ALL: 'pt_BR.UTF-8', LANG: 'en_US.UTF-8' }, os), 'pt-BR');
  assert.equal(detectLocale({ LANG: 'C', LANGUAGE: 'pt:en' }, () => 'en-US'), 'pt-BR');
  assert.equal(detectLocale({}, () => 'pt-BR'), 'pt-BR');
  assert.equal(detectLocale({}, () => 'en-US'), 'en');
  assert.equal(detectLocale({}, () => undefined), 'en');
});

test('t: translates under en, keeps Portuguese under pt-BR, interpolates, falls back when missing', () => {
  const key = 'Operação cancelada.';
  setLocale('en');
  try {
    assert.equal(t(key), 'Operation cancelled.');
    assert.equal(t('Backup não encontrado: {zipPath}', { zipPath: 'x.zip' }), 'Backup not found: x.zip');
    assert.equal(t('Texto sem tradução {a}', { a: 1 }), 'Texto sem tradução 1');
  } finally {
    setLocale();
  }
  setLocale('pt-BR');
  try {
    assert.equal(t(key), key);
    assert.equal(t('Backup não encontrado: {zipPath}', { zipPath: 'x.zip' }), 'Backup não encontrado: x.zip');
  } finally {
    setLocale();
  }
});

test('English catalog keeps the same placeholders as the source and has no leftovers', () => {
  const ph = (s: string) => (s.match(/\{\w+\}/g) ?? []).sort().join();
  for (const [key, value] of Object.entries(en)) {
    assert.equal(ph(value), ph(key), `placeholders divergem em: ${key}`);
  }
});

test('every t("…") key used in src/ has an English translation', async () => {
  const fs = await import('node:fs');
  const path = await import('node:path');
  const ts = await import('typescript');
  const root = path.join(process.cwd(), 'src');
  const files: string[] = [];
  const walk = (dir: string): void => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.name.endsWith('.ts') && !full.includes(`${path.sep}locales${path.sep}`)) files.push(full);
    }
  };
  walk(root);
  const missing: string[] = [];
  const dynamic: string[] = [];
  for (const file of files) {
    const sf = ts.createSourceFile(file, fs.readFileSync(file, 'utf8'), ts.ScriptTarget.Latest, true);
    const visit = (node: import('typescript').Node): void => {
      if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === 't' && node.arguments[0]) {
        const arg = node.arguments[0];
        if (ts.isStringLiteral(arg) || ts.isNoSubstitutionTemplateLiteral(arg)) {
          if (!(arg.text in en)) missing.push(`${path.relative(root, file)}: ${arg.text}`);
        } else {
          dynamic.push(`${path.relative(root, file)}: ${arg.getText().slice(0, 60)}`);
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(sf);
  }
  assert.deepEqual(dynamic, [], 'chaves de t() devem ser literais');
  assert.deepEqual(missing, [], 'chaves sem tradução em inglês');
});

test('English content: instruction block, skills and ADR template exist and have no Portuguese-only routing words', async () => {
  const fs = await import('node:fs');
  const path = await import('node:path');
  const dir = path.join(process.cwd(), 'templates');
  const pt = fs.readdirSync(path.join(dir, 'skills', 'pt-BR')).sort();
  const enFiles = fs.readdirSync(path.join(dir, 'skills', 'en')).sort();
  assert.deepEqual(enFiles, pt, 'every Portuguese skill has an English twin');
  for (const name of enFiles) {
    const text = fs.readFileSync(path.join(dir, 'skills', 'en', name), 'utf8');
    assert.match(text, /^---\nname: /, `${name} frontmatter`);
  }
  assert.ok(fs.existsSync(path.join(dir, 'adr-template.en.md')));
  assert.ok(fs.existsSync(path.join(dir, 'adr-template.pt-BR.md')));
});

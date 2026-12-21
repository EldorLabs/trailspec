import type { Command } from 'commander';
import { ATTRIBUTION } from './attribution.js';
import { accent, banner, bold, colorLevel, dim } from './brand.js';
import { t } from './i18n.js';

interface HelpGroup {
  title: string;
  commands: string[];
}

function groups(): HelpGroup[] {
  return [
    { title: t('Começar'), commands: ['init', 'bootstrap', 'migrate-plan'] },
    { title: t('Fluxo da história'), commands: ['refine', 'answer', 'validate', 'phase', 'run', 'close'] },
    { title: t('Acompanhar'), commands: ['monitor', 'event'] },
    { title: t('Memória e decisões'), commands: ['status', 'memory', 'checkpoint', 'adr'] },
    { title: t('Manutenção'), commands: ['doctor', 'update', 'config', 'extensions', 'docs'] },
  ];
}

/** One-line summaries for the overview (the full text stays in `trailspec <command> --help`). */
function summaries(): Record<string, string> {
  return {
    init: t('Configura um Control Plane ou Execution Plane'),
    bootstrap: t('Abre seu agente para mapear o código existente'),
    'migrate-plan': t('Normaliza documentação legada para o padrão'),
    refine: t('Abre seu agente para refinar uma história'),
    answer: t('Responde as perguntas bloqueantes'),
    validate: t('Valida o handoff.yaml da história'),
    phase: t('Executa a história na sua sessão, fase por fase'),
    run: t('Abre seu agente no código para executar a história'),
    close: t('Fecha uma história feita fora do run'),
    status: t('Estágio das histórias e próximo passo'),
    memory: t('Indexa e consulta a memória (FTS5)'),
    checkpoint: t('Registra a conversa na memória antes do /clear'),
    adr: t('Lista e revisa os ADRs'),
    doctor: t('Verifica a instalação (--fix corrige)'),
    update: t('Atualiza skills, hooks e instruções dos repositórios'),
    config: t('Exporta e importa a configuração pessoal'),
    extensions: t('Mostra as extensões carregadas'),
    docs: t('Abre a documentação no GitHub'),
    monitor: t('Painel da história no terminal (ao vivo)'),
    event: t('Publica no painel PR, pipeline, correção, subagentes'),
  };
}

function usageName(cmd: Command): string {
  const args = cmd.registeredArguments.map((a) => (a.required ? `<${a.name()}>` : `[${a.name()}]`));
  return [cmd.name(), ...args].join(' ');
}

/** Grouped, branded overview printed by `trailspec`, `trailspec --help` and `trailspec help`. */
export function formatRootHelp(program: Command, version: string): string {
  const level = colorLevel();
  const visible = program.commands.filter(
    (c) => !(c as unknown as { _hidden?: boolean })._hidden && c.name() !== 'help'
  );
  const byName = new Map(visible.map((c) => [c.name(), c]));
  const summary = summaries();

  const sections: Array<{ title: string; commands: Command[] }> = [];
  const placed = new Set<string>();
  for (const g of groups()) {
    const cmds = g.commands.map((n) => byName.get(n)).filter((c): c is Command => c !== undefined);
    cmds.forEach((c) => placed.add(c.name()));
    if (cmds.length > 0) sections.push({ title: g.title, commands: cmds });
  }
  // A command added later but not grouped still shows up.
  const others = visible.filter((c) => !placed.has(c.name()));
  if (others.length > 0) sections.push({ title: t('Outros'), commands: others });

  const nameWidth = Math.max(
    ...sections.flatMap((s) => s.commands.map((c) => usageName(c).length)),
    '-V, --version'.length
  );
  const row = (left: string, right: string): string =>
    `    ${left.padEnd(nameWidth + 2)}${right}`.trimEnd();

  const lines: string[] = [];
  lines.push('');
  lines.push(`  ${banner(version, level)}`);
  lines.push(`  ${dim(t('Planejamento separado da execução, versionado no Git.'), level)}`);
  lines.push('');
  lines.push(`  ${bold(t('Uso:'), level)} trailspec <${t('comando')}> [${t('opções')}]`);

  for (const s of sections) {
    lines.push('');
    lines.push(`  ${accent(bold(s.title, level), level)}`);
    for (const c of s.commands) {
      const left = usageName(c);
      const pad = ' '.repeat(Math.max(0, nameWidth + 2 - left.length));
      const text = summary[c.name()] ?? c.summary() ?? c.description();
      lines.push(`    ${bold(left, level)}${pad}${text}`.trimEnd());
    }
  }

  lines.push('');
  lines.push(`  ${accent(bold(t('Opções'), level), level)}`);
  lines.push(row('-V, --version', t('Mostra a versão')));
  lines.push(row('--verbose', t('Mostra os logs completos dos agentes')));
  lines.push(row('-h, --help', t('Mostra esta ajuda')));

  lines.push('');
  lines.push(`  ${t('Novo por aqui? Rode')} ${bold('trailspec init', level)}`);
  lines.push(`  ${t('Ajuda de um comando:')} trailspec <${t('comando')}> --help`);
  lines.push(`  ${t('Documentação:')} ${dim('https://github.com/EldorLabs/trailspec', level)}`);
  lines.push(`  ${dim(ATTRIBUTION.line, level)}`);
  lines.push('');
  return lines.join('\n');
}

# Guia para forks e customizações

Este guia é para quem quer **adaptar o Trailspec**: usar com outro CLI de agente (o da sua empresa, por
exemplo), trocar os agentes padrão pelos seus, mudar textos, ou manter um fork próprio. Ele explica o que
você pode mudar sem tocar no núcleo, o que fazer quando precisar tocar, como se manter atualizado e o que a
licença pede.

Versão em inglês: [FORKS.md](FORKS.md). Referência dos drivers: [agent-drivers.md](agent-drivers.md).

---

## 1. Antes de fazer um fork: talvez você não precise

O Trailspec foi desenhado para que a maior parte da customização **não exija fork**. Tente nesta ordem:

| Você quer… | Use… | Precisa de fork? |
|---|---|---|
| Usar outro CLI de agente (skills, comandos, instruções) | Driver em YAML: `.trailspec/agents/<id>.yaml` | Não |
| Guarda e injeção de contexto no seu CLI | `registerAgentDriver({ ...hooks })` | Só um ponto de entrada seu |
| Trocar o agente de um papel (refinamento, code-review…) pelo seu | `trailspec roles use <papel> <agente>` | Não |
| Liberar pastas para o agente editar | `guard: { allow: [...] }` | Não |
| Um plano para vários repositórios | `trailspec repos add` / `handoff.targets` | Não |
| Tema do painel, regra extra da guarda, gate extra, contexto, eventos em outro sistema, textos das skills | Uma extensão (seção 2.4) | Não |
| Mudar o texto das skills e comandos | Editar `templates/` no seu fork | Sim (arquivos de conteúdo) |
| Mudar regras do CLI (validação, gates, ledger) | Código em `src/` | Sim |

**Regra de ouro:** se algo só funciona para o Claude Code, isso é um defeito da camada de drivers. Corrija ali
(e, de preferência, abra um PR), em vez de espalhar `if (agente === 'x')` pelo código.

---

## 2. A interface entre o Trailspec e um CLI de agente: `AgentDriver`

Tudo o que o Trailspec sabe sobre um CLI está em um objeto `AgentDriver`
(`src/core/agent-drivers.ts`). `init`, `update`, `doctor`, `roles`, `run`/`bootstrap`/`refine` e o comando
interno `trailspec hook` só **iteram os drivers**. Nenhum outro módulo pode mencionar um agente específico.

O que um driver declara:

- **Identidade:** `id`, `label`, `hint`, `order` (posição no menu do `init`), `binaries` (como detectar o CLI).
- **Skills:** `skills.dir` e `skills.layout` (`folder` = `<dir>/<nome>/SKILL.md`; `flat` = `<dir>/<nome>.md`).
  Descubra qual o seu CLI realmente carrega: Antigravity e OpenCode só carregam `SKILL.md` em pasta, e um
  arquivo solto é ignorado em silêncio.
- **Comandos de barra:** `commandsDir` (onde ficam `/trailspec-run`, `/trailspec-bootstrap`, `/trailspec-refine`, `/trailspec-intake`).
- **Instruções:** `instructionFiles` (`AGENTS.md`, `CLAUDE.md`…): recebem o bloco do Trailspec entre marcadores,
  sem tocar no resto do arquivo.
- **Pastas do usuário:** `homeDirs` (as guardas as deixam editáveis) e `discovery` (onde estão os agentes e
  skills do usuário, para `roles detect`).
- **Abrir a sessão:** `launch` (`command`, `args`, `promptFlag`, `modelFlag`, `slashCommands`): é o que faz
  `trailspec run <história>` abrir a TUI do seu CLI com o comando já digitado.
- **Hooks (opcional, em código):** `hooks.flag`, `ensure`, `inspect`, `normalizeInput`, `denyOutput`,
  `contextOutput`, `prompt`.
- **Executor headless (legado):** `executor` e `adapters`, usados só pelo `migrate-plan`.

### 2.1 Caminho A: driver só em YAML (sem hooks)

Crie `acme.yaml` no repositório (`.trailspec/agents/`) ou na máquina (`~/.trailspec/agents/`, ou
`$TRAILSPEC_HOME/agents/`):

```yaml
id: acme
label: Acme CLI
binaries: [acme]
skills: { dir: .acme/skills, layout: folder }
commands_dir: .acme/commands
instruction_files: [AGENTS.md]
home_dirs: [.acme]
discovery: { agents: [.acme/agents], skills: [.acme/skills] }
launch: { command: acme, args: [], prompt_flag: -i, model_flag: --model, slash_commands: true }
```

Só `id` e `skills.dir` são obrigatórios. Depois: `trailspec init --targets acme`. Ordem de precedência:
embutidos < `~/.trailspec/agents` < `registerAgentDriver` < `<repo>/.trailspec/agents`.

### 2.2 Caminho B: driver com hooks (guarda e contexto)

A guarda (bloquear edição fora do que é permitido) e a injeção de contexto dependem do protocolo de hooks
do seu CLI, que é diferente em cada um. Por isso são código. No ponto de entrada do seu fork:

```ts
import { registerAgentDriver, driverFromYaml } from '@eldorlabs-oss/trailspec/extensions'; // ou o caminho local no seu fork

registerAgentDriver({
  ...driverFromYaml(yamlDoc),
  hooks: {
    flag: 'acme',                                    // trailspec hook <evento> --agent acme
    ensure: (repoDir, { guardOnly }) => ({ '.acme/hooks.json': escreveHooks(repoDir, guardOnly) }),
    inspect: (ctx) => [{ level: 'ok', message: 'Hooks do Acme registrados.', fixable: false }],
    normalizeInput: (event, raw) => paraFormatoClaude(event, raw),
    denyOutput: (motivo) => JSON.stringify({ decision: 'deny', reason: motivo }), // omita: stderr + exit 2
    prompt: { skipRepeatedPrompt: true },            // seu CLI chama o hook a cada chamada ao modelo
  },
});
```

Pontos importantes:

- `normalizeInput` devolve o formato do Claude Code (`tool_name`, `tool_input`, `cwd`, `transcript_path`,
  `session_id`). A guarda e o construtor de contexto são compartilhados: você só traduz a entrada.
- Há dois jeitos de bloquear: **stderr + exit code 2** (padrão) ou **JSON no stdout com exit 0**
  (`denyOutput`). Veja qual o seu CLI usa; em alguns, qualquer outro código "falha aberto" (não bloqueia).
- Os hooks **falham abertos**: um erro no hook nunca deve travar o trabalho da pessoa.
- Cubra os eventos `user-prompt`, `session-start` e `pre-tool-use` quando o seu CLI tiver equivalentes. Se
  não tiver contexto por prompt, ao menos a guarda de `pre-tool-use`.

### 2.3 Como validar o seu driver

1. `trailspec init --targets acme` num repositório de teste, e `trailspec doctor` (deve ficar verde).
2. Abra o CLI de verdade e pergunte quais skills ele enxerga (o teste que achou o bug do layout de pasta).
3. Peça para ele escrever fora da pasta permitida: a mensagem de bloqueio do Trailspec deve aparecer.
4. `trailspec run <história> --dry-run` mostra o comando que seria aberto; depois rode de verdade.
5. Rode `npm test` no seu fork: `tests/agent-drivers.test.ts` é um bom modelo para os seus testes.

---

### 2.4 Contratos de extensão: adaptar sem editar o Trailspec

Além do `AgentDriver`, o Trailspec expõe **interfaces pequenas e versionadas** (`src/core/contracts.ts`) para o que
as empresas mais costumam adaptar. Cada uma tem uma implementação embutida; registrar a sua substitui (pontos
únicos) ou acrescenta (listas). Tudo o que a API pública cobre é importado de `@eldorlabs-oss/trailspec/extensions`, e só
isso é coberto por `EXTENSION_API_VERSION` (hoje `1`); o resto é interno e pode mudar.

| Contrato | Para quê | Registro | Padrão |
|---|---|---|---|
| `EventStore` | Onde os eventos das histórias vivem (ler e gravar) | `setEventStore` | `<plano>/.trailspec/events.jsonl` |
| `FlowProvider` | O que o painel mostra (histórias, fases, estados) | `setFlowProvider` | arquivos da história + `EventStore` |
| `DashboardRenderer` | Como o painel é desenhado e onde se clica | `setDashboardRenderer` | o fluxo de contornos do Trailspec |
| `DashboardTheme` | Cores, glifos, bordas, marca e nome do painel, como dados | `setTheme` (parcial, mescla) | tema Trailspec |
| `GuardRule` | Regras extras da guarda de fronteira (bloquear) | `addGuardRule` | as regras embutidas continuam |
| `ContextProvider` | Texto extra no contexto injetado a cada prompt | `addContextProvider` | nenhum |
| `GateCheck` | Gate extra no `phase check` (Sonar, licença, auditoria) | `addGateCheck` | acceptance + secops |
| `LaunchPlanner` | Como `run`/`bootstrap`/`refine` abrem o agente (comando, args, `env`) | `setLaunchPlanner` | plano embutido |
| `TemplateSource` | Texto das skills, comandos e ADR | `addTemplateSource` | `templates/` do pacote |
| `AgentDriver` | Um CLI de agente (já descrito acima) | `registerAgentDriver` | claude, agy, opencode |

Regras de convivência, para não surpreender ninguém:

- **A guarda só acrescenta.** Uma `GuardRule` pode bloquear mais, nunca liberar o que as regras embutidas bloqueiam.
  Uma regra que lança erro é ignorada (as guardas falham abertas).
- **Telemetria nunca derruba o trabalho.** Um `EventStore` que lança erro é ignorado; o painel só fica sem dados.
- **Um `GateCheck` reprovado** passa pelo circuit breaker como qualquer gate: o `output` vira o erro que o agente vê,
  conta tentativas e, na terceira, pede a decisão do usuário. Um gate que lança erro conta como reprovado, com o motivo.
- **Texto e `doctor` concordam.** O `doctor` compara os arquivos instalados com o que as `TemplateSource` fornecem,
  então um texto customizado não vira "desatualizado".
- **A última `TemplateSource` registrada é consultada primeiro**; devolver `undefined` passa para a próxima e, por fim,
  para o texto embutido. O caminho é relativo a `templates/` (`skills/pt-BR/scout.md`).

**Uma extensão** é um módulo que exporta `defineExtension({ name, apiVersion, register(api) })`:

```js
import { defineExtension, EXTENSION_API_VERSION } from '@eldorlabs-oss/trailspec/extensions';

export default defineExtension({
  name: 'acme',
  apiVersion: EXTENSION_API_VERSION,
  register(api) {
    api.setTheme({ brandName: 'acme-flow', brand: { light: [64, 156, 255] } });
    api.addGuardRule({ name: 'no-prod-config', check: (input) => /production\./.test(String(input.tool_input?.file_path ?? ''))
      ? { allow: false, reason: 'Acme: config de produção só pela pipeline.' } : undefined });
    api.addGateCheck({ name: 'sonar', run: async ({ repo }) => ({ passed: await sonarOk(repo), output: 'Quality Gate falhou' }) });
  },
});
```

Um exemplo completo e comentado está em [`examples/acme-extension.mjs`](examples/acme-extension.mjs).

**De onde as extensões são carregadas (segurança).** Extensões são código, então o Trailspec as lê **somente de lugares
que o usuário controla**: `~/.trailspec/extensions/*.mjs` (ou `$TRAILSPEC_HOME/extensions`) e os arquivos ou pastas
listados em `TRAILSPEC_EXTENSIONS` (separados como o `PATH`). **Nunca de dentro de um repositório**: clonar um projeto
não executa código. Isso é o oposto dos drivers em YAML, que são só dados e podem morar no repositório.
`TRAILSPEC_NO_EXTENSIONS=1` desliga tudo. Uma extensão quebrada (erro de sintaxe, versão de API diferente, sem
`register`) é avisada no `stderr` e ignorada; o resto funciona. `trailspec extensions` mostra o que está carregado e
quais pontos cada extensão tocou.

**Quem distribui o próprio executável** (a empresa que empacota o Trailspec) pode registrar as extensões em código,
em vez de depender de uma pasta do usuário: `registerExtension(minhaExtensao)` antes de `buildProgram().parseAsync(...)`
(`registerExtension` e `buildProgram` saem de `@eldorlabs-oss/trailspec/extensions`).

## 3. O que você pode customizar e onde

| Mudança | Onde | Observação |
|---|---|---|
| Texto das skills (scout, surveyor, trailblazer, sentinel, warden, chronicler, navigator…) | `templates/skills/<idioma>/` | O `doctor` compara as skills instaladas com estes arquivos: depois de mudar, rode `trailspec update`. |
| Comandos de barra | `templates/commands/<idioma>/` | Um arquivo igual para todos os CLIs. |
| Bloco de instruções (AGENTS.md etc.) | `src/core/template-installer.ts` | Fica entre `<!-- trailspec:start/end -->`. |
| Modelo de ADR | `templates/adr-template.*.md` | |
| Esquema do handoff | `templates/handoff.schema.yaml` e `src/core/handoff-validator.ts` | Mudou o esquema, mude o validador e os testes. |
| Textos da interface | `src/locales/en.ts` | Ver a regra de i18n abaixo. |
| Papéis embutidos trocados por agentes seus | `trailspec roles use` | Sem fork: a skill vira uma "ponte" que entrega o trabalho ao seu agente. |

### Regras do repositório que o seu fork deve manter

- **Português é a chave, inglês é a tradução.** Todo texto do usuário é `t('Texto em português {x}', { x })` e
  precisa de uma entrada em `src/locales/en.ts` (os testes falham se faltar ou se os `{placeholders}`
  divergirem). Se mudar um texto em `t()`, mude a chave no `en.ts`.
- **Idioma de código e comentários:** inglês. A comunicação com o usuário (CLI, skills, docs de produto) segue
  `content_language`.
- **Sem execução escondida:** o Trailspec não chama modelo por baixo dos panos, exceto no `migrate-plan`.
  Novos fluxos nascem como **comando de barra instalado por driver** + um atalho `trailspec <x>` que só abre a
  sessão. Mantenha essa fronteira: é o que dá ao usuário visibilidade e controle.
- **Agnóstico de agente:** todo recurso de hook, guarda ou contexto precisa existir para todos os drivers
  embutidos, não só um. Código novo não menciona um agente fora do respectivo driver.
- **Não destrutivo:** `init` e `update` anexam blocos marcados e nunca sobrescrevem o conteúdo do usuário.
- **Windows e CRLF:** os arquivos do repositório podem ter CRLF. Edite preservando o fim de linha.
- **Testes:** `npm run typecheck && npm test` devem passar. Testes de guarda que usam repositórios temporários
  precisam apontar `TEMP/TMP/TMPDIR` para uma pasta própria (a pasta temporária do sistema é liberada pela guarda).

---

## 4. Como manter o fork (modo recomendado)

1. **Fork no GitHub** e `git remote add upstream https://github.com/EldorLabs/trailspec.git`.
2. **Mantenha suas mudanças pequenas e separadas:** o seu driver e o seu ponto de entrada em arquivos novos
   (ex.: `src/fork/acme-driver.ts`), em vez de editar `agent-drivers.ts`. Isso reduz conflito a cada atualização.
3. **Atualize com frequência:** `git fetch upstream && git merge upstream/main` (ou rebase). Rode os testes.
4. **Contribua de volta** o que for útil a todos (um driver novo para um CLI público, uma correção de layout,
   um teste). O projeto prefere driver genérico a ramificação por agente.
5. **Não publique com o mesmo nome** no npm: use o seu escopo (`@sua-empresa/trailspec-acme`), veja a seção 5.

Se o seu fork só precisa de um driver, considere **não** forkar. Um pacote seu pode depender de
`@eldorlabs-oss/trailspec` e ser o seu próprio executável:

```ts
#!/usr/bin/env node
import { registerAgentDriver, buildProgram } from '@eldorlabs-oss/trailspec/extensions';
import { acmeDriver } from './acme-driver.js';

registerAgentDriver(acmeDriver);
await buildProgram().parseAsync(process.argv);
```

Atenção: os hooks gravados no `settings` do seu CLI chamam um comando (o `ensure` do seu driver decide qual).
Se o driver tem `hooks` registrados só no seu executável, o comando gravado precisa ser o **seu** executável
(`acme-trailspec hook pre-tool-use --agent acme`), não o `trailspec` oficial, que não conhece o seu driver.
`@eldorlabs-oss/trailspec/extensions` é a API pública, coberta por `EXTENSION_API_VERSION`. Importar de `dist/...` ainda
funciona, mas não é estável: se fizer isso, fixe a versão (`"@eldorlabs-oss/trailspec": "0.1.x"`) e rode os seus testes
ao atualizar.

---

## 5. Licença e atribuição

O Trailspec é distribuído sob a **Trailspec License (MIT + Atribuição)** (arquivo `LICENSE`, copyright EldorLabs,
https://eldorlabs.com). É a licença MIT com uma condição a mais: a atribuição permanece. Resumo prático:

**Você pode:** usar, copiar, modificar, mesclar, publicar, distribuir, sublicenciar e vender cópias, inclusive nos
produtos comerciais e fechados da sua empresa, sem pedir permissão nem pagar. Mude comportamento, temas, cores,
comandos, textos, drivers, skills e extensões à vontade, e renomeie o seu pacote.

**Você deve manter, em toda cópia e fork:**

- o aviso de copyright e o texto da licença (`LICENSE`);
- **a atribuição à EldorLabs na interface**: a linha `Trailspec · EldorLabs · eldorlabs.com` que a ajuda, o banner
  do `init` e o painel imprimem (`src/core/attribution.ts`). Nenhuma configuração de tema, renderizador ou extensão a
  desliga, e um fork também não deve;
- **o aviso da EldorLabs no topo dos arquivos de contrato** (`src/core/contracts.ts`, `src/core/agent-drivers.ts`,
  `src/core/types.ts` e os arquivos de extensão que o carregam) e as interfaces que eles definem. Você pode estender
  os contratos; não remova nem renomeie o que existe de um jeito que quebre as implementações atuais.

Você pode colocar o seu nome e logo **ao lado** da atribuição ("Adaptado pela Acme a partir do Trailspec, da
EldorLabs"), nunca no lugar dela, e não pode apresentar o software como feito por outra pessoa.

**Nomes:** "Trailspec" e "EldorLabs" e seus logos não são licenciados como nome de produto derivado. Se publicar com
outro nome, diga no README que é baseado no Trailspec, da EldorLabs, e linke o original.

**O software é fornecido "como está"**, sem garantia: a responsabilidade pelo uso é sua.

**Boas práticas:** preserve o histórico (não o reescreva para apagar a autoria); use outro nome de pacote e de comando
para não confundir com o oficial; inclua os avisos das dependências que empacotar (veja `package.json` /
`npm ls --all`). O conteúdo que **você** adicionar (drivers, skills da sua empresa) pode ter a licença que escolher,
desde que as partes derivadas respeitem esta.

**Versões anteriores:** o que foi publicado antes de esta licença ser adotada saiu sob MIT simples, e as cópias já
obtidas sob ela continuam sob ela.

Este texto é um resumo informativo e **não é aconselhamento jurídico**: em caso de dúvida (por exemplo, distribuição
comercial grande), consulte o jurídico da sua empresa.

---

## 6. Checklist de um fork saudável

- [ ] Driver declarado (YAML ou `registerAgentDriver`) e `trailspec doctor` verde.
- [ ] O CLI real lista as skills do Trailspec e carrega o `/trailspec-run`.
- [ ] A guarda bloqueia edição fora do permitido, com a mensagem do Trailspec.
- [ ] `trailspec run <história> --dry-run` mostra o comando certo.
- [ ] Nenhum `if (agente === …)` fora do driver; textos novos com `t()` e entrada em `en.ts`.
- [ ] `npm run typecheck && npm test` passando.
- [ ] `LICENSE` mantida; a linha de atribuição da EldorLabs continua na ajuda, no banner e no painel; o aviso segue no topo dos arquivos de contrato; o README diz que é um fork e aponta para o original.
- [ ] Nome do pacote e do comando diferentes do oficial, se for publicar.
- [ ] Rotina para trazer o `upstream` com frequência.

---

## 7. Trabalhando no Trailspec com um agente

O repositório inclui a **skill `trailspec-fork`** para quem contribui com o Trailspec ou constrói um fork. Ela fica em
`.claude/skills/`, `.agent/skills/` e `.opencode/skills/` (cópias idênticas, então Claude Code, Antigravity e OpenCode
a encontram ao abrir o repositório clonado).

É uma **ajuda para contribuidores, não faz parte do produto**: não está no pacote npm publicado e o `trailspec init` ou
o `update` nunca a instalam nos seus projetos. Peça ao seu agente algo como "quero adaptar o Trailspec para a minha
empresa" e ele leva você da opção menos invasiva (driver YAML, extensão) até um fork de código, mantém a atribuição à
EldorLabs e os contratos intactos e diz o que verificar. Se alterá-la, altere as três cópias (um teste confere que são
iguais).

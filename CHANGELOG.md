# Changelog

Formato baseado em [Keep a Changelog](https://keepachangelog.com/pt-BR/1.1.0/). Versionamento semântico.

## [Não lançado]

### Adicionado
- Curingas nos repositórios de código: `trailspec repos add "programas/*"` (entre aspas) faz da pasta antes do curinga a raiz do Execution Plane, que guarda o `.trailspec/`, as skills e os hooks; as pastas de projeto dentro dela não recebem nada. A guarda libera editar tudo dentro da raiz enquanto uma história roda (em qualquer projeto) e protege a raiz inteira do planejador. Projetos novos que casam com o padrão entram sozinhos; `doctor` e `repos list` mostram o que o curinga encontra. O `phase` passou a funcionar dentro de pastas de um repositório git maior (o escopo é medido só dentro da pasta do alvo) e a achar o plano a partir de uma pasta sem config própria. `targets[].path` não aceita curinga: liste cada projeto.
- Um plano para vários repositórios de código (1:N, ex.: microsserviços): `trailspec repos add|remove|list` vincula os repositórios (grava `code_repos`, mantém `code_repo` com o primeiro e configura o Execution Plane dos que ainda não têm), e o `handoff.yaml` ganha `targets` (`name`, `path`, branches opcionais) e `phases[].repo`. Cada repositório tem o seu `.trailspec/` e o seu ledger; `phase start` escolhe o repositório pelo diretório em que roda (ou `--repo <nome>`) e respeita `depends_on` entre repositórios sem deixar rastro enquanto espera. O `finish` grava `result.<repo>.yaml` e, quando todos terminam, o `result.yaml` agregado. A guarda do planejador protege todos os repositórios, e `update` e `doctor` percorrem o conjunto. `trailspec run` (sem supervisão) ainda não cobre histórias com vários repositórios.
- Guarda configurável: `guard: { allow: [...] }` no `config.yaml` libera caminhos extras (aceita curingas `*`, `**`, `?`; relativos partem da raiz do repositório) tanto para o planejador quanto para o agente de código durante a história, e `trailspec guard allow|remove|list` edita essa lista. As mensagens de bloqueio passam a indicar o comando. O `doctor` mostra a política efetiva, e `init`/`update` preservam `guard`. Ferramentas de build continuam bloqueadas no plano.
- Hooks e guarda também para o Antigravity (`agy`) e o OpenCode, não só para o Claude Code: o `init`/`update`/`doctor --fix` gravam `.agents/hooks.json` (PreToolUse, PreInvocation, SessionStart) e `.opencode/plugins/trailspec-guard.js`. O comando interno `trailspec hook <evento> --agent <claude|agy|opencode>` normaliza a entrada de cada agente, então a mesma guarda (planejador fora do código, código dentro do workspace) vale nos três. O plugin do OpenCode é um arquivo único que funciona nas duas gerações da API (V1 `server()` e V2 `setup()`), valida a guarda e, no repositório de planejamento, injeta o contexto a cada requisição (o prompt de sistema é remontado a cada chamada, então compactação ou sessão nova não perdem o contexto). No Antigravity o contexto é injetado uma vez por prompt do usuário.
- Guarda de workspace no repositório de código (hook `PreToolUse`, instalado pelo `init`/`update`): enquanto uma história roda (`.trailspec/state.json` existe), o agente só altera arquivos dentro do repositório de código; editar o plano ou outros projetos é bloqueado, assim como `rm`, `cp`, `mv`, `>` etc. com destino fora dele. Leituras seguem livres. Desative com `TRAILSPEC_GUARD=off` ou `guard: false` no `config.yaml`. O `doctor` confere o hook.
- `trailspec phase start|check|finish|status` e o comando de barra `/trailspec-run <história>`: execução interativa, em que a sessão aberta do seu agente (Claude Code, OpenCode, Antigravity) é o executor e o CLI só fornece as ferramentas determinísticas (ledger, escopo, critérios de aceite, secops, circuit breaker, documentação e `result.yaml`), sem chamar nenhum modelo. Você acompanha, interrompe e orienta no chat. Retoma da primeira fase não aprovada; fase travada só continua com `phase start --continue` depois da decisão do usuário. O `doctor` confere os comandos de barra e o `update` os mantém atualizados. `trailspec run` continua existindo para execução sem supervisão.
- `trailspec update [pastas…] [--all] [--scan <pasta>] [--dry-run]`: atualiza skills, hooks (inclui a guarda), blocos de instrução e `.gitignore` do repositório atual e do par vinculado (plano ↔ código); `--all` percorre todos os repositórios já usados nesta máquina (registro em `~/.trailspec/repos.json`, alterável com `TRAILSPEC_HOME`), `--scan` procura repositórios dentro de uma pasta. Mostra os arquivos alterados e preserva o conteúdo do usuário e a configuração.
- O hook `UserPromptSubmit` reforça o carregamento da skill `navigator` (até 3 vezes por sessão) quando o transcrito não mostra nenhuma skill de planejamento carregada.
- `trailspec doctor` avisa sobre arquivos `.md` soltos em `.claude/skills/`, que o Claude Code ignora (só descobre `<nome>/SKILL.md`).
- Skills: o `navigator` responde de volta à sessão que fez o pedido e dá respostas curtas a perguntas simples; o `scout` pesquisa memória e registros antes de perguntar ao solicitante.
- Guarda de fronteira do planejador (hook `PreToolUse`, `trailspec hook pre-tool-use`): no Control Plane bloqueia edição fora do plano, ferramentas de build, `gh` que altera (PR, release, workflow), `git` que altera repositório fora do plano e escrita no repositório de código. Leituras seguem livres; falha aberta; desative com `TRAILSPEC_GUARD=off` ou `guard: false` no `config.yaml`.
- `trailspec close <história> --note ...`: fecha uma história executada fora do `run` gravando `result.yaml` com `execution: manual` e as evidências (`--pr`, `--commit`, `--branch`); marca a spec como `done` quando concluída.
- O `init` do Execution Plane lista os arquivos que adicionou a um repositório existente e sugere como commitá-los (branch própria, ou só esses arquivos se houver outro trabalho em andamento).
- Menu de ajuda reorganizado: `trailspec --help` agrupa os comandos (Começar, Fluxo da história, Memória e decisões, Manutenção) com resumos de uma linha, esconde o comando interno `hook` e segue o idioma da interface. Comandos novos sem grupo aparecem em "Outros".
- Marca no terminal: `trailspec --version` e o início do `init` interativo mostram a logo em Braille com degradê (só em terminal com cor; sem cor ou em pipe, `--version` imprime apenas o número). `NO_COLOR` e `FORCE_COLOR` são respeitados.
- Suporte multilíngue. **Interface:** menus, mensagens, avisos e erros aparecem em português quando o idioma do computador é `pt`/`pt-BR` e em inglês nos demais casos (ordem: `TRAILSPEC_LANG`, `LC_ALL`, `LC_MESSAGES`, `LANG`, `LANGUAGE`, idioma do sistema). **Conteúdo do projeto:** `content_language` (`pt-BR` ou `en`) em `.trailspec/config.yaml`, definido no `init`, escolhe skills, bloco de instruções, template de ADR, contexto do hook, prompts e documentos gerados. Projetos antigos sem o campo continuam em português. Para mudar o idioma do conteúdo, edite o campo e rode `trailspec doctor --fix`.
- Leitores aceitam os dois idiomas: `business-spec.md` / `spec-negocio.md`, `technical-spec.md` / `spec-tecnica.md` e os títulos `Confirmed Facts` / `Fatos Confirmados`, `Blocking Questions` / `Perguntas Bloqueantes`.
- `trailspec adr list|accept|deprecate`: ciclo de vida dos ADRs. A skill `navigator` apresenta os propostos e só aceita depois da confirmação do usuário; o hook avisa quantos aguardam revisão.
- `trailspec checkpoint`: grava o resultado de uma conversa na memória (nota na história e ADR `proposed`) para limpar o chat sem perder nada; a skill `navigator` o usa.
- Hook `SessionStart` (`trailspec hook session-start`) reinicia o controle por sessão após `/clear`, compactação ou retomada.
- `trailspec status`: estágio de cada história, estado do índice FTS5 e próximo passo, sem LLM.
- `trailspec refine`: aciona `scout` ou `surveyor` conforme os artefatos da história.
- `trailspec answer`: registra respostas às perguntas bloqueantes e desbloqueia a história.
- Hook `UserPromptSubmit` do Claude Code (`trailspec hook user-prompt`) com estado das histórias e memória relacionada.
- Skill `navigator` (PO/orquestrador) e roteamento automático por estado nos arquivos de instrução.
- Opção **Outros** no `init` para CLIs personalizadas e forks, com `custom:<id>` como adaptador.
- Detecção de runtimes instalados no `init` (inclui `agy` para o Antigravity); ferramentas começam desmarcadas e só os arquivos das escolhidas são gerados.
- Consumo de tokens e custo no resumo das execuções com Claude.
- `migrate-plan` em 3 etapas: manifesto determinístico, contrato De/Para pela IA e materialização determinística, com higienização opcional dos originais (`.trailspec/backup.zip`, `--rollback`).

- `trailspec doctor [--fix]`: diagnóstico e correção não destrutiva da instalação.
- Busca da memória ignora palavras vazias (PT/EN), o que melhora o ranking de perguntas em linguagem natural.

- Licença MIT (`LICENSE`).

### Alterado
- **Escopo do handoff**: o novo campo `scope` (raiz do `handoff.yaml`) tem o padrão `workspace`: a fase pode alterar qualquer arquivo do repositório de código, exceto os de `read_only_files`; `allowed_files` passa a ser só o foco esperado (e pode ficar vazio) e a checagem de sobreposição entre fases não vale mais. `scope: files` mantém o modo estrito de antes. Vale para `trailspec run` e `trailspec phase`.
- Nova identidade visual: a cor da marca passou de roxo para vermelho-rosado (`#D42C49`) nos logos (`assets/*.svg`), nos diagramas do README e no terminal.
- Skills movidas para `templates/skills/<idioma>/` (`pt-BR` e `en`) e template de ADR para `adr-template.<idioma>.md`.
- O hook `UserPromptSubmit` não repete mais o contexto completo a cada mensagem: envia o bloco completo na primeira mensagem, quando o estado muda ou a cada 12 mensagens, e depois só um lembrete e a memória nova (cerca de 64% menos texto em 20 mensagens).
- Skills renomeadas com tema de expedição: `navigator`, `cartographer`, `scout`, `surveyor`, `trailblazer`, `warden`, `sentinel`, `chronicler` e `pathfinder`.
- No Claude Code, as skills são instaladas no formato `<nome>/SKILL.md`, o único que ele descobre.
- Seletores do `init` reimplementados (sem redesenho duplicado) e progresso estável com cronômetro por etapa.
- Modelos resolvidos apenas por `.trailspec/config.yaml` ou `--model`; nenhum nome de modelo fixo no código.

### Corrigido
- Falha de critério de aceite sem saída (por exemplo, `git grep` de ausência) deixava `last-error.log` vazio; agora o log traz o comando, o código de saída e a explicação.
- Control Plane: `.trailspec/` deixou de ser ignorado por inteiro; só os temporários (`index.db*`, `hook-state.json`, `backup.zip`, logs) ficam fora do Git, e `config.yaml` e os registros da migração são versionados. `doctor` avisa sobre o ignore antigo e `doctor --fix` migra. O Execution Plane continua ignorando a pasta toda.
- Skills `navigator` e `chronicler`: o planejador nunca integra nem abre PR (pede à sessão de código), só marca "concluída" com confirmação do usuário, só envia briefing a sessão confirmada, não inventa caminhos nem fatos, lê a mensagem externa inteira e usa `trailspec close` na execução manual. O `navigator` ficou mais curto (menos tokens).
- Versão mínima do Node corrigida para 22.13: o índice de memória usa `node:sqlite`, que não existe no Node 20, então o CLI não iniciava lá. `engines`, README, selo e matriz do CI (agora Node 22 e 24) foram atualizados.
- Aviso `ExperimentalWarning: SQLite` não é mais exibido.
- Histórias entregues sem `result.yaml` e pastas só com `legacy/` não aparecem mais como trabalho pendente.

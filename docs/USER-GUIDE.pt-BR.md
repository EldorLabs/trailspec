# Guia de uso do Trailspec

Como usar o Trailspec no dia a dia: da primeira configuração até planejar e desenvolver uma história, com
agentes próprios, vários repositórios e as proteções que ele traz.

Versão em inglês: [USER-GUIDE.md](USER-GUIDE.md). Para adaptar a outro CLI ou fazer um fork:
[FORKS.pt-BR.md](FORKS.pt-BR.md).

---

## 1. A ideia em um minuto

O Trailspec **não é um agente** e **não chama modelo escondido**. É um componente que roda junto do CLI do
agente que você já usa (Claude Code, Antigravity `agy`, OpenCode ou o da sua empresa) para dar:

- **Planejamento com padrão:** histórias refinadas em negócio e técnica, com contrato (`handoff.yaml`).
- **Qualidade:** fases com arquivos permitidos, critérios de aceite, revisão e circuit breaker de 3 tentativas.
- **Memória:** decisões (ADRs) e histórias em um índice local pesquisável, sem gastar tokens.
- **Economia de tokens:** o agente de código recebe só o recorte da história; o contexto é injetado sem repetição.
- **Fronteiras:** quem planeja não mexe no código, e quem codifica não sai do repositório.

Ele separa dois repositórios:

- **Control Plane (`*-plan`):** planejamento, `constitution.md`, `architecture-map.md`, ADRs em
  `memory-bank/decisions/`, histórias em `stories/`.
- **Execution Plane (`*-code`):** o código. Guarda `AGENTS.md`/instruções, `docs/arch-changelog.md` e a pasta
  efêmera `.trailspec/`.

Tudo é Markdown + YAML versionado no Git: legível, auditável com `git diff`, sem dependência de ferramenta.

---

## 2. Instalação

**Requisitos**

- **Node.js 22.13 ou mais novo** (`node --version`). Versões antigas não têm o `node:sqlite`, que o índice de
  memória usa; o comando para com uma mensagem clara, em vez de um erro de módulo.
- **Git**.
- Pelo menos uma CLI de agente (`claude`, `agy` ou `opencode`), ou a da sua empresa (seção 10.1).

**Instalar**

```bash
npm install -g @eldorlabs-oss/trailspec
trailspec --version
```

O `-g` instala para o sistema inteiro, então o `trailspec` funciona em qualquer pasta (você o usa no repositório
de planejamento e em cada repositório de código).

**Conferir**: `trailspec --version` mostra a versão e `trailspec --help` lista os comandos. Dentro de um
repositório que já tem o Trailspec, `trailspec doctor` confere a instalação.

**Atualizar e versões**

```bash
npm install -g @eldorlabs-oss/trailspec@latest     # atualizar
npm install -g @eldorlabs-oss/trailspec@0.1.1      # fixar uma versão
npm view @eldorlabs-oss/trailspec versions         # versões que existem
trailspec update                       # depois, em cada repositório: atualiza skills, comandos e hooks
```

Depois de atualizar a CLI, rode `trailspec update` nos seus repositórios (ou `trailspec update --all`) para que as
skills e os hooks instalados acompanhem a nova versão; o `trailspec doctor` avisa quando algo está desatualizado.

**Experimentar sem instalar**: `npx @eldorlabs-oss/trailspec --help` (baixa a cada uso; para o dia a dia, instale).

**Desinstalar**: `npm uninstall -g @eldorlabs-oss/trailspec`. Isso não mexe nos seus repositórios (os arquivos são Markdown e YAML
comuns); os seus drivers e extensões pessoais em `~/.trailspec/` também ficam.

**Se a instalação falhar**

| Sintoma | O que fazer |
|---|---|
| `EACCES` / "permission denied" no Linux ou macOS | Não use `sudo`. Instale o Node com um gerenciador de versões (`nvm`, `fnm`) ou aponte o npm para uma pasta sua: `npm config set prefix ~/.npm-global` e coloque `~/.npm-global/bin` no `PATH`. |
| `trailspec: command not found` / "não é reconhecido" | A pasta global não está no `PATH`. `npm prefix -g` mostra onde ela fica (o binário está nessa pasta, ou em `bin/`); adicione ao `PATH` e abra um terminal novo. No Windows, reabra o terminal depois de instalar. |
| "Trailspec needs Node.js 22.13 or newer" | Atualize o Node (`nvm install 22`, ou o instalador em nodejs.org) e rode de novo. O `npm` também avisa `EBADENGINE` durante a instalação. |
| `E404` / "not found" para o pacote | O nome é `@eldorlabs-oss/trailspec` (com o escopo). Confira erros de digitação e se o seu registro do npm é o público: `npm config get registry`. |
| Proxy corporativo ou registro privado | Configure `npm config set proxy ...` / `https-proxy`, ou peça ao seu time o registro que espelha o npm público. |
| Já existe outro `trailspec` no PATH | `which trailspec` (`where trailspec` no Windows) mostra qual roda; um `npm link` antigo de uma compilação do código é a causa comum: `npm unlink -g`. |

**Compilar a partir do código** (para contribuir ou testar mudanças ainda não lançadas):

```bash
git clone https://github.com/EldorLabs/trailspec.git
cd trailspec
npm install && npm run build && npm link
trailspec --version
```

Cada release também anexa o pacote (`.tgz`) na página do GitHub Releases, e ele pode ser instalado com
`npm install -g <caminho ou link do .tgz>`; o comando do npm acima é o jeito recomendado.

---

## 3. Primeira configuração: `trailspec init`

O `init` é o caminho principal: **configure tudo por ele** na primeira vez.

```bash
cd meu-produto            # a pasta onde você quer começar
trailspec init
```

O assistente pergunta, nesta ordem:

1. **O que você tem aqui:** projeto novo, código existente (brownfield), só planejamento ou caminhos
   personalizados. Ele cria o par `meu-produto-plan` + `meu-produto-code` (ou conecta os que já existem,
   **sem sobrescrever nada seu**: ele só anexa blocos marcados aos arquivos de instrução).
2. **Ferramentas:** quais CLIs de agente você usa (vêm desmarcados; só os marcados geram arquivos). CLIs de
   fork aparecem na lista se tiverem um driver (ver o guia de forks).
3. **Executor padrão:** qual CLI o `run`, `bootstrap` e `refine` abrem por padrão.
4. **Mais de um repositório de código?** Lista (`../api, ../web`) ou curinga (`services/*`). Veja a seção 9.
5. **Pastas extras que o agente de planejamento pode editar** (opcional): vira `guard.allow`.
6. **Agentes próprios:** se o `init` achar agentes seus (subagentes e skills), pergunta quais papéis passam a
   usá-los. Veja a seção 8.
7. **Mapear o código existente:** se já há código, oferece abrir a sessão do seu agente com
   `/trailspec-bootstrap`.

Sem terminal interativo (scripts, CI), os mesmos passos por flags:

```bash
trailspec init --plan-dir ../meu-produto-plan --code-dir . \
  --targets claude,agent --adapter claude \
  --code-dir ../api --guard-allow ../shared \
  --role-agent scout=meu-refinador
```

`--code-dir` pode repetir e aceita curinga (`--code-dir 'services/*'`).

**O que o `init` instala**

- No plano: skills `navigator`, `scout`, `surveyor`, `chronicler`, `cartographer`, `pathfinder`; os comandos de
  barra `/trailspec-bootstrap`, `/trailspec-refine` e `/trailspec-intake`; `constitution.md`, `architecture-map.md`,
  `memory-bank/`, `stories/`.
- No código: skills `trailblazer`, `sentinel`, `warden`, `chronicler`; o comando `/trailspec-run`;
  `docs/arch-changelog.md`; `.trailspec/` no `.gitignore`.
- Nos dois: o bloco de instruções (no `AGENTS.md`, `CLAUDE.md`…), os hooks de cada CLI e o
  `.trailspec/config.yaml` (versionado).
- O vínculo entre os dois repositórios é gravado **relativo** (`plan_repo: ../meu-produto-plan`), então o mesmo
  config funciona em qualquer clone.

Para conferir tudo a qualquer momento: `trailspec doctor` (e `trailspec doctor --fix` para corrigir).

---

## 4. O dia a dia, passo a passo

O fluxo de uma história:

```
conversar → scout (negócio) → surveyor (técnico + handoff) → /trailspec-run (código) → fechar
```

### 4.1 Conversar e criar a história (no plano)

Abra o seu agente **no repositório de planejamento** e converse em linguagem de produto: "qual o estado do
projeto?", "quero adicionar login social". A skill `navigator` responde, consulta a memória e, quando há uma
demanda, abre uma pasta em `stories/NNN-nome/`.

Comandos úteis:

```bash
trailspec status                       # estágio de cada história e o próximo passo
trailspec memory query "termos"        # busca determinística (FTS5), sem gastar token
```

### 4.2 Refinar: negócio e técnico

Na pasta da história:

- Sem `spec-negocio.md`: a skill **scout** cria a spec de negócio com *Fatos confirmados*, *Suposições* e
  *Perguntas bloqueantes*. Responda às perguntas no chat (ou `trailspec answer <história>`).
- Com spec de negócio e sem `handoff.yaml`: a skill **surveyor** escreve a `spec-tecnica.md` e o
  `handoff.yaml` (fases, arquivos permitidos, critérios de aceite).

Você pode pedir isso em conversa, ou abrir a sessão já com o comando:

```bash
trailspec refine stories/001-login-social      # abre o seu agente com /trailspec-refine
```

Valide o contrato antes de executar:

```bash
trailspec validate stories/001-login-social
```

O `handoff.yaml` define `target_repo`, a branch, o resumo, as restrições de arquitetura e a lista de fases
(`allowed_files`, `instructions`, `acceptance_commands`), além dos `quality_gates` (revisão, comando de
segurança, `max_retries: 3`). Tarefas que mexem nos mesmos arquivos ficam na mesma fase.

### 4.2.1 Atalho: o negócio já veio pronto (PO)

Em empresas, quem refina o negócio costuma ser o PO, **fora do Trailspec**. Nesse caso você entrega o documento
dele e começa direto pelo refinamento técnico, sem passar pelo `scout`. Há dois jeitos, e dão no mesmo:

**Direto no chat do agente** (aberto no repositório de planejamento): cole a história, ou aponte o arquivo, e diga
algo como "vamos refinar tecnicamente isso aqui". Não precisa de comando.

**Pelo atalho do terminal**, que abre o agente já nesse fluxo:

```bash
trailspec refine po-login-social.md   # arquivo com o negócio pronto: pula o negócio, refina o técnico
trailspec refine stories/001-login    # pasta de uma história que já existe: retoma de onde parou
trailspec refine                      # sem nada: o agente pergunta qual história, ou se é uma nova
```

O `refine` olha o argumento: **arquivo** = negócio pronto (cria `stories/NNN-.../` e guarda o original em
`fonte/`); **pasta** = história existente (negócio ou técnico, conforme o estágio); **nada** = o agente pergunta.

Nos dois jeitos o agente **não refaz o negócio**: guarda o texto do PO como Fatos Confirmados no
`spec-negocio.md` (com a referência a `fonte/`), leva detalhes técnicos que o PO escreveu para uma seção de notas
ao refinamento técnico, só levanta Perguntas Bloqueantes para o que realmente impede o técnico, roda
`memory index` e segue, na mesma sessão, para o `surveyor`: `spec-tecnica.md` e `handoff.yaml`. Depois é o fluxo
normal (`validate`, `run`). O original fica intacto em `fonte/`. O comando de barra por baixo é o
`/trailspec-intake`.

### 4.3 Executar: no repositório de código

```bash
cd ../meu-produto-code
trailspec run 001-login-social        # ou o caminho completo da história
```

O `run` **não executa nada escondido**: ele abre a TUI do seu agente (Claude Code, `agy`, OpenCode…) neste
repositório, com `/trailspec-run <história>` já digitado. A partir daí, você vê tudo no chat e pode
interromper ou orientar. O agente, seguindo o comando, faz em loop:

1. `trailspec phase start` — abre a próxima fase (arquivos permitidos, instruções, critérios).
2. Implementa **só** essa fase (skill `trailblazer`).
3. `trailspec phase check` — confere escopo, critérios de aceite e segurança. Se falhar, a skill `sentinel`
   corrige; no máximo **3 tentativas**. Na terceira falha, o circuit breaker trava e o agente para e pergunta a você
   (só continua com `trailspec phase start --continue` depois da sua decisão).
4. Ao fim das fases: revisão de código (skill `warden`, somente leitura) e documentação (`chronicler`).
5. `trailspec phase finish --review APPROVED` — grava `result.yaml` no plano e atualiza o
   `docs/arch-changelog.md`.

O agente **não** faz commit, push nem PR por conta própria: você decide.

Se a sessão cair, abra de novo e rode `trailspec run <história>`: o ledger (`.trailspec/state.json`) retoma da
primeira fase não aprovada. `trailspec phase status` mostra o andamento.

### 4.4 Fechar e seguir

- Revise o `result.yaml` e promova os ADRs propostos: `trailspec adr list`, `trailspec adr accept <id>`.
- Se você fez a história fora do fluxo (à mão), registre: `trailspec close stories/001-x --note "…" --pr …`.
- Antes de um `/clear` numa conversa longa: `trailspec checkpoint` guarda o resultado na memória (nota na
  história + ADR `proposed`).

### 4.5 Código existente (brownfield)

```bash
trailspec init                 # conecta o código existente, sem sobrescrever nada
trailspec bootstrap            # abre o agente com /trailspec-bootstrap
```

O agente mapeia o código em **modo somente leitura** e escreve `constitution.md` e `architecture-map.md` no
plano. Revise e corrija as regras implícitas de negócio: essa curadoria é sua.

### 4.6 Planejamento legado

Tem uma pasta cheia de documentos antigos no plano? `trailspec migrate-plan` os preserva em `legacy/`,
promove o que já segue o padrão, pede à IA só um contrato De/Para pequeno e gera constituição, mapa, ADRs e
histórias. Nada é apagado sem backup verificado (`--rollback` desfaz). **É o único comando que chama o modelo
por você.**

---

## 5.1 Acompanhar uma história: `monitor` e `event`

Cada história tem um ID curto, o número da pasta (`001` em `001-cupom`). Em **todos** os comandos que recebem uma
história você pode usar só o número: `trailspec run 1`, `refine 001`, `validate 1`, `close 1`. Quando o Trailspec
cria uma história (`refine <arquivo>`), ele mostra o ID e a dica de como acompanhar.

```bash
trailspec monitor 001           # painel ao vivo da história 001 (outro terminal ou painel do tmux)
trailspec monitor               # todas as histórias em andamento, uma linha cada (←/→ abre uma)
trailspec monitor 001 --once    # uma foto do estado e sai (também é o que sai sem terminal)
trailspec monitor 001 --json    # o mesmo estado em JSON, para outras ferramentas
```

O painel mostra o **fluxo** da história como blocos só de contorno (sem fundo preenchido). O estado aparece na cor
e também no traço da borda, então dá para ler até sem cor: âmbar e tracejado = aguardando, azul e grosso =
executando, verde e fino = concluída, coral e pontilhado grosso = falhou ou em ciclo de correção. Os conectores
ficam verdes à medida que cada etapa termina. O vermelho da marca Trailspec só aparece no cabeçalho e nos destaques.

```
 Ref. Negocial ──▶ Ref. Técnico ──▶ Implementação ──┬─▶ phase-1 · api  ✔
                                                    ├─▶ phase-2 · api  ● ×3   (3 subagentes)
                                                    └─▶ phase-3 · web  ◌ ──▶ Documentação ──▶ PR ──▶ FIM
                                                                              ▲                │
                                                                              └─ Correção ◀────┘
```

Abaixo do fluxo vêm o painel de detalhes, o resumo (fases concluídas, repositórios, fases em paralelo, subagentes,
retentativas), a lista de fases com a tentativa atual e a atividade recente.

**Interação.** Passe o **mouse** sobre um bloco (ou use `↑`/`↓`) para ver os detalhes dele: repositório, tentativa,
subagentes, dependências, observação e hora do último evento. O bloco ganha contorno duplo e o painel não pula de
lugar. Um clique fixa o bloco; clicar de novo solta. Na visão geral, clicar numa história abre o painel dela. Teclas:
`q` sai, `←`/`→` troca de história, `o` volta à visão geral, `Esc` solta o foco. O mouse precisa de um terminal que
reporte movimento (Windows Terminal, iTerm2, kitty, a maioria dos modernos); sem isso, as teclas fazem o mesmo.
Se o terminal for estreito, o fluxo vira uma lista vertical.

**De onde vêm os dados.** O Trailspec escreve sozinho o que ele sabe: o estágio do refinamento (pelos arquivos da
história) e cada fase (`phase start`, `check`, `finish`), no log `.trailspec/events.jsonl` do repositório de
planejamento (fora do Git). Com vários repositórios, tudo cai no mesmo log, então o painel junta os repositórios.
O que **só o orquestrador sabe** (PR, pipeline, correção, quantos subagentes) ele publica com `trailspec event`:

```bash
trailspec event 001 phase-2 running --agents 3 --repo api    # selo ×3 na fase
trailspec event 001 pr running --note "pipeline rodando"     # bloco PR
trailspec event 001 ci failed --note "Sonar reprovou"        # entra o ciclo de Correção (vermelho)
trailspec event 001 docs done
```

`<alvo>` é o ID de uma fase do `handoff.yaml` ou uma etapa livre (`docs`, `pr`, `ci`, `correction`); `<estado>` é
`waiting`, `running`, `done` ou `failed`. Qualquer agente ou script pode chamar, em qualquer CLI: é um comando de
terminal comum, que também roda a partir do repositório de código.

## 5. Memória e economia de tokens

- `trailspec memory index` reconstrói o índice; `trailspec memory query "…" --json` consulta. É local e
  determinístico.
- O hook injeta o contexto completo na primeira mensagem e depois só lembretes e memória nova.
- `trailspec checkpoint` antes do `/clear` evita perder o que foi decidido.
- O resumo das execuções do `migrate-plan` mostra tokens e custo estimado.

---

## 6. Configuração: `.trailspec/config.yaml`

Versionado no Git, por repositório. Campos principais:

```yaml
version: "1.0"
role: control-plane            # ou execution-plane
content_language: pt-BR        # pt-BR | en (idioma de skills, specs e prompts)
targets: [claude, agent]       # ferramentas instaladas (ids dos drivers)
default_adapter: claude        # qual CLI o run/bootstrap/refine abrem por padrão
plan_repo: ../meu-produto-plan # no código: onde está o plano (relativo)
code_repo: ../meu-produto-code # no plano: o código (ou code_repos: [...] para vários)
guard:                         # false desliga; ou liste caminhos extras liberados
  allow: ["../shared/**"]
roles:                         # papéis roteados para agentes seus (seção 8)
  scout: { agent: meu-refinador }
```

Variáveis de ambiente:

| Variável | Efeito |
|---|---|
| `TRAILSPEC_GUARD=off` | Desliga a guarda de fronteira (use só em emergência) |
| `TRAILSPEC_LANG` | Idioma da interface (`pt-BR` / `en`) |
| `TRAILSPEC_HOME` | Pasta de dados do usuário (registro de repositórios e drivers em `agents/`) |
| `TRAILSPEC_ADAPTER` | Executor padrão do `migrate-plan` |
| `--verbose` / `TRAILSPEC_VERBOSE=1` | Logs completos |

### Atualizar

```bash
trailspec update                 # skills, hooks, comandos e instruções do repositório atual e do par
trailspec update --all           # todos os repositórios que esta máquina já usou
trailspec update --dry-run       # só mostra o que mudaria
```

O `update` preserva o seu conteúdo e a sua configuração.

---

## 7. A guarda de fronteira

Um hook (`PreToolUse`) protege os dois lados, nos três CLIs embutidos:

- **No plano:** o agente só edita o próprio plano. Bloqueia edição do código, ferramentas de build, `gh` e
  `git` que alteram repositórios de fora. Leituras seguem livres.
- **No código, durante uma história:** o agente só altera dentro do repositório. `rm`, `cp`, `mv` e `>` com
  destino fora dele são bloqueados.

Quando bloqueia, a mensagem diz o que fazer. Para liberar **só um caminho** (aceita `*`, `**`, `?`):

```bash
trailspec guard allow ../shared/**
trailspec guard list
trailspec guard remove ../shared/**
```

Para desligar tudo: `guard: false` no config ou `TRAILSPEC_GUARD=off`. As guardas falham abertas: se o hook
quebrar, o seu trabalho não trava.

---

## 8. Usar os seus próprios agentes

Na empresa já existe um agente de refinamento técnico, outro de negócio, um de code-review, homologados? Use-os
no lugar dos padrões e mantenha a memória, as fases, o `validate` e os gates do Trailspec.

```bash
trailspec roles detect                         # lista agentes e skills seus (workspace e pasta do usuário)
trailspec roles use scout refinador-negocial   # papel scout → o seu agente
trailspec roles use warden code-review --kind skill
trailspec roles list
trailspec roles reset scout                    # volta ao padrão, byte a byte
```

Papéis: `scout` (negócio), `surveyor` (técnico), `trailblazer` (implementa), `sentinel` (corrige),
`warden` (revisa), `chronicler` (documenta).

A skill do papel vira uma **ponte**: mantém o nome e a descrição de ativação (então hooks, instruções e
comandos seguem iguais) e entrega o trabalho ao seu agente, dizendo o que a saída precisa conter e quais
conferências do CLI rodar depois. O `init` também oferece isso na primeira configuração
(`--role-agent papel=agente`).

Para um **CLI de agente diferente** (o da sua empresa), veja [FORKS.pt-BR.md](FORKS.pt-BR.md): basta um arquivo
YAML.

---

## 9. Vários repositórios (1:N)

Um plano pode dirigir vários repositórios de código (microsserviços, por exemplo).

```bash
trailspec repos add ../api ../web ../billing   # vincula (e configura o Execution Plane de cada um)
trailspec repos add "services/*"               # curinga: a pasta antes do * é o Execution Plane
trailspec repos list
```

Com **lista**, cada repositório tem o seu `.trailspec/`. Com **curinga**, a raiz (`services/`) tem o
`.trailspec/` e o agente pode editar tudo dentro dela; projetos novos que casam com o padrão entram sozinhos.

No `handoff.yaml`, declare os alvos e dê um `repo` a cada fase:

```yaml
targets:
  - { name: api, path: ../api }
  - { name: web, path: ../web }
phases:
  - { id: phase-1, repo: api, depends_on: [], ... }
  - { id: phase-2, repo: web, depends_on: [phase-1], ... }   # espera a fase da api
```

Cada repositório roda a sua parte na **sua própria sessão**: `cd ../api && trailspec run 001-x` e depois
`cd ../web && trailspec run 001-x` (ou `--repo web`). Se a fase espera outra de outro repositório, o comando avisa
e não deixa rastro. Quando todos terminam, o `result.yaml` agregado é gravado.

---

## 10. Escolhendo o agente e o modelo

```bash
trailspec run 001-x                     # usa o executor padrão do config
trailspec run 001-x --agent agy         # outro CLI (claude, agent/agy, opencode ou um driver seu)
trailspec run 001-x --model sonnet      # modelo da sessão
trailspec run 001-x --dry-run           # só mostra o comando que seria aberto
```

O `bootstrap` e o `refine` aceitam as mesmas opções (e `--plan-repo`).

### 10.1 Um fork de uma CLI embutida (a da sua empresa)

O exemplo é um fork do OpenCode chamado "Acme Code"; troque os nomes pelos seus. O `extends` funciona igual com `claude` e `agent` (Antigravity), desde que a sua CLI mantenha o protocolo daquela. Uma CLI que é fork do OpenCode costuma falar o mesmo protocolo: a mesma pasta de skills (`.opencode/skills`), os
mesmos comandos de barra, o mesmo plugin para a guarda. Nesse caso um **driver de cinco linhas** basta, e ele recebe
tudo o que o OpenCode recebe: skills, comandos `/trailspec-*`, bloco de instruções, guarda de fronteira e injeção de
contexto.

1. Crie `~/.trailspec/agents/acme-code.yaml` (ou `.trailspec/agents/acme-code.yaml` no repositório, para dividir com o
   time):

   ```yaml
   id: acme-code
   label: Acme Code (fork do OpenCode)
   extends: opencode          # herda pastas, abertura e guarda do OpenCode
   launch: { command: acme-code }   # só o que muda: o binário
   ```

   O que você escrever sobrescreve o que é herdado (`skills`, `commands_dir`, `instruction_files`,
   `launch.prompt_flag`, `launch.model_flag`...). Se o fork guarda seus arquivos em outro lugar (digamos
   `.acme-code/`), declare essas pastas e use `extends` só se o protocolo de plugins ainda for o do OpenCode; caso
   contrário veja [agent-drivers.md](agent-drivers.md).

2. Rode `trailspec init` e marque **Acme Code** na lista de ferramentas (ou
   `trailspec init --plan-dir ... --code-dir ... --targets acme-code`). A opção "Outros" do assistente é o caminho
   antigo: só instala skills e o bloco de instruções, sem comandos de barra, atalho nem guarda. Prefira o driver.
3. Confira: `trailspec doctor` mostra as skills, os comandos e "Plugin de guarda do OpenCode registrado", e
   `trailspec run 001-x --dry-run` imprime `acme-code --prompt=/trailspec-run ...`.
4. Abra a sessão pelos atalhos (`trailspec run`, `bootstrap`, `refine`). Os **targets** do repositório decidem qual
   CLI abre: um repositório configurado só para `acme-code` nunca abre um `opencode` comum que esteja instalado. Para
   forçar uma: `--agent acme-code`.

Observações:

- O "executor padrão" que o assistente pergunta é o headless, usado só pelo `migrate-plan`. Se o `opencode` comum não
  estiver instalado, o `doctor` avisa; é inofensivo, a menos que você rode `migrate-plan`. Escolha `ide-manual` para
  silenciar.
- O plugin da guarda fica em `.opencode/plugins/trailspec-guard.js`. Só funciona se o fork carregar plugins do
  OpenCode dali; confirme pedindo ao agente, num repositório de código, para editar um arquivo fora dos caminhos
  permitidos: ele deve ser bloqueado.
- Sempre confirme na CLI de verdade que as skills aparecem e que `/trailspec-run` é reconhecido; os testes não
  fazem isso por você.

### 10.2 Passando a sua configuração para um colega: `config export` e `config import`

O que mora no repositório (`.trailspec/config.yaml`, skills, comandos, hooks e um driver guardado em
`.trailspec/agents/`) chega ao colega pelo Git. O que mora **na sua máquina**, fora de qualquer repositório, não
chega: os seus drivers em `~/.trailspec/agents/` e as suas extensões em `~/.trailspec/extensions/`. Estes dois
comandos levam isso num arquivo só.

```bash
# você
trailspec config export                      # grava trailspec-config.yaml com os seus drivers
trailspec config export time.yaml --only acme-code      # só um
trailspec config export time.yaml --with-extensions     # inclui também o código das extensões (veja abaixo)

# o seu colega
trailspec config import time.yaml --dry-run  # mostra o que mudaria, não grava nada
trailspec config import time.yaml            # instala; aceita também um link https
trailspec doctor                             # num repositório, para conferir
```

Como se comporta, para compartilhar com segurança:

- **Só drivers por padrão.** Drivers são dados (YAML), então o arquivo pode ir num chat, num e-mail ou numa wiki
  interna.
- **Credenciais não saem.** Um arquivo que parece ter token, senha ou chave fica **de fora** e é avisado (remova o
  segredo e exporte de novo). Um arquivo que cita um caminho da sua máquina só gera um aviso.
- **Extensões são código**, então são opcionais dos dois lados: `export --with-extensions` as inclui, e quem recebe
  precisa passar `import --with-extensions` **e confirmar**, depois de ver nome, tamanho e hash de cada arquivo. O
  hash do arquivo é verificado, então uma cópia alterada no caminho é recusada. Leia o código antes de aceitar.
- **Nada é gravado antes de tudo ser validado.** Cada driver é lido (um inválido aborta a importação inteira), os
  nomes são só nomes de arquivo (sem pastas, sem `..`) e um link precisa ser `https`.
- **Sem surpresa com arquivos existentes.** Iguais são pulados; um diferente é **mantido**, a menos que você passe
  `--overwrite`. `-y/--yes` dispensa a pergunta (extensões ainda exigem `--with-extensions`).
- O estado próprio da sua máquina (por exemplo a lista de repositórios que o `update --all` conhece,
  `~/.trailspec/repos.json`) não é exportado: são caminhos que não significam nada em outro computador.

#### Versionando no Git (para uma empresa)

Coloque o arquivo num repositório que a sua empresa controla e todos importam de lá; atualizar a configuração vira
um pull request.

```bash
trailspec config import https://git.acme.io/plataforma/trailspec-setup.git                # branch padrão, trailspec-config.yaml
trailspec config import git@git.acme.io:plataforma/trailspec-setup.git --ref v2           # fixo numa tag, branch ou commit
trailspec config import https://git.acme.io/plataforma/trailspec-setup.git --file times/backend.yaml   # um arquivo por time
trailspec config import ../trailspec-setup                                                # um checkout local (pasta)
```

- Uma origem conta como **repositório Git** quando termina em `.git`, ou começa com `git@`, `ssh://` ou
  `git+https://`. Um link `https://` simples para um arquivo (um arquivo "raw", por exemplo) é baixado como texto.
  `#ref` no fim de uma URL Git equivale a `--ref`.
- O comando faz um clone raso e temporário (só https ou ssh, sem hooks, sem pedir senha, então usa as suas próprias
  credenciais Git ou chaves SSH), lê o único arquivo e apaga o clone. **Nunca coloque usuário ou token na URL**: ela
  é recusada.
- Ele imprime o **commit exato** que leu (`Origem: …setup.git@3fa9c1d2e4b7:times/backend.yaml`). **Fixe uma tag ou
  um commit com `--ref`** se quiser que todos recebam a mesma configuração até você decidir mudar.
- O arquivo precisa ficar dentro do repositório (sem `..`, sem caminho absoluto).
- Todas as regras de segurança acima continuam valendo. Evite colocar extensões num repositório compartilhado a menos
  que ele seja revisado como código, porque `--with-extensions` instala código executável.

---

## 11. Problemas comuns

| Sintoma | O que fazer |
|---|---|
| O agente não enxerga as skills | `trailspec doctor --fix` (o Antigravity e o OpenCode só carregam `<nome>/SKILL.md` em pasta) |
| "Control Plane não encontrado" | O vínculo relativo não bate com o seu layout de pastas: `trailspec init --role execution-plane --plan-repo <caminho>` |
| A guarda bloqueou algo legítimo | `trailspec guard allow <caminho>` (ou `TRAILSPEC_GUARD=off` em emergência) |
| O circuit breaker travou (PARE) | Leia o erro, decida com o agente; continue com `trailspec phase start --continue` |
| Skills desatualizadas depois de atualizar o Trailspec | `trailspec update` |
| O hook parou de funcionar | `trailspec doctor --fix` regrava `.claude/settings.json`, `.agents/hooks.json` e o plugin do OpenCode |
| A TUI não abre com o comando já digitado | Rode `--dry-run` para ver o comando; confira `launch` do driver |

---

## 12. Resumo dos comandos

| Comando | Para quê |
|---|---|
| `init` | Configura plano e código (assistente ou flags) |
| `bootstrap` | Abre o agente para mapear o código existente |
| `refine [história ou arquivo]` | Abre o agente para refinar. Sem nada, ele pergunta; com pasta, retoma a história; com arquivo (PO), pula o negócio e refina o técnico |
| `answer <história>` | Responde às perguntas bloqueantes |
| `validate <história>` | Valida o `handoff.yaml` |
| `run <história>` | Abre o agente no código para executar a história |
| `phase start/check/finish/status` | As ferramentas que o agente usa durante a execução |
| `close <história>` | Fecha uma história feita fora do fluxo |
| `monitor [história]` | Painel ao vivo no terminal (fluxo colorido, fases em paralelo, atividade) |
| `event <história> <alvo> <estado>` | Publica no painel PR, pipeline, correção, subagentes |
| `status` | Estágio de cada história e próximo passo |
| `memory index/query` | Índice e busca da memória |
| `checkpoint` | Guarda a conversa na memória antes do `/clear` |
| `adr list/accept/deprecate` | Ciclo de vida das decisões |
| `repos`, `guard`, `roles` | Vários repositórios, liberação da guarda, agentes próprios |
| `doctor [--fix]`, `update` | Verifica e atualiza a instalação |
| `config export/import` | Passa os seus drivers (e, se quiser, extensões) para um colega |
| `docs [guide\|forks\|drivers]` | Abre a documentação no GitHub |
| `migrate-plan` | Normaliza documentação legada (usa IA) |

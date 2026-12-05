# Trailspec

Protocolo aberto e CLI local-first, agnóstico de editor e de agente, que separa o **Control Plane** (planejamento, decisões e memória do produto) do **Execution Plane** (código-fonte).

Todo o conhecimento fica em Markdown + YAML versionado no Git: legível, auditável com `git diff` e sem dependência de fornecedor.

## Conceitos

| Conceito | O que é |
|---|---|
| **Control Plane** (`*-plan`) | Repositório de planejamento: `constitution.md`, `architecture-map.md`, ADRs em `memory-bank/decisions/` e histórias em `stories/` |
| **Execution Plane** (`*-code`) | Repositório de código; recebe só o recorte da história (`handoff.yaml`) |
| **Skills** | Papéis em Markdown que o agente executa (veja abaixo) |
| **Memória** | Índice local FTS5 (`.trailspec/index.db`) com ADRs, histórias e documentos legados |
| **Circuit breaker** | Falhas de validação têm no máximo 3 tentativas antes de escalar para uma pessoa |

## Skills

| Skill | Papel |
|---|---|
| `navigator` | Product Owner: estado do produto, prioridades, conversa e orquestração |
| `scout` | Refina a história no lado de negócio (fatos, suposições, perguntas bloqueantes) |
| `surveyor` | Refina o lado técnico e gera `spec-tecnica.md` + `handoff.yaml` |
| `trailblazer` | Implementa uma fase, restrito a `allowed_files` |
| `warden` | Revisão de código somente leitura |
| `sentinel` | Corrige falhas de testes, lint e segurança |
| `chronicler` | Fecha a entrega: changelog técnico e promoção de ADRs |
| `cartographer` | Mapeia um código existente (bootstrap) |
| `pathfinder` | Migra planejamento legado para o padrão Trailspec |

O usuário não precisa citar a skill: o bloco de roteamento em `AGENTS.md`/`CLAUDE.md`/`GEMINI.md` (e, no Claude Code, um hook) escolhe a skill pelo estado da história.

## Instalação

Requer Node.js 20 ou superior (usa `node:sqlite`).

```bash
npm install -g @eldorlabs/trailspec
trailspec init
```

O `init` interativo detecta as CLIs instaladas (Claude Code, Gemini/Antigravity, OpenCode), deixa tudo desmarcado para você escolher e só gera os arquivos das ferramentas marcadas. A opção **Outros** cadastra qualquer outra CLI, inclusive forks (informe o binário e a pasta de skills dela).

## Comandos

| Comando | O que faz |
|---|---|
| `trailspec init` | Configura Control Plane e Execution Plane sem sobrescrever arquivos existentes |
| `trailspec bootstrap` | Mapeia o código existente e preenche `constitution.md` e `architecture-map.md` |
| `trailspec migrate-plan` | Migra um planejamento legado em 3 etapas (veja abaixo) |
| `trailspec status` | Estágio de cada história, estado do índice e próximo passo (sem custo de LLM) |
| `trailspec refine <story>` | Aciona `scout` ou `surveyor` conforme os artefatos da história |
| `trailspec answer <story>` | Registra as respostas às perguntas bloqueantes |
| `trailspec checkpoint --story <s> --note "…"` | Registra na memória o resultado de uma conversa (nota na história e ADR proposto) para poder usar `/clear` sem perder nada |
| `trailspec adr list\|accept\|deprecate` | Ciclo de vida dos ADRs. Normalmente quem opera é a skill `navigator`, depois que você confirma na conversa |
| `trailspec validate <story>` | Valida o `handoff.yaml` e as regras de File-Affinity |
| `trailspec run <story>` | Executa o ciclo completo a partir do `handoff.yaml` |
| `trailspec memory index\|query` | Reindexa e consulta a memória |
| `trailspec doctor [--fix]` | Verifica a instalação (skills, instruções, hook, binários, índice) e corrige o que for possível |

Use `--verbose` para ver a saída bruta dos agentes; sem ela, o progresso aparece numa linha e o log completo vai para `.trailspec/logs/`.

## Ciclo de uma história

```
spec-negocio.md → spec-tecnica.md → handoff.yaml → (trailspec run) → result.yaml
     scout            surveyor                       trailblazer, warden,
                                                     sentinel, chronicler
```

`trailspec status` mostra em qual estágio cada história está.

## Migração de planejamento legado

`trailspec migrate-plan` trabalha em 3 etapas para gastar poucos tokens:

1. **Coleta determinística:** preserva todos os arquivos em `legacy/`, promove sem IA as fases já no padrão Spec e gera `.trailspec/migration-manifest.yaml` (só cabeçalhos e primeiras linhas).
2. **Contrato De/Para (IA):** o agente preenche apenas `.trailspec/migration-plan.yaml`.
3. **Materialização determinística:** o CLI valida o contrato e gera constitution, architecture-map, ADRs, histórias e `migration-report.md`; depois reindexa a memória.

Ao final o comando oferece arquivar os originais em `.trailspec/backup.zip` (`--rollback` restaura). Nada é apagado sem verificação do backup.

## Memória e Claude Code

Num Control Plane com Claude Code, o `init` registra um hook `UserPromptSubmit` (`trailspec hook user-prompt`) que injeta, antes de cada pergunta, o estado das histórias e os resultados mais relacionados da memória. Os trechos são tratados como dados, não como instruções. O contexto completo é enviado só na primeira mensagem, quando o estado das histórias muda ou a cada 12 mensagens; nas demais vão um lembrete curto e os trechos de memória ainda não mostrados (em testes, 64% menos texto injetado em 20 mensagens). Um segundo hook (`SessionStart`) reinicia isso após `/clear` ou compactação. O hook exige o comando `trailspec` no `PATH`.

## Estrutura

```
meu-produto-plan/                  meu-produto-code/
├── constitution.md                ├── AGENTS.md
├── architecture-map.md            ├── docs/arch-changelog.md
├── memory-bank/decisions/         ├── .trailspec/   (efêmero)
├── stories/NNN-slug/              └── skills das ferramentas escolhidas
└── skills das ferramentas escolhidas
```

## Desenvolvimento

```bash
npm install
npm run typecheck && npm run build && npm test
```

## Licença

[MIT](LICENSE)

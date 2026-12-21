# Blueprint Arquitetural: Trailspec (Planejamento vs. Execução Isolada)

## 1. Visão Geral e Filosofia
O **Trailspec** (`@eldorlabs-oss/trailspec`) é um protocolo aberto e CLI leve (*local-first*, agnóstico de editor/agente) que separa o **Control Plane** (repositório de planejamento, decisões arquiteturais e Memory Bank) do **Execution Plane** (repositório de código-fonte).

### Princípios Fundamentais
- **Open Knowledge Format:** Todo conhecimento é armazenado em Markdown + YAML Frontmatter versionado no Git, garantindo legibilidade humana, auditabilidade via `git diff` e zero *vendor lock-in*.
- **Context Isolation (Need-to-Know Basis):** O agente executor nunca lê o histórico completo de discussões; ele recebe apenas o recorte determinístico (`handoff.yaml`) da história atual.
- **File-Affinity Scheduling:** Tarefas que modificam os mesmos arquivos são agrupadas na mesma fase/subagente para evitar condições de corrida e conflitos de merge sem depender obrigatoriamente de múltiplos worktrees.
- **Circuit Breaker Determinístico:** Loops de validação e correção (testes, lint, quality gates) têm limite rígido de 3 tentativas gerenciadas pelo CLI antes de escalar para intervenção humana.

## 2. Estrutura de Diretórios

### Repositório de Planejamento (`*-plan` / Control Plane)
```text
meu-produto-plan/
├── constitution.md              # L0: Regras imutáveis do produto e stack
├── architecture-map.md          # L1: Mapa vivo do sistema (atualizado pós-entrega)
├── memory-bank/
│   └── decisions/               # ADRs numerados (001-auth.md, 002-db.md)
├── stories/
│   └── 001-nome-da-historia/
│       ├── spec-negocio.md      # Saída do Refinador Negocial
│       ├── spec-tecnica.md      # Saída do Refinador Técnico (com discovery sob demanda)
│       ├── handoff.yaml         # Contrato determinístico para o CLI executor
│       └── result.yaml          # Resumo estruturado devolvido após conclusão
└── .agent/skills/               # Skills universais (também compatível com .claude/skills/ e .opencode/skills/)

```

### Repositório de Código (`*-code` / Execution Plane)

```text
meu-produto-code/
├── AGENTS.md                    # L0: Invariantes técnicos, padrões e comandos de build/test
├── docs/
│   └── arch-changelog.md        # Registro vivo de entregas técnicas
├── .trailspec/                    # Pasta efêmera (no .gitignore) com current-task.yaml
└── .agent/skills/               # Skills de execução (trailblazer, warden, sentinel, chronicler)

```

## 3. Onboarding em Projetos Existentes (Brownfield & `trailspec bootstrap`)

Para repositórios já em andamento, o fluxo adiciona uma etapa inicial de calibração sem sobrescrever configurações locais:

1. **Init Não-Destrutivo:** `trailspec init --role execution-plane --plan-repo <path>` apenas anexa instruções aos arquivos `AGENTS.md`, `GEMINI.md`, `CLAUDE.md` e `.gitignore` já existentes e detecta a stack (arquivos de manifesto como `package.json`, `go.mod`, `Gemfile`, `pyproject.toml`) para sugerir comandos de teste e lint.
2. **Extração de Contexto (`trailspec bootstrap`):** Dispara um agente de *Discovery / Cartographer* em modo *read-only* no repositório de código para mapear estrutura de pastas, esquemas de banco, rotas e padrões predominantes, preenchendo a versão inicial do `constitution.md` e do `architecture-map.md` no repositório de planejamento.
3. **Curadoria Humana:** O desenvolvedor revisa e ajusta as regras implícitas de negócio/legado antes de iniciar a primeira história.

## 4. Contrato de Handoff (`handoff.yaml`)

```yaml
version: "1.0"
story_id: "001-nome-da-historia"
target_repo: "../meu-produto-code"
base_branch: "main"
feature_branch: "feat/001-nome-da-historia"

context_slice:
  summary: "Resumo objetivo do que deve ser construído e por quê."
  architectural_constraints:
    - "Seguir ADR-001: autenticação stateless via JWT"
    - "Não adicionar dependências externas sem aprovação"

phases:
  - id: "phase-1"
    name: "Camada de Domínio e Persistência"
    agent_role: "trailblazer"
    file_affinity_group: "domain-core"
    allowed_files:
      - "src/domain/user.ts"
      - "src/repositories/user-repo.ts"
    instructions: |
      Implementar a entidade User e o repositório conforme spec-tecnica.md.
    acceptance_commands:
      - "npm test -- src/domain/user.test.ts"

quality_gates:
  code_review: true
  secops_check_command: "npm run lint && npm run audit:ci"
  max_retries: 3

documentation:
  update_files:
    - "docs/arch-changelog.md"
  sync_back_to_plan: true

```

## 5. Ciclo de Vida do Comando `trailspec run <story-path>`

1. **Validação:** CLI verifica o schema do `handoff.yaml` e garante ausência de sobreposição de `allowed_files` entre fases paralelas.
2. **Preparação:** Abre `feature_branch` no `target_repo` e injeta o recorte da fase em `.trailspec/current-task.yaml`.
3. **Execução Isolada:** Dispara o adaptador CLI configurado (`gemini -p`, `claude -p` ou `opencode run`) por fase.
4. **Quality Gates & Circuit Breaker:** Roda `acceptance_commands` e `secops_check_command`. Em caso de falha, extrai apenas o erro relevante (compactação de log) e aciona o `sentinel` até o limite de `max_retries` (3).
5. **Code Review & Documentação:** Executa revisão final, atualiza `docs/arch-changelog.md`, limpa `.trailspec/`, grava `result.yaml` no repo de planejamento e atualiza `architecture-map.md`.

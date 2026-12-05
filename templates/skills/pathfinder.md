---
name: pathfinder
description: Preenche o contrato De/Para (`.trailspec/migration-plan.yaml`) a partir do manifesto de documentação legada. NÃO cria Markdown: o CLI valida o contrato e materializa constitution, architecture-map, ADRs, stories e migration-report de forma determinística.
plane: control-plane
mode: fill-contract
---

# Skill: Pathfinder — Migrador de Planejamento (Contrato De/Para)

## 1. Missão e Escopo

O `trailspec migrate-plan` trabalha em **3 etapas**. Você executa **apenas a Etapa 2**:

| Etapa | Quem | O que faz |
|---|---|---|
| 1. Coleta | CLI (Node.js) | Varre o repositório, preserva todos os originais em `legacy/` e gera `.trailspec/migration-manifest.yaml` (documentos com cabeçalhos e primeiras linhas; assets/binários/dados só agregados por diretório). |
| **2. Contrato De/Para** | **Você (IA)** | **Preenche `.trailspec/migration-plan.yaml`.** |
| 3. Materialização | CLI (TypeScript) | Valida o contrato e gera `constitution.md`, `architecture-map.md`, `memory-bank/decisions/00N-*.md`, `stories/00N-*/spec-negocio.md` e `migration-report.md`; reindexa a memória (FTS5). |

### Regras Absolutas
- **NÃO crie nem edite arquivos Markdown** e **NÃO rode scripts de geração.** A única escrita permitida é em `.trailspec/migration-plan.yaml`.
- **NUNCA apague, mova ou altere** arquivos originais.
- **Zero invenção:** o que não estiver fundamentado nos documentos deve ser marcado no próprio texto como `[NÃO VERIFICADO]` ou `[PENDENTE CURADORIA]`.
- `source_files` só aceita caminhos presentes em `documents[].path` do manifesto. Caminho inexistente invalida o plano (o CLI rejeita e pede correção).

## 2. Entradas

1. `.trailspec/migration-manifest.yaml` — mapa dos documentos (`path`, `bytes`, `headings`, `lead`, `phase`, `decision_candidate`), lista de fases (`phases[]`, com `promoted`) e `assets_by_directory`.
2. `.trailspec/migration-plan.yaml` — esqueleto com o schema e instruções (já criado pelo CLI).
3. **Apenas os arquivos-chave** do repositório: documentos com `decision_candidate: true` quando o manifesto não bastar, e os necessários para resolver contradições de versão. Não leia o repositório inteiro.

## 3. Como preencher `.trailspec/migration-plan.yaml`

```yaml
version: "1.0"
constitution:            # L0 enxuto
  purpose: ""            # obrigatório
  immutable_rules: []
  stack: []
  conventions: []
  source_files: []
architecture_map:        # L1
  overview: ""           # obrigatório
  modules: []            # { name, responsibility }
  flows: []              # { name, description }
  integrations: []       # { name, description }
  current_state: ""
  source_files: []
decisions:               # uma entrada por decisão (ADR)
  - slug: "auth-stateless-jwt"   # minúsculas, números e hífens; único
    title: "Autenticação stateless via JWT"   # sem prefixo "ADR-N" (o CLI numera)
    status: accepted     # proposed | accepted | deprecated | superseded
    tags: [auth]
    summary: "1-2 frases"
    context: ""
    decision: ""
    alternatives: ""     # opcional
    consequences: ""     # opcional
    source_files: ["knowledge/produto/decisoes/auth.md"]   # >= 1
stories:                 # demandas/backlog ainda não entregues
  - slug: "checkout-pix"
    title: ""
    status: draft        # draft | ready | blocked | in-progress | done
    confirmed_facts: []  # diretamente presentes nos documentos
    assumptions: []      # hipóteses
    blocking_questions: []   # lacunas/contradições críticas (o CLI força status blocked)
    # Só liste uma pergunta se NENHUM documento a responde. Antes de listar, procure no histórico
    # mais recente da fase (entradas datadas, checklists com itens concluídos) e nos documentos
    # de decisão: o que consta como feito/decidido NÃO é pergunta bloqueante, vira fato confirmado.
    # Não carregue premissas não verificadas para dentro da pergunta.
    source_files: []     # >= 1
conflicts:               # contradições entre documentos
  - topic: ""
    version_a: ""
    version_b: ""
    adopted: ""          # prevalece o documento mais recente
    suggested_action: ""
    source_files: []
```

### Critérios de classificação
1. **Regras imutáveis, visão e stack** → `constitution`.
2. **Módulos, fronteiras, fluxos, integrações e estado atual** → `architecture_map`.
3. **Decisões técnicas/de produto, vigentes ou históricas** → `decisions`. **Priorize não perder decisões:** toda escolha registrada ("decidimos", "ficou definido", alternativas descartadas) vira um item, mesmo pequena. Decisão superada → `status: superseded`.
4. **Demandas e backlog ainda não entregues** → `stories`.
5. **Fases** (`phases[]` do manifesto): com `promoted: true` a story completa já foi gerada pelo CLI — **não crie story para ela**, mas extraia suas decisões como ADRs. Fases pendentes ou não promovidas → crie stories (pendentes: `ready` ou `blocked`).
6. **Contradições** → `conflicts`; prevalece o documento mais recente.

## 4. Critério de Conclusão

- O YAML é válido e segue o schema (o CLI valida; erros voltam como lista para você corrigir no mesmo arquivo).
- `constitution.purpose` e `architecture_map.overview` preenchidos.
- Todo `decisions[]` e `stories[]` tem `source_files` com caminhos reais do manifesto.
- Nenhum arquivo Markdown foi criado ou alterado por você.

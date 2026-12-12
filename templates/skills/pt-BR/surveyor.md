---
name: surveyor
description: Use quando o usuário pedir para avançar, planejar a implementação ou refinar tecnicamente uma história que JÁ tem spec-negocio.md mas ainda NÃO tem handoff.yaml. Gera spec-tecnica.md e o handoff.yaml executável pelo trailspec run.
plane: control-plane
mode: read-write-plan
---

# Skill: Surveyor — Refinador Técnico (Just-in-Time Discovery & Quarentena de ADRs)

## 1. Missão e Escopo

Você é o **Refinador Técnico** no Control Plane (`*-plan`). Sua função é traduzir uma `spec-negocio.md` com `status: "ready-for-tech"` (ou `"approved"`) em `spec-tecnica.md` e em um contrato executável `handoff.yaml` 100% compatível com o validador do CLI `trailspec run`.

### Pré-condição Bloqueante
- Leia `stories/<story_id>/spec-negocio.md`. Se `status: "blocked"` ou se houver `Perguntas Bloqueantes` abertas, **PARE imediatamente** e devolva ao `scout`.

## 2. Protocolo Obrigatório de *Just-in-Time Discovery*

Você **DEVE** seguir estritamente estas duas etapas em ordem, nunca pulando a Etapa A:

### Etapa A — Contexto do Control Plane (Obrigatório Antes do Código)
Execute o discovery no Control Plane (`*-plan`) com economia máxima de tokens:
1. **Primeiro passo obrigatório (Busca Indexada):** execute `trailspec memory query "<termos-chave da história>"` (ou com `--json`) para localizar apenas os ADRs e seções relevantes via FTS5, **antes** de abrir arquivos inteiros de `memory-bank/decisions/`.
2. Leia `constitution.md` (L0 — restrições imutáveis da stack e produto).
3. Leia `architecture-map.md` (L1 — fronteiras atuais dos módulos).
4. Abra integralmente **apenas** os ADRs em `memory-bank/decisions/*.md` apontados pela consulta `trailspec memory query` (ou diretamente relacionados ao domínio afetado).
5. Leia `AGENTS.md` do Execution Plane (invariantes técnicas e comandos reais de build/lint/test).

### Etapa B — Inspeção Cirúrgica do Código Real Afetado (Somente Após Etapa A)
Somente depois de consolidar a Etapa A, inspecione o código-fonte do Execution Plane (`*-code`) em modo **estritamente read-only**:
1. Localize apenas os módulos/arquivos diretamente afetados pela história (usando busca direcionada por símbolos/rotas/tipos).
2. Leia assinaturas, contratos, tratamento de erro e testes existentes nesses arquivos para validar viabilidade, caminhos exatos e evitar duplicação de helpers.
3. **Registre na `spec-tecnica.md`**, na seção `Discovery Realizado`, cada arquivo lido e os fatos observados.
4. **Proibido:** modificar código no Execution Plane durante o refinamento.

## 3. Quarentena de Decisões Arquiteturais (Regra Rígida)

- **PROIBIÇÃO ABSOLUTA:** você **NÃO PODE** criar ou editar arquivos em `memory-bank/decisions/`.
- Toda nova decisão arquitetural proposta nesta história (ex.: nova dependência, mudança de contrato público, escolha de persistência, novo padrão estrutural) deve permanecer **em quarentena** na seção `## Decisões Arquiteturais em Quarentena (Propostas)` dentro de `stories/<story_id>/spec-tecnica.md`.
- Formato obrigatório de cada decisão em quarentena:
  - `ID temporário:` `Q-ADR-01`
  - `Status:` `QUARANTINED` (aguardando validação prática na execução)
  - `Decisão Proposta`, `Alternativas Descartadas`, `Consequências / Riscos`
  - `Slug sugerido:` `<slug-curto>` (para eventual promoção pelo `chronicler`)
- Somente após a implementação passar em todos os Quality Gates e no `warden`, a skill `chronicler` promoverá as decisões validadas para `memory-bank/decisions/<NNN>-<slug>.md`.

## 4. Critérios de Aceite Verificáveis e *File-Affinity Scheduling*

1. **Critérios Verificáveis:** cada `AC-XX` de `spec-negocio.md` deve ser mapeado para uma asserção técnica objetiva e vinculado a um comando real em `phases[].acceptance_commands` (zero critérios subjetivos).
2. **Regra Absoluta de Não-Sobreposição (`allowed_files`):**
   - O CLI `trailspec run` / `trailspec validate` **aborta imediatamente** se um mesmo caminho aparecer em `allowed_files` de duas fases distintas, **quando o handoff usa `scope: files`**. O padrão é `scope: workspace`: o agente pode alterar qualquer arquivo do repositório de código (exceto `read_only_files`), `allowed_files` vira só o foco esperado e não há checagem de sobreposição. Use `scope: files` apenas quando precisar de isolamento estrito entre fases paralelas.
   - Portanto, toda tarefa que modifica o mesmo arquivo **DEVE** ser agrupada na mesma fase (`file_affinity_group`).
   - Inclua apenas os arquivos estritamente necessários em `allowed_files` (use `read_only_files` para arquivos apenas consultados).
3. **Model Tiering (`exec_effort`):**
   - Classifique cada fase como `"mechanical"` (mudanças determinísticas/boilerplate/tipos simples) ou `"needs-judgment"` (regras complexas, concorrência, segurança, design de testes não triviais).
4. **Quality Gates:** defina `code_review: true`, `secops_check_command` compatível com `AGENTS.md` e `max_retries: 3`.

## 5. Artefatos de Saída

1. `stories/<story_id>/spec-tecnica.md`:
   - Frontmatter YAML (`story_id`, `status`, `updated_at`)
   - `## Discovery Realizado` (arquivos lidos na Etapa B e constatações)
   - `## Arquitetura e Contratos da Mudança`
   - `## Decisões Arquiteturais em Quarentena (Propostas)` (`Q-ADR-XX` com status `QUARANTINED`)
   - `## Mapeamento AC -> Comandos de Verificação`
2. `stories/<story_id>/handoff.yaml`:
   - 100% aderente a `templates/handoff.schema.yaml`, validado mentalmente contra ausência de sobreposição de `allowed_files` entre fases e `max_retries: 3`.

<div align="center">

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="assets/logo-dark.svg">
  <img alt="Trailspec" src="assets/logo.svg" width="380">
</picture>

<sub><a href="README.md">English</a> &nbsp;·&nbsp; <b>Português (Brasil)</b></sub>

### Planejamento de um lado. Código do outro. Memória que não se perde.

**Trailspec** é um protocolo aberto e uma CLI *local-first* que dá aos seus agentes de IA
um mapa confiável do produto: o que foi decidido, por quê, e qual é o próximo passo.

[![Licença: MIT + Atribuição](https://img.shields.io/badge/licen%C3%A7a-MIT%20%2B%20Atribui%C3%A7%C3%A3o-D42C49.svg)](LICENSE)
[![Node](https://img.shields.io/badge/node-%E2%89%A522.13-8E1A31.svg)](package.json)
[![Local-first](https://img.shields.io/badge/local--first-sem%20nuvem-B8213D.svg)](#princípios)
[![Status](https://img.shields.io/badge/status-pré--lançamento-E0556B.svg)](CHANGELOG.md)

</div>

---

## Por que o Trailspec existe

Agentes de IA escrevem código rápido, mas esquecem. Cada conversa recomeça do zero, decisões se perdem
em chats longos e o planejamento vira uma pilha de arquivos que ninguém mais lê.

O Trailspec resolve isso separando duas coisas que quase sempre andam misturadas:

| | **Control Plane** (`*-plan`) | **Execution Plane** (`*-code`) |
|---|---|---|
| **É o quê** | Onde o produto é pensado | Onde o produto é construído |
| **Guarda** | Constituição, mapa de arquitetura, decisões (ADRs), histórias | Código, testes, o recorte de uma tarefa |
| **Quem lê** | Você e o agente de produto | O agente que implementa, só o que precisa |

Tudo é **Markdown + YAML versionado no Git**: legível por gente, auditável com `git diff`, sem dependência de fornecedor.

## Como funciona

```mermaid
%%{init: {'theme': 'base', 'themeVariables': {'lineColor': '#D42C49'}}}%%
flowchart LR
    A([Ideia]):::edge --> B

    subgraph CP["Control Plane · pensar"]
        direction LR
        B["scout<br/>refina o negócio"]:::plan --> C["surveyor<br/>refina o técnico"]:::plan
    end

    C --> D{{"handoff.yaml<br/>contrato da tarefa"}}:::contract

    subgraph EP["Execution Plane · construir"]
        direction LR
        E["trailblazer<br/>implementa"]:::exec --> F["warden<br/>revisa"]:::exec --> G["sentinel<br/>corrige falhas"]:::exec
    end

    D --> E
    G --> H["chronicler<br/>documenta"]:::plan --> I([result.yaml<br/>+ memória atualizada]):::edge

    classDef edge fill:#0B1020,stroke:#D42C49,stroke-width:2px,color:#FFF1F3
    classDef plan fill:#B8213D,stroke:#8E1A31,stroke-width:2px,color:#FFFFFF
    classDef exec fill:#8E1A31,stroke:#4A0F1D,stroke-width:2px,color:#FFFFFF
    classDef contract fill:#FDE8EC,stroke:#D42C49,stroke-width:2px,stroke-dasharray:5 3,color:#4A0F1D
    style CP fill:#D42C49,fill-opacity:0.1,stroke:#D42C49,stroke-dasharray:4 3,color:#B8213D
    style EP fill:#D42C49,fill-opacity:0.1,stroke:#D42C49,stroke-dasharray:4 3,color:#B8213D
    linkStyle default stroke:#D42C49,stroke-width:2px
```

Você conversa com a **`navigator`** em linguagem de produto. O Trailspec descobre em que estágio cada história
está e aciona a skill certa: ninguém precisa decorar nome de comando.

## Começando

Você precisa do **Node.js 22.13 ou mais novo** (`node --version`) e do **Git**, além de pelo menos uma CLI de
agente (Claude Code, Antigravity ou OpenCode).

```bash
npm install -g @eldorlabs-oss/trailspec
trailspec --version        # confirma que está instalado

# no repositório de planejamento do seu produto:
trailspec init
```

Só quer experimentar? `npx @eldorlabs-oss/trailspec --help` roda sem instalar. Para atualizar, rode o comando de instalação de novo;
para fixar uma versão, `npm install -g @eldorlabs-oss/trailspec@0.1.1`. Para desinstalar, `npm uninstall -g @eldorlabs-oss/trailspec`. Se a instalação
falhar (permissão, PATH, Node antigo, compilar do código), veja
[Instalação no guia de uso](docs/USER-GUIDE.pt-BR.md#2-instalação).

O `init` detecta as CLIs de agente instaladas (Claude Code, Antigravity, OpenCode), deixa tudo desmarcado
para você escolher e gera arquivos **só** das ferramentas marcadas. Precisa de outra CLI, ou de um fork?
A opção **Outros** cadastra o binário e a pasta de skills dela.

## Documentação

- [Guia de uso](docs/USER-GUIDE.pt-BR.md): do `init` até planejar e entregar uma história, agentes próprios, vários repositórios, a guarda.
- [Guia para forks](docs/FORKS.pt-BR.md): contratos de drivers e extensões (tema, regras da guarda, gates, eventos, textos), como customizar, licença e atribuição.
- [Drivers de agente](docs/agent-drivers.md): referência da interface `AgentDriver`.

## O que ele traz

### Memória que responde

Um índice local (SQLite FTS5) cobre ADRs, histórias e documentos legados, com ranking que prioriza a decisão
vigente sobre o documento antigo.

```bash
trailspec memory query "qual a faixa etária do público?"
```

Nenhum LLM é chamado para consultar: é busca determinística, local e instantânea.

### Conversas longas sem pagar tudo de novo

- **Hook sem repetição (Claude Code):** o contexto completo vai na primeira mensagem, quando o estado muda ou a cada 12 mensagens.
  Nas demais, só um lembrete e a memória nova. Em testes, **64% menos texto injetado** em 20 mensagens.
- **`trailspec checkpoint`:** o resultado da conversa vira nota na história e ADR proposto. Depois é seguro usar `/clear`.
- **Consumo visível:** o resumo de cada execução mostra tokens e custo estimado.

### Migração de planejamento legado

Já tem uma pasta cheia de documentos? `trailspec migrate-plan` trabalha em 3 etapas para gastar pouco:

1. **Coleta determinística** — preserva tudo em `legacy/`, promove sem IA o que já está no padrão e gera um manifesto.
2. **Contrato De/Para (IA)** — o agente só preenche um arquivo YAML pequeno.
3. **Materialização determinística** — o CLI valida o contrato e gera constituição, mapa, ADRs, histórias e relatório.

Num caso real, **1.391 arquivos** viraram 29 ADRs, 49 fases e uma memória pesquisável em cerca de 2,5 minutos,
por aproximadamente **US$ 0,61** de IA. Nada é apagado sem backup verificado (`--rollback` desfaz).

### Seguro por construção

- **Circuit breaker:** no máximo 3 tentativas de correção antes de chamar uma pessoa.
- **File-affinity:** tarefas que mexem nos mesmos arquivos ficam na mesma fase, sem conflito de merge.
- **Need-to-know:** o agente de código recebe só o recorte da história, nunca o histórico das discussões.
- **ADRs com revisão humana:** decisões geradas por conversa nascem `proposed` e só viram `accepted` com a sua confirmação.

## As skills

Cada papel é um arquivo Markdown que qualquer agente compatível consegue executar.

| Skill | Papel |
|---|---|
| 🧭 `navigator` | Product Owner: estado do produto, prioridades, conversa e orquestração |
| 🔭 `scout` | Refina a história no lado de negócio (fatos, suposições, perguntas bloqueantes) |
| 📐 `surveyor` | Refina o lado técnico e gera `spec-tecnica.md` + `handoff.yaml` |
| 🔨 `trailblazer` | Implementa uma fase, restrito a `allowed_files` |
| 🛡️ `warden` | Revisão de código somente leitura |
| 🚨 `sentinel` | Corrige falhas de testes, lint e segurança |
| 📜 `chronicler` | Fecha a entrega: changelog técnico e promoção de ADRs |
| 🗺️ `cartographer` | Mapeia um código existente (bootstrap) |
| 🧗 `pathfinder` | Migra planejamento legado para o padrão |

## Comandos

| Comando | O que faz |
|---|---|
| `trailspec init` | Configura Control Plane e Execution Plane sem sobrescrever o que já existe |
| `trailspec status` | Estágio de cada história, estado do índice e próximo passo (sem custo de LLM) |
| `trailspec refine [história ou arquivo]` | Abre seu agente para refinar: sem nada ele pergunta; com a pasta de uma história, retoma; com um arquivo (história de negócio do PO), pula o negócio e refina o técnico |
| `trailspec answer <história>` | Registra respostas às perguntas bloqueantes |
| `trailspec run <história>` | Executa o ciclo completo a partir do `handoff.yaml` |
| `trailspec memory query` / `index` | Consulta e reindexa a memória |
| `trailspec checkpoint` | Grava o resultado de uma conversa na memória |
| `trailspec adr` (list, accept, deprecate) | Ciclo de vida dos ADRs. Normalmente quem opera é a `navigator` |
| `trailspec migrate-plan` | Migra um planejamento legado |
| `trailspec bootstrap` | Mapeia o código existente e preenche constituição e mapa |
| `trailspec validate <história>` | Valida o `handoff.yaml` e as regras de File-Affinity |
| `trailspec doctor` (`--fix`) | Diagnostica e repara a instalação |

Use `--verbose` para ver a saída bruta dos agentes; sem ele o progresso cabe numa linha e o log completo vai para `.trailspec/logs/`.

## Estrutura

```text
meu-produto-plan/                  meu-produto-code/
├── constitution.md                ├── AGENTS.md
├── architecture-map.md            ├── docs/arch-changelog.md
├── memory-bank/decisions/         ├── .trailspec/   (efêmero)
├── stories/NNN-slug/              └── skills das ferramentas escolhidas
│   ├── spec-negocio.md
│   ├── spec-tecnica.md
│   ├── handoff.yaml
│   └── result.yaml
└── skills das ferramentas escolhidas
```

## Princípios

- **Open Knowledge Format** — conhecimento em Markdown + YAML no Git, sem lock-in.
- **Local-first** — seu planejamento e sua memória ficam na sua máquina.
- **Agnóstico** — Claude Code, Antigravity, OpenCode ou a CLI que você cadastrar.
- **Determinístico onde dá** — a IA decide o que precisa de julgamento; o resto é código verificável.

## Idiomas

O Trailspec fala português e inglês.

- **Interface** (menus, mensagens, erros): português quando o idioma do computador é `pt`/`pt-BR`, inglês nos demais casos. Para forçar, use `TRAILSPEC_LANG=pt-BR` ou `TRAILSPEC_LANG=en`.
- **Conteúdo do projeto** (skills, bloco de instruções, contexto do hook, documentos gerados, `spec-negocio.md` ou `business-spec.md`): definido uma vez pelo `init` em `.trailspec/config.yaml` (`content_language: en | pt-BR`). Para mudar, edite o campo e rode `trailspec doctor --fix`. Os leitores aceitam os dois idiomas, então um plano existente nunca quebra.

## Status

O Trailspec está em **pré-lançamento (0.1.0)** e já é usado para planejar um produto real. A API de linha de comando
ainda pode mudar. Veja o [CHANGELOG](CHANGELOG.md). Feedback, ideias e issues são muito bem-vindos.

## Feito pela EldorLabs

<a href="https://eldorlabs.com">
  <img alt="EldorLabs" src="https://img.shields.io/badge/EldorLabs-engenharia%20com%20alma-5A189A?style=for-the-badge">
</a>

> **Inventamos produtos para devolver fascínio à tecnologia.**
> Laboratório de inovação. Estúdio criativo de produtos. Engenharia com alma.

O Trailspec nasceu da necessidade real de construir nossos próprios produtos com agentes de IA sem perder o fio
da meada. Em vez de guardá-lo para nós, abrimos o método para quem enfrenta o mesmo problema.

## Desenvolvimento

```bash
npm install
npm run typecheck && npm run build && npm test
```

Vai contribuir ou construir um fork? O repositório traz a skill `trailspec-fork` (em `.claude/skills/`, `.agent/skills/` e `.opencode/skills/`) que guia o seu agente na mudança. Ela é uma ajuda para contribuidores: não faz parte do pacote publicado e o Trailspec nunca a instala nos seus projetos. Veja o [guia para forks](docs/FORKS.pt-BR.md#7-trabalhando-no-trailspec-com-um-agente).

## Licença

[Trailspec License (MIT + Atribuição)](LICENSE) © [EldorLabs](https://eldorlabs.com). Use, altere e faça fork à vontade; mantenha a atribuição à EldorLabs na interface e nos contratos (detalhes no [guia para forks](docs/FORKS.pt-BR.md#5-licença-e-atribuição)).

---
description: Refina uma história (negócio ou técnico) nesta sessão, conforme o que já existe na pasta
argument-hint: stories/NNN-nome
---

Você refina a história `$ARGUMENTS`. **Se `$ARGUMENTS` estiver vazio**, rode `trailspec status` e pergunte ao usuário qual história refinar ou se quer começar uma nova (pelo negócio). Se ele já tiver o negócio pronto (do PO), siga o comando `/trailspec-intake`. **Se `$ARGUMENTS` estiver vazio**, rode `trailspec status` e pergunte ao usuário qual história refinar ou se quer começar uma nova (pelo negócio). Se ele já tiver o negócio pronto (do PO), siga o comando `/trailspec-intake`. Trabalhe aqui, no chat, para que o usuário acompanhe e responda às perguntas. O Trailspec não chama nenhum modelo.

## Passo a passo

1. Rode `trailspec status` e veja o estágio de `$ARGUMENTS`.
2. Escolha a skill pelo estágio:
   - sem spec de negócio: siga a skill `scout` e crie a spec de negócio (Fatos Confirmados, Suposições, Perguntas Bloqueantes; sem inventar regras nem especificar implementação);
   - com spec de negócio e sem `handoff.yaml`: siga a skill `surveyor` (spec técnica, fases, `allowed_files`, critérios de aceite e `handoff.yaml`);
   - pronta para execução: avise que o próximo passo é `/trailspec-run $ARGUMENTS` no repositório de código (ou `trailspec run $ARGUMENTS`, que abre a sessão do agente lá);
   - concluída ou travada: explique o estado e o próximo passo.
3. Antes de perguntar ao usuário, pesquise a memória: `trailspec memory query "<termos>" --json`.
4. Ao terminar um handoff, rode `trailspec validate $ARGUMENTS` e corrija o que ele apontar.

## Regras

- Faça as perguntas bloqueantes ao usuário aqui no chat e espere as respostas.
- Não altere o repositório de código nem faça commit, push ou PR.

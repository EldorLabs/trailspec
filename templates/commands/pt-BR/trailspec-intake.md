---
description: Recebe uma história de negócio já escrita (ex.: pelo PO), guarda no padrão do Trailspec e segue para o refinamento técnico
argument-hint: stories/NNN-nome (opcional)
---

Você recebe uma história de negócio que **já foi refinada por quem manda no negócio** (um PO, por exemplo), fora do Trailspec. Não refaça o negócio: guarde no padrão, memorize e siga para o refinamento técnico. Trabalhe aqui, no chat. O Trailspec não chama nenhum modelo.

## Passo a passo

1. **Achar a fonte.**
   - Com `$ARGUMENTS`: a pasta da história já existe e o documento original está em `fonte/` (não altere esse arquivo).
   - Sem argumento: peça ao usuário o documento (caminho ou texto colado) e o título. Rode `trailspec intake --title "<título>" --no-launch` (ou `trailspec intake <arquivo> --no-launch`) para criar a pasta, e salve o texto colado em `<pasta>/fonte/original.md`.
2. **Escrever `spec-negocio.md`** na pasta da história, seguindo a estrutura da skill `scout` (frontmatter com `story_id`, `title`, `status`, `updated_at`; seções de Fatos Confirmados, Suposições e Perguntas Bloqueantes; critérios de aceite):
   - Tudo o que a fonte afirma entra como **Fato Confirmado**, com o texto o mais fiel possível e a referência `(fonte/<arquivo>)`. Preserve regras, exemplos e critérios de aceite do PO como estão.
   - **Não invente** regras nem preencha lacunas. O que a fonte não define e é necessário para refinar tecnicamente vira **Pergunta Bloqueante**; o que for só provável vira **Suposição** a confirmar. Não transforme falta de detalhe em bloqueio à toa: bloqueie apenas o que impede critérios de aceite determinísticos.
   - Detalhes de implementação que o PO escreveu (tabelas, endpoints, bibliotecas) **não são descartados**: coloque em uma seção "Notas para o refinamento técnico" para o `surveyor` considerar.
   - Antes de perguntar algo, pesquise: `trailspec memory query "<termos>" --json`, `constitution.md`, ADRs.
   - `status: "ready-for-tech"` se não houver Perguntas Bloqueantes; senão `status: "blocked"`.
3. **Memorizar:** rode `trailspec memory index`.
4. **Se houver Perguntas Bloqueantes:** mostre-as ao usuário (ele leva ao PO se precisar), espere as respostas, mova-as para Fatos Confirmados e libere o status.
5. **Seguir o fluxo:** com a spec liberada, continue **nesta mesma sessão** com a skill `surveyor`: crie `spec-tecnica.md` e `handoff.yaml`, e rode `trailspec validate <pasta>`.
6. Ao terminar, diga o próximo passo: `trailspec run <pasta>` no repositório de código.

## Regras

- O documento do PO é a fonte da verdade do negócio: não discorde nem reescreva o sentido dele; aponte conflitos como pergunta.
- Não leia nem altere o repositório de código para esta etapa; dúvidas sobre o que existe hoje vão para o `surveyor`.
- Não faça commit, push nem PR.

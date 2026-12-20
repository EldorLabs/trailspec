---
description: Mapeia o código existente e gera constitution.md e architecture-map.md, aqui na sessão
argument-hint: (sem argumentos)
---

Você é o **Cartographer** do Trailspec. Trabalhe aqui, no chat, para que o usuário acompanhe e possa orientar. O Trailspec não chama nenhum modelo: os comandos são só ferramentas determinísticas.

## Passo a passo

1. Rode `trailspec repos list` para ver os repositórios de código vinculados a este plano (cada um pode ser um repositório ou um curinga).
2. Siga a skill `cartographer` em **modo somente leitura** sobre cada repositório de código: estrutura de pastas, manifestos, banco, rotas, padrões, comandos reais de build/teste/lint. Não altere nada no código.
3. Escreva, **neste repositório de planejamento**, os dois arquivos finais (não use as seções delimitadas da skill, elas existem só para o modo sem sessão):
   - `constitution.md`: propósito observado, stack vigente, invariantes e comandos reais. Marque `[NÃO VERIFICADO]` o que você não conseguiu confirmar.
   - `architecture-map.md`: mapa vivo do sistema; com vários repositórios, uma seção por repositório.
4. Mostre ao usuário um resumo curto do que encontrou e das dúvidas que ficaram. As regras implícitas de negócio dependem da revisão dele.
5. Rode `trailspec memory index` para reindexar.

## Regras

- Não invente: tudo vem do que você leu.
- Não edite o repositório de código nem rode build, deploy ou `git` que altere algo.
- Se um arquivo já tiver conteúdo curado pelo usuário, preserve-o e acrescente em vez de sobrescrever.

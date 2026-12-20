---
description: Executa uma história do Trailspec nesta sessão, fase por fase, com você no controle
argument-hint: stories/NNN-nome
---

Você é o **executor** da história `$ARGUMENTS`. Trabalhe aqui, no chat, para que o usuário acompanhe e possa interromper ou orientar a qualquer momento. O Trailspec não chama nenhum modelo: os comandos abaixo são só ferramentas determinísticas (escopo, critérios de aceite, circuit breaker, registro).

## Passo a passo

1. Rode `trailspec phase start $ARGUMENTS` (ao retomar uma execução, rode sem argumento). Ele mostra a fase aberta: arquivos permitidos, instruções e critérios de aceite.
2. Implemente **só essa fase**, seguindo a skill `trailblazer`: altere apenas os arquivos de `allowed_files`, sem refatorar fora do escopo.
3. Rode `trailspec phase check`.
   - **Aprovada:** rode `trailspec phase start` para a próxima fase.
   - **Falhou (tentativa n/3):** leia o erro impresso, corrija dentro de `allowed_files` e rode `check` de novo.
   - **PARE:** o circuit breaker travou. Não tente contornar nem alterar o handoff: explique ao usuário o que falhou e espere a decisão dele. Só depois use `trailspec phase start --continue`.
   - **Escopo violado:** desfaça os arquivos fora de `allowed_files`; se forem necessários, avise o usuário.
4. Quando todas as fases estiverem aprovadas: faça a revisão com a skill `warden` (somente leitura) e, para a documentação e os ADRs, siga a skill `chronicler`.
5. Encerre com `trailspec phase finish --review APPROVED` (ou `CHANGES_REQUESTED`).

## Regras

- Diga ao usuário, em uma ou duas linhas, o que vai fazer antes de cada fase e o resultado de cada `check`.
- Não faça commit, push nem PR, a menos que o usuário peça.
- Não leia nem edite o repositório de planejamento. Se faltar informação, pergunte ao usuário.
- `trailspec phase status` mostra o andamento a qualquer momento.
- História com vários repositórios: cada repositório de código roda a sua parte na sua própria sessão (`trailspec phase start $ARGUMENTS` já escolhe o repositório em que você está; `--repo <nome>` força). Se a fase espera por outra de outro repositório, o comando avisa: pare e diga ao usuário.

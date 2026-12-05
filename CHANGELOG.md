# Changelog

Formato baseado em [Keep a Changelog](https://keepachangelog.com/pt-BR/1.1.0/). Versionamento semântico.

## [Não lançado]

### Adicionado
- `trailspec adr list|accept|deprecate`: ciclo de vida dos ADRs. A skill `navigator` apresenta os propostos e só aceita depois da confirmação do usuário; o hook avisa quantos aguardam revisão.
- `trailspec checkpoint`: grava o resultado de uma conversa na memória (nota na história e ADR `proposed`) para limpar o chat sem perder nada; a skill `navigator` o usa.
- Hook `SessionStart` (`trailspec hook session-start`) reinicia o controle por sessão após `/clear`, compactação ou retomada.
- `trailspec status`: estágio de cada história, estado do índice FTS5 e próximo passo, sem LLM.
- `trailspec refine`: aciona `scout` ou `surveyor` conforme os artefatos da história.
- `trailspec answer`: registra respostas às perguntas bloqueantes e desbloqueia a história.
- Hook `UserPromptSubmit` do Claude Code (`trailspec hook user-prompt`) com estado das histórias e memória relacionada.
- Skill `navigator` (PO/orquestrador) e roteamento automático por estado nos arquivos de instrução.
- Opção **Outros** no `init` para CLIs personalizadas e forks, com `custom:<id>` como adaptador.
- Detecção de runtimes instalados no `init` (inclui `agy` para o Antigravity); ferramentas começam desmarcadas e só os arquivos das escolhidas são gerados.
- Consumo de tokens e custo no resumo das execuções com Claude.
- `migrate-plan` em 3 etapas: manifesto determinístico, contrato De/Para pela IA e materialização determinística, com higienização opcional dos originais (`.trailspec/backup.zip`, `--rollback`).

- `trailspec doctor [--fix]`: diagnóstico e correção não destrutiva da instalação.
- Busca da memória ignora palavras vazias (PT/EN), o que melhora o ranking de perguntas em linguagem natural.

- Licença MIT (`LICENSE`).

### Alterado
- O hook `UserPromptSubmit` não repete mais o contexto completo a cada mensagem: envia o bloco completo na primeira mensagem, quando o estado muda ou a cada 12 mensagens, e depois só um lembrete e a memória nova (cerca de 64% menos texto em 20 mensagens).
- Skills renomeadas com tema de expedição: `navigator`, `cartographer`, `scout`, `surveyor`, `trailblazer`, `warden`, `sentinel`, `chronicler` e `pathfinder`.
- No Claude Code, as skills são instaladas no formato `<nome>/SKILL.md`, o único que ele descobre.
- Seletores do `init` reimplementados (sem redesenho duplicado) e progresso estável com cronômetro por etapa.
- Modelos resolvidos apenas por `.trailspec/config.yaml` ou `--model`; nenhum nome de modelo fixo no código.

### Corrigido
- Aviso `ExperimentalWarning: SQLite` não é mais exibido.
- Histórias entregues sem `result.yaml` e pastas só com `legacy/` não aparecem mais como trabalho pendente.

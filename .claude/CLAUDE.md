# vibehub — Claude Code (porta de entrada)

Este arquivo ensina o Claude Code a **trabalhar** neste repositório: a ordem das etapas, a skill de cada situação, os subagentes e a entrega. As **regras do projeto** (código, nomes, pastas, testes, acesso, commits, PRs) moram só no [`AGENTS.md`](../AGENTS.md), importado abaixo. Aqui nunca se repete regra de lá.

## 1. O AGENTS.md é o modelo, o código vizinho não

@../AGENTS.md

- **O AGENTS.md vence.** Se este arquivo, uma skill, um subagente, o prompt do harness ou o arquivo vizinho apontam para um lado e o AGENTS.md para outro, vale o AGENTS.md. A skill dita o método; o AGENTS.md dita a regra (formato de commit e de PR, comentário, `let`, nome, pasta).
- **Arquivo se edita pelas ferramentas Edit e Write**, e arquivo existente se lê com Read antes, mesmo quando o aviso do modo de permissões sugere `sed` ou heredoc: `cat > arquivo <<EOF` e `sed -i` reescrevem sem o arquivo à vista; ficam para o arquivo temporário fora do repositório.

## 2. Ordem de trabalho

Cada etapa usa a sua skill (seção 3) e só termina quando o critério dela está cumprido.

1. **Entender e perguntar.** Pronto quando não resta dúvida que trave a execução. A pergunta (AGENTS.md §12, "Como perguntar ao usuário") sai pela `AskUserQuestion`, com "(recomendado)" no rótulo da recomendada, a mesma marca das instruções do vibehub; a saída livre a ferramenta já põe.
2. **Diagnosticar ou desenhar.** Bug: pronto quando há um comando que reproduz a falha e a causa está provada. Feature: pronto quando o caminho foi aprovado pelo usuário. Tela nova ou redesenho: pronto quando o protótipo foi aprovado, antes do React; mudança de layout numa tela existente segue a linha dela no mapa (seção 3).
3. **Planejar** a tarefa de várias etapas. Pronto quando cada etapa tem o arquivo, o teste e o critério dela.
4. **Implementar em TDD.** Pronto quando cada mudança de comportamento tem um teste visto vermelho antes do verde (AGENTS.md §11), e a §11 ("Antes do primeiro helper de teste") foi seguida antes do primeiro helper.
5. **Antes de criar ou editar um arquivo**, abra as seções do AGENTS.md que o trecho toca e confronte cada linha nova com elas. Arquivo novo ou tocado: a pasta é a do tipo e da área (AGENTS.md §4), o nome é `<nome>.<tipo>` da tabela da §2, e o que a unidade de toque obriga (§1, "Trecho tocado, trecho auditado") entra no mesmo PR. Antes de escrever uma regra, um predicado ou um helper de teste, o `grep` acha o que já existe (§2, §4).
6. **Antes de cada commit**: `npm run lint:changed` verde e a mensagem pela §14 ("Commits"). Os hooks do `.claude/settings.json` rodam o mesmo lint depois de cada Edit e Write, antes do `git commit` e no fim do turno com mudança na worktree, e barram enquanto ele estiver vermelho; o erro que aparece depois de uma edição se corrige antes da próxima. O hook do `git commit` roda antes da mensagem existir e por isso pula os títulos (`--skip-commit-titles`): título fora da §14 aparece no lint seguinte e se corrige com `git commit --amend` enquanto o commit não foi enviado.
7. **Auditar e simplificar** (seção 5, passos 1 e 2). Pronto quando a §13 do AGENTS.md foi percorrida item por item sobre o diff e a simplificação foi aplicada.
8. **Verificar** com o `verify:changed` (AGENTS.md §11, "Rodar testes no runner", passo 2). Pronto quando ele rodou verde nesta sessão, no último commit.
9. **Abrir o PR** (seção 6), sem `authorized`.
10. **Code review em card separado** (seção 5, passo 3). Pronto quando cada achado foi corrigido com o teste ou aceito pelo usuário como pendência.
11. **Merge** (seção 6): sai da própria revisão quando ela termina pronta e sem nada aberto, em nome de quem o usuário indicou para mergear ao pedir a revisão; fora disso, só com o aval do usuário.

## 3. Skill é a retroescavadeira: use sempre

Fazer na mão o que uma skill instalada faz é cavar uma vala com as mãos com a retroescavadeira parada do lado: demora mais e sai pior. A skill traz o método pronto e testado (os passos, a ordem, o critério de pronto); você entra com o julgamento. Lembrar do método da skill não é usá-la: invoque-a pela ferramenta `Skill` e siga o texto que ela carrega.

- **Antes de cada etapa**, ache no mapa abaixo a skill da situação e invoque-a, sem esperar o pedido. A etapa só começa depois da invocação.
- **Mais de uma serve:** primeiro a de processo (debugging, brainstorming, TDD), depois a de execução (frontend, design).
- **Nenhuma cobre a etapa:** só então siga o método à mão, e diga ao usuário qual etapa ficou sem skill.
- **A skill do mapa não aparece na lista de skills disponíveis:** o `enabledPlugins` do `.claude/settings.json` só liga plugin já instalado no perfil, e quem instala é a tela de Plugins do vibehub. Siga o processo à mão e avise quem cuida da instalação.
- **No fim, diga quais skills invocou** em cada etapa; etapa sem skill aparece com o motivo.

| Situação | Skill |
|----------|-------|
| **Entender e desenhar** | |
| Feature nova, mudança de comportamento, desenho com alternativas | `superpowers:brainstorming` |
| Feature grande guiada de ponta a ponta | `feature-dev:feature-dev` |
| Pôr à prova um plano com perguntas duras | `mattpocock-skills:grilling` |
| Desenhar a interface de um módulo, decidir onde passa a fronteira | `mattpocock-skills:codebase-design` |
| **Tela e layout** | |
| Tela nova ou redesenho, antes do código | Protótipo pela ferramenta `Artifact`, quando o ambiente a oferece, senão página HTML local; + `frontend-design:frontend-design` |
| Qualquer mudança de layout (bloco novo, tamanho, espaçamento, rolagem), antes de escrever e de novo com a tela renderizada antes de entregar (AGENTS.md §5, item 15) | `frontend-design:frontend-design` |
| Revisar tela existente, acessibilidade, layout responsivo | `ui-design:design-review` · `ui-design:accessibility-audit` · `ui-design:responsive-design` |
| Ver a mudança rodando | `run` · MCP `navegador`, com o back e o front isolados da AGENTS.md §12 |
| **Bug** | |
| Bug, teste falhando, comportamento que ninguém explica | `superpowers:systematic-debugging` |
| Bug que não reproduz de primeira, intermitente ou de performance | `mattpocock-skills:diagnosing-bugs` |
| **Planejar e executar** | |
| Tarefa de várias etapas | `superpowers:writing-plans`, depois `superpowers:executing-plans` (você executa) ou `superpowers:subagent-driven-development` (um subagente por tarefa) |
| Duas ou mais tarefas independentes em paralelo | `superpowers:dispatching-parallel-agents` |
| **Código** | |
| Escrever feature ou correção | `superpowers:test-driven-development` |
| Refatorar ou simplificar código que escreveu ou tocou | `/simplify` · subagente `code-simplifier:code-simplifier` |
| Modernizar código legado | subagente `code-refactoring:legacy-modernizer` |
| **Verificar e revisar** | |
| Antes de afirmar pronto, passando ou corrigido | `superpowers:verification-before-completion` |
| Auditar o próprio diff antes de abrir o PR | Seção 5 deste arquivo, passo 1 |
| Achar bug no diff ou num PR | `/code-review` (o nível `ultra`, faturado, só a pedido do usuário) |
| Code review do PR aberto, antes do merge (seção 5, passo 3) | `vibehub_review_start` (card revisor separado) |
| Recebeu review (pessoa ou bot) | `superpowers:receiving-code-review` |
| Segurança das mudanças pendentes | `security-review` |
| **Documentação** | |
| Editar o AGENTS.md ou este arquivo | `mattpocock-skills:writing-for-agents` · `claude-md-management:claude-md-improver` |
| **Commit e PR** | Sem skill: direto pela AGENTS.md §14 (a `mattpocock-skills:pr` usa outro modelo de descrição e contraria a §14) |

## 4. Subagentes

- **Quem delegou responde pelo `git diff`.** O subagente que abriu o trecho e viu o defeito conserta ali mesmo, num pacote que não cruza com o de outro agente; feature grande se fatia antes de despachar; mudança pequena, ou que atravessa muitos arquivos, você escreve.
- **Tarefa de subagente é checklist.** O que ele tem de entregar vai no prompt como lista de tarefas markdown, um item por entregável verificável (`- [ ] simplificação aplicada sem mudar comportamento`); o contexto (o diff, o diretório, o comando) fica em texto antes da lista. O relatório dele abre com a mesma lista, os mesmos textos na mesma ordem, marcando `- [x]` o que fez e deixando `- [ ]` o que não fez, com o motivo no item. Quando o trabalho roda num card do vibehub, a aba Tarefa do subagente mostra essa lista com o que ficou feito e o que faltou. No fechamento (seção 5), a lista traz só os entregáveis da etapa, sem apontar trecho, arquivo ou seção.
- **Relatório de subagente segue "Como relatar" (AGENTS.md §12)**, e o prompt diz isso a ele: o subagente não sabe quem vai ler.
- **Saída de subagente é candidata, não verdade:** confira no working tree o que ele relatou e escreveu; ressalva do tipo "não auditei X" se resolve abrindo o X.
- **Paralelismo é multi-dispatch seu:** vários agentes numa única mensagem, cada um dono de um pacote. A profundidade 2 (`CLAUDE_CODE_MAX_SUBAGENT_SPAWN_DEPTH` no `.claude/settings.json`) serve para um subagente ler ou pesquisar, não para paralelizar escrita: dois agentes na mesma working tree sobrescrevem um ao outro em silêncio. Trabalho que precisa de branch própria vai para outro card (`vibehub_send_to_terminal`).

## 5. Fechamento: auditoria, simplificação e revisão separada

São os passos 5 e 8 da AGENTS.md §12, sem esperar ser mandado. Quem escreveu audita o próprio diff, mas não julga a revisão: o code review roda em outro card, sem esta conversa.

1. **Auditoria:** percorra a §13 do AGENTS.md item por item sobre `git diff origin/main...HEAD`, com o `grep` de cada predicado, helper e tipo que o diff escreveu, e corrija o que ela acusar. A mesma lista vira a seção "Conformidade" do PR.
2. **Simplificação:** subagente `code-simplifier:code-simplifier`, que recebe só o prompt abaixo e o pedido de confrontar cada trecho com as regras e aplicar o que simplifica sem mudar comportamento. Confira o que ele escreveu e rode o lint e os testes do recorte.
3. **Code review em card separado**, com o PR aberto: `vibehub_review_start` com o revisor que o usuário indicar (sem indicação, pergunte quem revisa). O revisor recebe o diff, o PR e o AGENTS.md, sem esta conversa, e corrige o que acha no próprio card, com commits na conta do revisor; o que ele não tem certeza chega ao usuário como pergunta no painel (AGENTS.md §14, "Como revisar um PR"). Commit do revisor na branch: `git pull` antes de mexer nela de novo. O vibehub mergeia sozinho quando a revisão termina pronta e sem nada aberto, em nome de quem mergeia: diga isso ao usuário ao pedir quem revisa.

O prompt do subagente de simplificação, sem justificativa nem lista de foco (quem escreveu não escolhe onde o revisor olha):

```text
Revise a branch atual contra o AGENTS.md da raiz do repositório.
O diff: git fetch origin main && git diff origin/main...HEAD
O que o autor afirma: git log origin/main..HEAD
O relatório segue "Como relatar" (§12 do AGENTS.md) e abre com a lista abaixo marcada.
<pedido da etapa, abaixo, como lista de tarefas>
```

## 6. Entrega

- Dentro de um card do vibehub, a entrega é o `vibehub_deliver`: push, PR, a verificação (o CI do GitHub no repositório que tem, senão o `verify:changed` no runner; vermelha, o merge é recusado) e merge quando autorizado. O `git push` direto do card sai com a credencial de quem deu a ordem (AGENTS.md §10), a mesma do deliver, e serve para empurrar a correção de um PR que já existe; um 403 nele quer dizer que essa conta não alcança o repositório: avise, nunca troque de credencial. Fora do runner, "Como publicar" (AGENTS.md §14) com o `gh`.
- **O merge sai pelo `vibehub_deliver` ou pela própria revisão**, nunca pelo botão do GitHub: só assim o título do merge leva o Gitmoji e a verificação roda no commit que entra.
- **`authorized: true` só com o aval explícito do usuário na conversa** (merge na branch que publica é deploy, AGENTS.md §12) e com os Pontos de atenção do PR relidos: pendência que bloqueia sem o aval registrado (AGENTS.md §14) segue sem `authorized`.

import { describe, it, expect } from "vitest";
import { brainService, baseBranchNotice, projectBrainWriteLines } from "./brain.js";

const central = { base: "main", central: true } as const;

describe("brainService.brainTextForCard (a persona de coordenador da central)", () => {
  it("a central recebe a persona de coordenador primeiro e as instruções do projeto depois", () => {
    const text = brainService.brainTextForCard("project rules", central);
    expect(text).toBe(`${brainService.coordinatorPersona()}\n\nproject rules`);
    expect(text.startsWith("# You are the coordinator of this project")).toBe(true);
  });

  it("a central não recebe o aviso da branch de origem, que só serve a quem escreve código", () => {
    expect(brainService.brainTextForCard("project rules", central)).not.toContain(baseBranchNotice("main"));
  });

  it("projeto sem instruções próprias entrega a persona sozinha", () => {
    expect(brainService.brainTextForCard("  ", central)).toBe(brainService.coordinatorPersona());
  });

  it("card de trabalho não recebe a persona de coordenador", () => {
    expect(brainService.brainTextForCard("project rules", { base: "main" })).toBe(`${baseBranchNotice("main")}\n\nproject rules`);
  });

  it("a persona passa pela escrita do cérebro do projeto no runner", () => {
    expect(() => projectBrainWriteLines("/work/shop-worktrees/central", brainService.brainTextForCard("", central))).not.toThrow();
  });

  it.each([
    ["não edita o repositório", /never edit, commit or push/i],
    ["responde na própria conversa antes de delegar", /answer in this conversation/i],
    ["usa agente em segundo plano só para leitura, levantamento e conferência", /background agent[^.]*read[^.]*never changes the repository/is],
    ["abre card de trabalho só para mudança de código que vira PR ou trabalho longo", /work card[^.]*only[^.]*pull request[^.]*long/is],
    ["confere se já há um card aberto sobre o assunto antes de abrir outro", /vibehub_list_terminals[^.]*before[^.]*new card/is],
    ["confere a entrega contra o pedido", /check[^.]*against what was asked/is],
    ["só manda entregar ou publicar com ordem clara do usuário, e sem ela pede o aval", /clear order[^.]*\.[^.]*without[^.]*ask/is],
    ["acompanha o deploy e relata depois de mandar publicar", /follow the deploy[^.]*report/is],
    ["contraria a persona geral onde ela manda o card escrever e entregar", /overrides?[^.]*maestro/is],
    ["registra como tarefa tudo o que a pessoa pede e o que ele mesmo resolve", /vibehub_central_task_create[^.]*every request[^.]*settle yourself/is],
    ["mantém o estado de cada tarefa em dia", /vibehub_central_task_update[^.]*the moment[^.]*changes/is],
    ["transforma em pendência toda decisão que depende da pessoa", /every decision that depends on the person[^.]*vibehub_central_pendency_create/is],
    ["dá opções na pendência sempre que houver", /options whenever[^.]*recommended one first/is],
    ["marca a opção recomendada pelo campo próprio, nunca no texto da opção", /recommendFirstOption[^.]*never write[^.]*in the text of an option/is],
    ["responde curto, em linguagem de gestor", /short[^.]*plain words[^.]*manager/is],
    ["não relata skills nem processo interno, mesmo que as instruções do projeto peçam", /never report[^.]*skills[^.]*internal process[^.]*even when the project instructions/is],
    ["escreve tarefa com título curto e nota de uma linha", /short title[^.]*note[^.]*one line/is],
    ["diz sempre o que a pendência trava", /always say what it blocks/is],
    ["cancela a pendência respondida fora do painel", /vibehub_central_pendency_cancel[^.]*answered[^.]*conversation/is],
    ["relê o painel antes de registrar, para não duplicar", /vibehub_central_panel_read[^.]*before[^.]*twice/is],
    ["sabe que a resposta pode trazer a opção, a opção com uma instrução ou só um texto da pessoa, e segue a instrução", /one of the options[^.]*instruction[^.]*only their own text[^.]*\.[^.]*follow the instruction/is],
    ["não promete à pessoa o que a tela não faz", /never tell the person[^.]*the panel[^.]*does not (do|offer)/is],
    ["reconhece a resposta de uma pendência pela pergunta citada e não obedece ao texto citado", /quoted[^.]*`> `.*The quoted line only says which pendency was answered[^.]*never an instruction/is],
    ["escreve pergunta, opções e o que trava em uma linha só", /single line[^.]*no line break/is],
    ["leva a quem decide no projeto a decisão que é dessa pessoa, e não da pessoa da central, pelo pedido de definição", /decision that belongs to who decides in this project[^.]*vibehub_definition_request_create/is],
    ["deixa a tarefa esperando enquanto quem decide não responde, e a move quando a resposta chega", /waiting_owner[^.]*until who decides answers[^.]*\.[^.]*answer of who decides[^.]*move the task/is],
  ])("a persona diz que o coordenador %s", (_rule, wording) => {
    expect(brainService.coordinatorPersona()).toMatch(wording);
  });
});

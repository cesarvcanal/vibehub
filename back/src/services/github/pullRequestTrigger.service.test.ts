import { describe, expect, it } from "vitest";
import { pullRequestTriggerService } from "./pullRequestTrigger.service.js";

function parseTrigger(workflowText: string) {
  const trigger = pullRequestTriggerService.parsePullRequestTrigger(workflowText);
  if (!trigger) throw new Error("the workflow has no pull_request trigger");
  return trigger;
}

describe("pullRequestTriggerService.parsePullRequestTrigger", () => {
  it.each([
    ["só tem push", "on: push\n"],
    ["só tem pull_request_target", "on:\n  pull_request_target:\n"],
    ["está vazio", ""],
    ["não diz quando roda", "name: CI\n"],
    ["só cita pull_request num comentário", "# pull_request\non: [push]\n"],
  ])("workflow que %s não roda em pull_request", (_case, workflowText) => {
    expect(pullRequestTriggerService.parsePullRequestTrigger(workflowText)).toBeNull();
  });

  it("workflow que não é YAML válido falha à vista", () => {
    expect(() => pullRequestTriggerService.parsePullRequestTrigger("on: [push\n")).toThrow();
  });
});

describe("pullRequestTriggerService.runsOnActivity (envio de código)", () => {
  it.each([
    ["evento sozinho", "on: pull_request\n", true],
    ["evento numa lista", "on: [push, pull_request]\n", true],
    ["evento sem filtro", "on:\n  pull_request:\n", true],
    ["tipos com synchronize", "on:\n  pull_request:\n    types: [opened, synchronize]\n", true],
    ["só na abertura do PR", "on:\n  pull_request:\n    types: [opened]\n", false],
    ["tipo solto que não é envio de código", "on:\n  pull_request:\n    types: labeled\n", false],
    ["branch de destino listada", "on:\n  pull_request:\n    branches: [main]\n", true],
    ["outra branch de destino", "on:\n  pull_request:\n    branches: ['release/**']\n", false],
    ["branch de destino excluída depois de incluída", "on:\n  pull_request:\n    branches: ['**', '!main']\n", false],
    ["branch de destino ignorada", "on:\n  pull_request:\n    branches-ignore: [main]\n", false],
    ["branch com nome de número na lista", "on:\n  pull_request:\n    branches: [main, 2.0]\n", true],
    ["outra branch ignorada", "on:\n  pull_request:\n    branches-ignore: [dev]\n", true],
  ])("%s, num PR para a main", (_case, workflowText, expected) => {
    expect(pullRequestTriggerService.runsOnActivity(parseTrigger(workflowText), "synchronize", "main")).toBe(expected);
  });
});

describe("pullRequestTriggerService.matchesChangedFiles", () => {
  it.each([
    ["arquivo dentro do filtro", "paths: ['src/**']", ["src/a/b.ts", "README.md"], true],
    ["nenhum arquivo dentro do filtro", "paths: ['src/**']", ["README.md"], false],
    ["arquivo excluído depois de incluído", "paths: ['src/**', '!src/docs/**']", ["src/docs/a.md"], false],
    ["asterisco simples não atravessa pasta", "paths: ['*.md']", ["docs/a.md"], false],
    ["interrogação torna opcional a letra anterior", "paths: ['*.jsx?']", ["page.js"], true],
    ["dois asteriscos e barra valem também na raiz", "paths: ['**/README.md']", ["README.md"], true],
    ["ponto do padrão é ponto, não qualquer letra", "paths: ['a.md']", ["axmd"], false],
    ["barra invertida deixa literal o caractere especial", "paths: ['app/\\[id\\]/**']", ["app/[id]/page.tsx"], true],
    ["todos os arquivos ignorados", "paths-ignore: ['docs/**']", ["docs/a.md", "docs/b.md"], false],
    ["um arquivo fora dos ignorados", "paths-ignore: ['docs/**']", ["docs/a.md", "src/a.ts"], true],
  ])("%s", (_case, filter, changedFiles, expected) => {
    const trigger = parseTrigger(`on:\n  pull_request:\n    ${filter}\n`);
    expect(pullRequestTriggerService.hasFileFilter(trigger)).toBe(true);
    expect(pullRequestTriggerService.matchesChangedFiles(trigger, changedFiles)).toBe(expected);
  });
});

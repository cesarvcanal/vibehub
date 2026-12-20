import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * visibleProjects reads shares and cards ONCE for the whole list; the rule is the same as
 * canAccessProject, project by project. The test checks the two side by side in every case.
 */

let dir = "";
beforeEach(async () => { dir = await mkdtemp(join(tmpdir(), "vibehub-access-")); });
afterEach(async () => { await rm(dir, { recursive: true, force: true }); });

async function load() {
  vi.resetModules();
  const env = await import("../config/env.js");
  env.config.dataDir = dir;
  const registry = await import("../services/board/registry.js");
  registry.resetForTesting();
  const access = await import("./access.js");
  return { registry, access };
}

const owner = { id: "u-owner", username: "dono", role: "owner" as const, createdAt: "" };
const member = { id: "u-member", username: "membro", role: "member" as const, createdAt: "" };

describe("visibleProjects — a mesma regra de canAccessProject, numa leitura só", () => {
  it("projeto compartilhado, card compartilhado e nada compartilhado", async () => {
    const { registry, access } = await load();
    const viaProject = await registry.createProject({ name: "via-projeto" });
    const viaCard = await registry.createProject({ name: "via-card" });
    const hidden = await registry.createProject({ name: "escondido" });
    const card = await registry.createCard({ projectId: viaCard.id, title: "dado" });
    await registry.createCard({ projectId: hidden.id, title: "não dado" });
    await registry.shareWith({ kind: "project", targetId: viaProject.id, userId: member.id, level: "view" });
    await registry.shareWith({ kind: "card", targetId: card.id, userId: member.id, level: "work" });
    const projects = [viaProject, viaCard, hidden];

    const visible = await access.visibleProjects(member, projects);
    expect(visible.map((p) => p.name)).toEqual(["via-projeto", "via-card"]);
    for (const p of projects) {
      expect(visible.includes(p)).toBe(await access.canAccessProject(member, p.id));
    }
    expect(await access.visibleProjects(owner, projects)).toEqual(projects);
    expect(await access.visibleProjects(null, projects)).toEqual([]);
  });

  it("membro sem nenhum compartilhamento e sem card próprio não vê nada", async () => {
    const { registry, access } = await load();
    const project = await registry.createProject({ name: "qualquer" });
    await registry.createCard({ projectId: project.id, title: "de outra pessoa" }, {}, { ownerUserId: owner.id });
    expect(await access.visibleProjects(member, [project])).toEqual([]);
    expect(await access.canAccessProject(member, project.id)).toBe(false);
  });

  it("membro vê o projeto onde tem um card próprio, mesmo sem compartilhamento, mas não trabalha no projeto", async () => {
    const { registry, access } = await load();
    const project = await registry.createProject({ name: "com card próprio" });
    const ownCard = await registry.createCard({ projectId: project.id, title: "meu" }, {}, { ownerUserId: member.id });
    expect(await access.visibleProjects(member, [project])).toEqual([project]);
    expect(await access.cardLevel(member, ownCard.id)).toBe("work");
    expect(await access.canWorkOnProject(member, project.id)).toBe(false);
  });
});

describe("requestCardLevel — o nível que o gate do card carimbou", () => {
  it("devolve o nível carimbado por requireCardAccess", async () => {
    const { access } = await load();
    const stamped = { cardLevel: "view" } as unknown as Parameters<typeof access.requestCardLevel>[0];
    expect(access.requestCardLevel(stamped)).toBe("view");
  });

  it("sem carimbo (rota sem o gate do card) lança em vez de presumir `work`", async () => {
    const { access } = await load();
    const unstamped = {} as unknown as Parameters<typeof access.requestCardLevel>[0];
    expect(() => access.requestCardLevel(unstamped)).toThrow(/requireCardAccess|requireCardWork/);
  });
});

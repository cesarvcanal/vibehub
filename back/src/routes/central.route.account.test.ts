import { describe, it, expect, vi } from "vitest";
import { bootBoardServer, type BoardServer } from "../testkit/boardServer.fixture.js";

vi.setConfig({ testTimeout: 30_000, hookTimeout: 60_000 });

async function createAccount(server: BoardServer, name: string): Promise<string> {
  const created = await server.app.inject({ method: "POST", url: "/api/accounts", headers: { cookie: server.ownerCookie }, payload: { name } });
  return created.json().account.slug as string;
}

async function linkPersonToAccount(server: BoardServer, userId: string, accountSlug: string | null): Promise<void> {
  const linked = await server.app.inject({
    method: "PATCH", url: `/api/users/${userId}`, headers: { cookie: server.ownerCookie }, payload: { claudeAccountSlug: accountSlug },
  });
  expect(linked.statusCode).toBe(200);
}

async function openCentral(server: BoardServer, cookie: string, projectId: string) {
  const opened = await server.app.inject({ method: "POST", url: `/api/projects/${projectId}/central`, headers: { cookie } });
  expect(opened.statusCode).toBe(200);
  return opened.json().card as { id: string; accountSlug?: string; accountLoan?: unknown };
}

async function createWorldWithCentralOnAccount() {
  const server = await bootBoardServer();
  const registry = await import("../services/board/registry.js");
  const projectId = await server.createProject("shop");
  const alex = await server.addMember("alex");
  await server.shareProject(projectId, alex.id, "work");
  const firstAccount = await createAccount(server, "first");
  await linkPersonToAccount(server, alex.id, firstAccount);
  const central = await openCentral(server, alex.cookie, projectId);
  return { server, registry, projectId, alex, firstAccount, central };
}

describe("a conta Claude da central é a conta da pessoa dela", () => {
  it("nasce na conta que a pessoa tem", async () => {
    const world = await createWorldWithCentralOnAccount();
    expect(world.central.accountSlug).toBe(world.firstAccount);
  });

  it("quando a pessoa passa para outra conta, a central vai junto na próxima vez que ela abre", async () => {
    const world = await createWorldWithCentralOnAccount();
    const secondAccount = await createAccount(world.server, "second");
    await linkPersonToAccount(world.server, world.alex.id, secondAccount);

    const reopened = await openCentral(world.server, world.alex.cookie, world.projectId);

    expect(reopened.id).toBe(world.central.id);
    expect(reopened.accountSlug).toBe(secondAccount);
  });

  it("quando a pessoa fica sem conta própria, a central volta a herdar a conta do projeto", async () => {
    const world = await createWorldWithCentralOnAccount();
    await linkPersonToAccount(world.server, world.alex.id, null);

    const reopened = await openCentral(world.server, world.alex.cookie, world.projectId);

    expect(reopened.accountSlug).toBeUndefined();
  });

  it("a central que está emprestada à conta reserva continua nela enquanto a conta da pessoa é a mesma", async () => {
    const world = await createWorldWithCentralOnAccount();
    const backupAccount = await createAccount(world.server, "backup");
    await world.registry.setAccountBackup(world.firstAccount, backupAccount);
    const switched = await world.registry.switchCardToBackupAccount(world.central.id, { reason: "usage_limit" });
    expect(switched.outcome).toBe("switched");

    const reopened = await openCentral(world.server, world.alex.cookie, world.projectId);

    expect(reopened.accountSlug).toBe(backupAccount);
    expect(reopened.accountLoan).toBeDefined();
  });

  it("ninguém troca a conta da central pela edição do card: nem a própria pessoa, nem o dono da instalação", async () => {
    const world = await createWorldWithCentralOnAccount();
    const ownCentral = await openCentral(world.server, world.server.ownerCookie, world.projectId);

    const byOwnerOnOwnCentral = await world.server.app.inject({
      method: "PATCH", url: `/api/cards/${ownCentral.id}`, headers: { cookie: world.server.ownerCookie }, payload: { accountSlug: world.firstAccount },
    });

    expect(byOwnerOnOwnCentral.statusCode).toBe(409);
    expect(byOwnerOnOwnCentral.json().error).toMatch(/^the project central cannot be /);
    expect((await world.registry.getCard(ownCentral.id))?.accountSlug).toBeUndefined();
  });
});

describe("remover uma conta Claude que só uma central ainda usa", () => {
  it("a conta sai e a central deixa de apontar para ela", async () => {
    const world = await createWorldWithCentralOnAccount();
    await linkPersonToAccount(world.server, world.alex.id, null);

    const removed = await world.server.app.inject({
      method: "DELETE", url: `/api/accounts/${world.firstAccount}`, headers: { cookie: world.server.ownerCookie },
    });

    expect(removed.statusCode).toBe(200);
    expect((await world.registry.getCard(world.central.id))?.accountSlug).toBeUndefined();
    expect((await openCentral(world.server, world.alex.cookie, world.projectId)).accountSlug).toBeUndefined();
  });

  it("a conta reserva que emprestava a uma central sai, e a central volta para a conta da pessoa", async () => {
    const world = await createWorldWithCentralOnAccount();
    const backupAccount = await createAccount(world.server, "backup");
    await world.registry.setAccountBackup(world.firstAccount, backupAccount);
    await world.registry.switchCardToBackupAccount(world.central.id, { reason: "usage_limit" });
    await world.registry.setAccountBackup(world.firstAccount, null);

    const removed = await world.server.app.inject({
      method: "DELETE", url: `/api/accounts/${backupAccount}`, headers: { cookie: world.server.ownerCookie },
    });

    expect(removed.statusCode).toBe(200);
    expect(await world.registry.getCard(world.central.id)).toMatchObject({ accountSlug: world.firstAccount });
    expect((await world.registry.getCard(world.central.id))?.accountLoan).toBeUndefined();
  });

  it("um card de trabalho na mesma conta continua impedindo a remoção", async () => {
    const world = await createWorldWithCentralOnAccount();
    await linkPersonToAccount(world.server, world.alex.id, null);
    await world.registry.createCard({ projectId: world.projectId, title: "work" }, { accountSlug: world.firstAccount }, { ownerUserId: world.alex.id });

    const removed = await world.server.app.inject({
      method: "DELETE", url: `/api/accounts/${world.firstAccount}`, headers: { cookie: world.server.ownerCookie },
    });

    expect(removed.statusCode).toBe(400);
    expect(removed.json().error).toContain("in use by 1 card(s)");
    expect((await world.registry.getCard(world.central.id))?.accountSlug).toBe(world.firstAccount);
  });
});

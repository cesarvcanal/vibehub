import { describe, it, expect, onTestFinished, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

async function loadInstall() {
  const dataDir = mkdtempSync(join(tmpdir(), "vibehub-card-connection-"));
  onTestFinished(() => rmSync(dataDir, { recursive: true, force: true }));
  vi.resetModules();
  const env = await import("../../config/env.js");
  env.config.dataDir = dataDir;
  env.config.secretKey = "";
  const registry = await import("../board/registry.js");
  const users = await import("../../auth/users.js");
  const userGit = await import("../../auth/userGit.js");
  const deliver = await import("./deliver.js");
  const createCard = await import("./createCard.js");
  const projectAccount = await registry.addGithubConnection({ label: "project", login: "project-gh" });
  const project = await registry.createProject({ name: "Shop", repoFullName: "acme/shop", cloneUrl: "https://github.com/acme/shop.git" });
  await registry.updateProject(project.id, { githubConnectionId: projectAccount.id });
  const cardOrderedBy = async (userId: string) => {
    const card = await registry.createCard({ projectId: project.id, title: "Tarefa" }, {}, { ownerUserId: userId });
    await registry.stampCardActor(card.id, userId);
    return (await registry.getCard(card.id))!;
  };
  const currentProject = async () => (await registry.getProject(project.id))!;
  const cardNeverOrdered = async (ownerUserId: string) =>
    await registry.createCard({ projectId: project.id, title: "Tarefa" }, {}, { ownerUserId });
  const cardWithoutOwner = async () => await registry.createCard({ projectId: project.id, title: "Tarefa" }, {}, { ownerUserId: null });
  return { registry, users, userGit, deliver, createCard, projectAccount, currentProject, cardOrderedBy, cardNeverOrdered, cardWithoutOwner };
}

describe("conta GitHub com que o card empurra e abre PR", () => {
  it("card em que um membro sem conta GitHub própria deu a ordem é recusado, dizendo o que resolve", async () => {
    const install = await loadInstall();
    const member = await install.users.createUser("alex", "supersecret1", "member");
    const card = await install.cardOrderedBy(member.id);

    const refusal = install.deliver.cardConnectionToken(card, await install.currentProject());

    await expect(refusal).rejects.toThrow(
      "alex has no GitHub account of their own linked on vibehub, so their cards cannot push or open a PR: " +
        "ask the owner of this vibehub to connect your GitHub account and link it to your user",
    );
  });

  it("membro com conta própria empurra com a dele", async () => {
    const install = await loadInstall();
    const member = await install.users.createUser("alex", "supersecret1", "member");
    const ownAccount = await install.registry.addGithubConnection({ label: "alex", login: "alex-gh" });
    await install.userGit.setUserGit(member.id, { githubConnectionId: ownAccount.id });
    const card = await install.cardOrderedBy(member.id);

    expect(await install.deliver.cardConnectionId(card, await install.currentProject())).toBe(ownAccount.id);
  });

  it("dono da instalação sem conta própria continua empurrando com a conta do projeto", async () => {
    const install = await loadInstall();
    const owner = await install.users.createUser("root", "supersecret1", "owner");
    const card = await install.cardOrderedBy(owner.id);

    expect(await install.deliver.cardConnectionId(card, await install.currentProject())).toBe(install.projectAccount.id);
  });

  it("card novo de um membro sem conta GitHub própria, ainda sem ordem nenhuma, é recusado como o card em que ele já deu ordem", async () => {
    const install = await loadInstall();
    const member = await install.users.createUser("alex", "supersecret1", "member");
    const card = await install.cardNeverOrdered(member.id);

    const refusal = install.deliver.cardConnectionId(card, await install.currentProject());

    await expect(refusal).rejects.toThrow("alex has no GitHub account of their own linked on vibehub");
  });

  it("card novo de um membro com conta própria, ainda sem ordem nenhuma, empurra com a dele", async () => {
    const install = await loadInstall();
    const member = await install.users.createUser("alex", "supersecret1", "member");
    const ownAccount = await install.registry.addGithubConnection({ label: "alex", login: "alex-gh" });
    await install.userGit.setUserGit(member.id, { githubConnectionId: ownAccount.id });
    const card = await install.cardNeverOrdered(member.id);

    expect(await install.deliver.cardConnectionId(card, await install.currentProject())).toBe(ownAccount.id);
  });

  it("card novo do dono da instalação, ainda sem ordem nenhuma, continua com a conta do projeto mesmo que ele tenha uma própria", async () => {
    const install = await loadInstall();
    const owner = await install.users.createUser("root", "supersecret1", "owner");
    const ownAccount = await install.registry.addGithubConnection({ label: "root", login: "root-gh" });
    await install.userGit.setUserGit(owner.id, { githubConnectionId: ownAccount.id });
    const card = await install.cardNeverOrdered(owner.id);

    expect(await install.deliver.cardConnectionId(card, await install.currentProject())).toBe(install.projectAccount.id);
  });

  it("card de um membro em que a última ordem foi de alguém que não é mais usuário não cai na conta do projeto: vale o dono do card", async () => {
    const install = await loadInstall();
    const member = await install.users.createUser("alex", "supersecret1", "member");
    const card = await install.cardNeverOrdered(member.id);
    await install.registry.stampCardActor(card.id, "user-removed");
    const orderedByRemovedUser = (await install.registry.getCard(card.id))!;

    const refusal = install.deliver.cardConnectionId(orderedByRemovedUser, await install.currentProject());

    expect(orderedByRemovedUser.actorUserId).toBe("user-removed");
    await expect(refusal).rejects.toThrow("alex has no GitHub account of their own linked on vibehub");
  });

  it("card sem dono em que ninguém deu ordem, compartilhado com um membro para trabalhar, não usa a conta do projeto", async () => {
    const install = await loadInstall();
    const member = await install.users.createUser("alex", "supersecret1", "member");
    const card = await install.cardWithoutOwner();
    await install.registry.shareWith({ kind: "card", targetId: card.id, userId: member.id, level: "work" });

    const refusal = install.deliver.cardConnectionId(card, await install.currentProject());

    await expect(refusal).rejects.toThrow(
      "this card has no owner and nobody who still has a user gave it an order, so it cannot push or open a PR with the project's GitHub account " +
        "while a member can work on it: an owner of this vibehub takes the card by giving it an order",
    );
  });

  it("card sem dono em que a última ordem foi de alguém que não é mais usuário, compartilhado com um membro para trabalhar, não usa a conta do projeto", async () => {
    const install = await loadInstall();
    const member = await install.users.createUser("alex", "supersecret1", "member");
    const card = await install.cardWithoutOwner();
    await install.registry.shareWith({ kind: "card", targetId: card.id, userId: member.id, level: "work" });
    await install.registry.stampCardActor(card.id, "user-removed");
    const orderedByRemovedUser = (await install.registry.getCard(card.id))!;

    const refusal = install.deliver.cardConnectionId(orderedByRemovedUser, await install.currentProject());

    await expect(refusal).rejects.toThrow("this card has no owner and nobody who still has a user gave it an order");
  });

  it("card sem dono em que nenhum membro trabalha continua com a conta do projeto: membro que só lê não conta", async () => {
    const install = await loadInstall();
    const reader = await install.users.createUser("alex", "supersecret1", "member");
    const card = await install.cardWithoutOwner();
    await install.registry.shareWith({ kind: "card", targetId: card.id, userId: reader.id, level: "view" });

    expect(await install.deliver.cardConnectionId(card, await install.currentProject())).toBe(install.projectAccount.id);
  });

  it("card sem dono aberto pelo dono da instalação continua com a conta do projeto, mesmo compartilhado com um membro para trabalhar", async () => {
    const install = await loadInstall();
    const owner = await install.users.createUser("root", "supersecret1", "owner");
    const member = await install.users.createUser("alex", "supersecret1", "member");
    const card = await install.cardWithoutOwner();
    await install.registry.shareWith({ kind: "card", targetId: card.id, userId: member.id, level: "work" });

    expect(await install.deliver.cardConnectionId(card, await install.currentProject(), owner)).toBe(install.projectAccount.id);
  });

  it("card sem dono aberto por um membro não usa a conta do projeto", async () => {
    const install = await loadInstall();
    const member = await install.users.createUser("alex", "supersecret1", "member");
    const card = await install.cardWithoutOwner();

    const refusal = install.deliver.cardConnectionId(card, await install.currentProject(), member);

    await expect(refusal).rejects.toThrow("this card has no owner and nobody who still has a user gave it an order");
  });

  it("criar card pelo assistente avisa o membro sem conta própria, sem conferir o push com a conta do projeto", async () => {
    const install = await loadInstall();
    const member = await install.users.createUser("alex", "supersecret1", "member");
    const project = await install.currentProject();

    const refusals = await install.createCard.repoPushRefusals({ id: member.id, username: "alex", role: "member", createdAt: "" }, [project]);

    expect(refusals.get(project.id)).toContain("alex has no GitHub account of their own linked on vibehub");
  });
});

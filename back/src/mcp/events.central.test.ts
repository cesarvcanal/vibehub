import { describe, it, expect, onTestFinished, vi } from "vitest";
import { bootBoardServer, type BoardServer } from "../testkit/boardServer.fixture.js";

vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 });

const RUNNER_HEADERS = {
  authorization: "Bearer runner-token", "content-type": "application/json", accept: "application/json, text/event-stream",
};
const CENTRAL_TEXT = "said inside the central";
const WORK_TEXT = "said inside a work card";

async function readCardStreamUntil(server: BoardServer, marker: string): Promise<string> {
  await server.app.listen({ port: 0, host: "127.0.0.1" });
  const address = server.app.server.address();
  if (!address || typeof address !== "object") throw new Error("the test server has no port");
  const abort = new AbortController();
  onTestFinished(() => abort.abort());
  const response = await fetch(`http://127.0.0.1:${address.port}/mcp`, {
    method: "POST", headers: RUNNER_HEADERS, signal: abort.signal,
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "events/stream", params: { name: "card.event", arguments: {}, cursor: "0" } }),
  });
  const reader = response.body!.getReader();
  const decoder = new TextDecoder();
  const received: string[] = [];
  while (!received.join("").includes(marker)) {
    const { value, done } = await reader.read();
    if (done) break;
    received.push(decoder.decode(value));
  }
  return received.join("");
}

async function createBoardWithCentralOf(memberName: string) {
  const server = await bootBoardServer();
  const registry = await import("../services/board/registry.js");
  const events = await import("../services/events/cardEvents.js");
  const users = await import("../auth/users.js");
  const projectId = await server.createProject("shop");
  const member = await server.addMember(memberName);
  await server.shareProject(projectId, member.id, "work");
  const { card: central } = await registry.cardRegistry.ensureCentralCard({ projectId, userId: member.id });
  const workCard = await registry.createCard({ projectId, title: "work" }, {}, { ownerUserId: member.id });
  const personById = async (userId: string) => (await users.findUser(userId))!;
  const installOwner = (await users.listUsers()).find((user) => user.role === "owner")!;
  return { server, registry, events, projectId, member, central, workCard, personById, installOwner };
}

describe("o que a central do projeto diz, diante de quem escuta os eventos dos cards", () => {
  it("o stream de eventos que todo card lê pelo /mcp entrega o que os cards de trabalho dizem, e nada da central", async () => {
    const board = await createBoardWithCentralOf("alex");
    await board.events.recordMessage({ cardId: board.central.id, type: "info", text: CENTRAL_TEXT });
    await board.events.recordMessage({ cardId: board.workCard.id, type: "info", text: WORK_TEXT });

    const stream = await readCardStreamUntil(board.server, WORK_TEXT);

    expect(stream).toContain(WORK_TEXT);
    expect(stream).not.toContain(CENTRAL_TEXT);
    expect(stream).not.toContain(board.central.id);
  });

  it("a central apagada porque a pessoa perdeu o projeto não volta a ser ouvida: o stream lido do começo não traz o que ela disse", async () => {
    const board = await createBoardWithCentralOf("alex");
    await board.events.recordMessage({ cardId: board.central.id, type: "approval", text: CENTRAL_TEXT, question: "Go?" });
    const unshared = await board.server.app.inject({
      method: "DELETE", url: `/api/projects/${board.projectId}/shares/${board.member.id}`, headers: { cookie: board.server.ownerCookie },
    });
    expect(unshared.statusCode).toBe(200);
    expect(await board.registry.getCard(board.central.id)).toBeUndefined();
    await board.events.recordMessage({ cardId: board.workCard.id, type: "info", text: WORK_TEXT });

    const stream = await readCardStreamUntil(board.server, WORK_TEXT);

    expect(stream).toContain(WORK_TEXT);
    expect(stream).not.toContain(CENTRAL_TEXT);
    expect(stream).not.toContain(board.central.id);
    expect((await board.events.eventsAfter(0)).events.map((event) => event.cardId)).toEqual([board.workCard.id]);
  });

  it("a central de um projeto excluído não volta a ser ouvida: o stream lido do começo não traz o que ela disse", async () => {
    const board = await createBoardWithCentralOf("alex");
    const otherProjectId = await board.server.createProject("blog");
    const otherWorkCard = await board.registry.createCard({ projectId: otherProjectId, title: "other" });
    await board.events.recordMessage({ cardId: board.central.id, type: "info", text: CENTRAL_TEXT });
    const deleted = await board.server.app.inject({
      method: "DELETE", url: `/api/projects/${board.projectId}`, headers: { cookie: board.server.ownerCookie },
    });
    expect(deleted.statusCode).toBe(200);
    await board.events.recordMessage({ cardId: otherWorkCard.id, type: "info", text: WORK_TEXT });

    const stream = await readCardStreamUntil(board.server, WORK_TEXT);

    expect(stream).toContain(WORK_TEXT);
    expect(stream).not.toContain(CENTRAL_TEXT);
  });

  it("só a pessoa da central ouve o que ela diz: nem o dono da instalação, nem outro membro do projeto", async () => {
    const board = await createBoardWithCentralOf("alex");
    const colleague = await board.server.addMember("blake");
    await board.server.shareProject(board.projectId, colleague.id, "work");
    const said = await board.events.recordMessage({ cardId: board.central.id, type: "approval", text: CENTRAL_TEXT, question: "Go?" });

    const person = await board.personById(board.member.id);
    const otherMember = await board.personById(colleague.id);

    expect(await board.events.canHear(person, said)).toBe(true);
    expect(await board.events.canHear(board.installOwner, said)).toBe(false);
    expect(await board.events.canHear(otherMember, said)).toBe(false);
    expect(await board.events.canHear(null, said)).toBe(false);
    expect((await board.events.inboxFor(person)).events.map((event) => event.id)).toEqual([said.id]);
    expect((await board.events.inboxFor(board.installOwner)).events).toEqual([]);
    expect((await board.events.inboxFor(otherMember)).events).toEqual([]);
  });
});

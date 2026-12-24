import { bootBoardServer, type BoardServer } from "./boardServer.fixture.js";
import type { FakeRunScript } from "./fakeHost.js";
import { connectMcpClient } from "./mcpClient.js";

export interface ExternalAssistantWorld extends BoardServer {
  ownerId: string;
  member: { id: string; cookie: string };
  projectId: string;
  privateCardId: string;
  viewCardId: string;
  workCardId: string;
  createCardAs(cookie: string, projectId: string, title: string): Promise<string>;
  shareCard(cardId: string, userId: string, level: "work" | "view"): Promise<void>;
  connectAs(userId: string): ReturnType<typeof connectMcpClient>;
  callAs(userId: string, tool: string, toolArguments?: Record<string, unknown>): Promise<Record<string, unknown>>;
  listAs(userId: string, tool: string, toolArguments?: Record<string, unknown>): Promise<Record<string, unknown>[]>;
}

export async function createExternalAssistantWorld(opts: { runScript?: FakeRunScript } = {}): Promise<ExternalAssistantWorld> {
  const server = await bootBoardServer(opts);
  const users = await import("../auth/users.js");
  const { createMcpServer } = await import("../mcp/server.js");
  const ownerSession = await server.app.inject({ method: "GET", url: "/api/auth/me", headers: { cookie: server.ownerCookie } });
  const member = await server.addMember("blake");
  const projectId = await server.createProject("shop");
  const createCardAs = async (cookie: string, ofProjectId: string, title: string): Promise<string> => {
    const created = await server.app.inject({ method: "POST", url: "/api/cards", headers: { cookie }, payload: { projectId: ofProjectId, title } });
    return created.json().card.id as string;
  };
  const shareCard = async (cardId: string, userId: string, level: "work" | "view"): Promise<void> => {
    await server.app.inject({
      method: "POST", url: `/api/cards/${cardId}/shares`, headers: { cookie: server.ownerCookie }, payload: { userId, level },
    });
  };
  const privateCardId = await createCardAs(server.ownerCookie, projectId, "private report");
  const viewCardId = await createCardAs(server.ownerCookie, projectId, "shared to read");
  const workCardId = await createCardAs(server.ownerCookie, projectId, "shared to work");
  await shareCard(viewCardId, member.id, "view");
  await shareCard(workCardId, member.id, "work");
  const connectAs = async (userId: string) => {
    const person = await users.findUser(userId);
    if (!person) throw new Error(`no user '${userId}' in this test world`);
    return await connectMcpClient(createMcpServer("external", person));
  };
  const callAs: ExternalAssistantWorld["callAs"] = async (userId, tool, toolArguments = {}) =>
    await (await connectAs(userId)).call(tool, toolArguments);
  return {
    ...server,
    ownerId: ownerSession.json().user.id as string,
    member,
    projectId,
    privateCardId,
    viewCardId,
    workCardId,
    createCardAs,
    shareCard,
    connectAs,
    callAs,
    listAs: async (userId, tool, toolArguments = {}) => (await callAs(userId, tool, toolArguments)) as unknown as Record<string, unknown>[],
  };
}

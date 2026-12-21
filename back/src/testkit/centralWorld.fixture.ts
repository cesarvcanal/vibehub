import { bootBoardServer, type BoardServer } from "./boardServer.fixture.js";
import { fakeDriverChild, type FakeDriverChild } from "./fakeDriverChild.js";
import { connectMcpClient } from "./mcpClient.js";

export interface CentralWorld extends BoardServer {
  projectId: string;
  alex: { id: string; cookie: string };
  blake: { id: string; cookie: string };
  centralId: string;
  workCardId: string;
  callTool(name: string, toolArguments?: Record<string, unknown>): Promise<Record<string, unknown>>;
  startCentralChat(): Promise<FakeDriverChild>;
  ensureCentralOf(cookie: string, projectId?: string): Promise<string>;
}

export async function createCentralWorld(): Promise<CentralWorld> {
  const server = await bootBoardServer();
  const registry = await import("../services/board/registry.js");
  const sdkManager = await import("../services/sdk/manager.js");
  const { createMcpServer } = await import("../mcp/server.js");
  const projectId = await server.createProject("shop");
  const alex = await server.addMember("alex");
  const blake = await server.addMember("blake");
  await server.shareProject(projectId, alex.id, "work");
  await server.shareProject(projectId, blake.id, "work");
  const ensureCentralOf = async (cookie: string, ofProjectId: string = projectId): Promise<string> =>
    (await server.app.inject({ method: "POST", url: `/api/projects/${ofProjectId}/central`, headers: { cookie } })).json().card.id as string;
  const centralId = await ensureCentralOf(alex.cookie);
  const workCard = await registry.createCard({ projectId, title: "work" }, {}, { ownerUserId: alex.id, actorUserId: alex.id });
  const { call } = await connectMcpClient(createMcpServer("card"));
  return {
    ...server,
    projectId,
    alex,
    blake,
    centralId,
    workCardId: workCard.id,
    callTool: call,
    ensureCentralOf,
    async startCentralChat() {
      const driver = fakeDriverChild();
      await registry.applyOpenTerminal(centralId);
      sdkManager.setDriverSpawnerForTesting(() => driver as never);
      sdkManager.ensureDriverSession({ cardId: centralId, label: "central", command: { file: "driver", args: [] } });
      return driver;
    },
  };
}

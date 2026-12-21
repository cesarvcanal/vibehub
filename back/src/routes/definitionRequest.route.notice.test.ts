import { describe, it, expect, vi, onTestFinished } from "vitest";
import { createDefinitionWorld, DEFINITION_OPTIONS, DEFINITION_QUESTION, type DefinitionWorld } from "../testkit/definitionWorld.fixture.js";

vi.setConfig({ testTimeout: 30_000, hookTimeout: 60_000 });

const CHOSEN = DEFINITION_OPTIONS[0]!;
const INSTRUCTION = "Keep the cents in the audit export";
const NOTICE_GROUP = "000000000000-group";
const INSTANCE_URL = "https://zapi.example.test/instances/INSTANCE-1/token/INSTANCE-SECRET";
const CLIENT_TOKEN = "CLIENT-SECRET";

type GatewayAnswer = (url: string, init: RequestInit) => Promise<Response>;

interface NoticeSent {
  url: string;
  clientToken: string | null;
  phone: string;
  message: string;
}

function stubGateway(answer: GatewayAnswer = async () => new Response("{}", { status: 200 })) {
  const gateway = vi.fn(answer);
  vi.stubGlobal("fetch", gateway);
  onTestFinished(() => { vi.unstubAllGlobals(); });
  return gateway;
}

function noticesSent(gateway: ReturnType<typeof stubGateway>): NoticeSent[] {
  return gateway.mock.calls.map(([url, init]) => ({
    url, clientToken: new Headers(init.headers).get("Client-Token"), ...(JSON.parse(init.body as string) as { phone: string; message: string }),
  }));
}

async function createWorldWithNotice(notice: { zapiInstanceUrl: string; zapiClientToken: string; phone: string } | null): Promise<DefinitionWorld> {
  const world = await createDefinitionWorld();
  const env = await import("../config/env.js");
  env.config.answeredNotice = notice;
  return world;
}

function createWorldWithNoticeOn(): Promise<DefinitionWorld> {
  return createWorldWithNotice({ zapiInstanceUrl: INSTANCE_URL, zapiClientToken: CLIENT_TOKEN, phone: NOTICE_GROUP });
}

async function collectWarnings(): Promise<string[]> {
  const { onLogLine } = await import("../utils/logger.js");
  const warnings: string[] = [];
  const stopListening = onLogLine("warn", (line) => warnings.push(JSON.stringify(line)));
  onTestFinished(stopListening);
  return warnings;
}

describe("o aviso de definição feita ao grupo do time", () => {
  it("quem decide responde e o grupo recebe um aviso com quem decidiu, a pergunta e o projeto", async () => {
    const world = await createWorldWithNoticeOn();
    const gateway = stubGateway();
    const sent = await world.sendRequest();
    await world.startWorkChat();

    await world.answerRequest(world.blake.cookie, sent.id, CHOSEN);

    await vi.waitFor(() => expect(gateway).toHaveBeenCalledTimes(1));
    expect(noticesSent(gateway)).toEqual([{
      url: `${INSTANCE_URL}/send-text`, clientToken: CLIENT_TOKEN, phone: NOTICE_GROUP,
      message: `Definição feita por blake: "${DEFINITION_QUESTION}" (projeto shop). Veja no VibeHub.`,
    }]);
  });

  it("o aviso não leva a resposta, a instrução nem as opções do pedido", async () => {
    const world = await createWorldWithNoticeOn();
    const gateway = stubGateway();
    const sent = await world.sendRequest();
    await world.startWorkChat();

    await world.answerRequest(world.blake.cookie, sent.id, { answer: CHOSEN, instruction: INSTRUCTION });

    await vi.waitFor(() => expect(gateway).toHaveBeenCalledTimes(1));
    const [notice] = noticesSent(gateway);
    expect(notice!.message).not.toContain(INSTRUCTION);
    for (const option of DEFINITION_OPTIONS) expect(notice!.message).not.toContain(option);
  });

  it("a pergunta longa entra no aviso cortada em 120 caracteres", async () => {
    const world = await createWorldWithNoticeOn();
    const gateway = stubGateway();
    const longQuestion = `Which rounding rule applies to ${"the monthly totals and ".repeat(8)}the yearly ones?`;
    const sent = await world.sendRequest({ question: longQuestion });
    await world.startWorkChat();

    await world.answerRequest(world.blake.cookie, sent.id, CHOSEN);

    await vi.waitFor(() => expect(gateway).toHaveBeenCalledTimes(1));
    const quotedQuestion = /"(.*)" \(projeto shop\)/s.exec(noticesSent(gateway)[0]!.message)![1]!;
    expect(quotedQuestion).toHaveLength(120);
    expect(quotedQuestion).toMatch(/^Which rounding rule applies to the monthly totals .*…$/);
  });

  it("sem a configuração do aviso na instalação, responder não chama a Z-API", async () => {
    const world = await createWorldWithNotice(null);
    const gateway = stubGateway();
    const sent = await world.sendRequest();
    await world.startWorkChat();

    const answered = await world.answerRequest(world.blake.cookie, sent.id, CHOSEN);

    expect(answered.statusCode).toBe(200);
    expect(gateway).not.toHaveBeenCalled();
  });

  it("a Z-API fora do ar não muda a resposta: ela é gravada, entra na conversa do card e a falha vai para o log sem a URL nem o token", async () => {
    const world = await createWorldWithNoticeOn();
    const warnings = await collectWarnings();
    const gateway = stubGateway(async (url) => { throw new Error(`connect ECONNREFUSED ${url}`); });
    const sent = await world.sendRequest();
    const workDriver = await world.startWorkChat();

    const answered = await world.answerRequest(world.blake.cookie, sent.id, CHOSEN);

    expect(answered.statusCode).toBe(200);
    expect(answered.json().request).toMatchObject({ state: "answered", answer: CHOSEN });
    expect(workDriver.stdin.written.filter((line) => line.includes(CHOSEN))).toHaveLength(1);
    await vi.waitFor(() => expect(warnings.filter((line) => line.includes(sent.id))).toHaveLength(1));
    expect(gateway).toHaveBeenCalledTimes(1);
    expect(warnings.join("\n")).not.toMatch(/INSTANCE-SECRET|CLIENT-SECRET|zapi\.example/);
  });

  it("a Z-API que nunca responde não segura a resposta nem a entrega dela à conversa do card", async () => {
    const world = await createWorldWithNoticeOn();
    const gateway = stubGateway(() => new Promise<Response>(() => undefined));
    const sent = await world.sendRequest();
    const workDriver = await world.startWorkChat();

    const answered = await world.answerRequest(world.blake.cookie, sent.id, CHOSEN);

    expect(answered.statusCode).toBe(200);
    expect(workDriver.stdin.written.filter((line) => line.includes(CHOSEN))).toHaveLength(1);
    expect((await world.requestsOfProject(world.blake.cookie)).requests[0]).toMatchObject({ state: "answered", deliveredAt: expect.any(Number) });
    expect(gateway).toHaveBeenCalledTimes(1);
  });

  it("um pedido respondido avisa uma vez só, mesmo com a resposta reenviada e a entrega à conversa repetida", async () => {
    const world = await createWorldWithNoticeOn();
    const gateway = stubGateway();
    const sent = await world.sendRequest();
    const workDriver = await world.startWorkChat();
    await world.answerRequest(world.blake.cookie, sent.id, CHOSEN);

    const answeredAgain = await world.postAnswer(world.blake.cookie, sent.id, CHOSEN);
    const deliveredAgain = await world.app.inject({
      method: "POST", url: `/api/cards/${world.workCardId}/definition-requests/${sent.id}/deliver`, headers: { cookie: world.alex.cookie },
    });
    const deliveredOnceMore = await world.app.inject({
      method: "POST", url: `/api/cards/${world.workCardId}/definition-requests/${sent.id}/deliver`, headers: { cookie: world.alex.cookie },
    });

    expect([answeredAgain.statusCode, deliveredAgain.statusCode, deliveredOnceMore.statusCode]).toEqual([200, 200, 200]);
    expect(workDriver.stdin.written.filter((line) => line.includes(CHOSEN))).toHaveLength(1);
    expect(gateway).toHaveBeenCalledTimes(1);
  });

  it("a pendência da própria central respondida não avisa o grupo", async () => {
    const world = await createWorldWithNoticeOn();
    const gateway = stubGateway();
    await world.startCentralChat();
    const created = await world.callTool("vibehub_central_pendency_create", { card: world.centralId, question: "Own pendency?", blocks: "A task" });
    const pendencyId = (created.pendency as { id: string }).id;

    const answered = await world.app.inject({
      method: "POST", url: `/api/cards/${world.centralId}/central/pendencies/${pendencyId}/answer`, headers: { cookie: world.alex.cookie },
      payload: { answer: "Yes" },
    });

    expect(answered.statusCode).toBe(200);
    expect(gateway).not.toHaveBeenCalled();
  });
});

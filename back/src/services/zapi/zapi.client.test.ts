import { describe, it, expect, vi, onTestFinished } from "vitest";
import { zapiClient } from "./zapi.client.js";

const INSTANCE_URL = "https://zapi.example.test/instances/INSTANCE-1/token/INSTANCE-SECRET";
const TEXT_MESSAGE = { instanceUrl: INSTANCE_URL, clientToken: "CLIENT-SECRET", phone: "000000000000-group", message: "hello", timeoutMs: 1_000 };

function stubFetch(answer: (url: string, init: RequestInit) => Promise<Response>) {
  const fetchStub = vi.fn(answer);
  vi.stubGlobal("fetch", fetchStub);
  onTestFinished(() => { vi.unstubAllGlobals(); });
  return fetchStub;
}

describe("o envio de texto pela Z-API", () => {
  it("posta em <instância>/send-text o destino e a mensagem em JSON, com o Client-Token no cabeçalho", async () => {
    const fetchStub = stubFetch(async () => new Response(JSON.stringify({ messageId: "1" }), { status: 200 }));

    await zapiClient.sendText(TEXT_MESSAGE);

    expect(fetchStub).toHaveBeenCalledTimes(1);
    const [url, init] = fetchStub.mock.calls[0]!;
    expect(url).toBe(`${INSTANCE_URL}/send-text`);
    expect(init.method).toBe("POST");
    expect(new Headers(init.headers).get("Client-Token")).toBe("CLIENT-SECRET");
    expect(new Headers(init.headers).get("Content-Type")).toBe("application/json");
    expect(JSON.parse(init.body as string)).toEqual({ phone: "000000000000-group", message: "hello" });
  });

  it("a Z-API que recusa a mensagem vira erro com o status, sem a URL nem o token", async () => {
    stubFetch(async () => new Response("unauthorized", { status: 401 }));

    const refusal = await zapiClient.sendText(TEXT_MESSAGE).catch((error: unknown) => error as Error);

    expect(refusal).toBeInstanceOf(Error);
    expect((refusal as Error).message).toContain("401");
    expect((refusal as Error).message).not.toMatch(/INSTANCE-SECRET|CLIENT-SECRET|zapi\.example/);
  });

  it("a Z-API que não responde dentro do prazo é abandonada, e o erro não leva a URL nem o token", async () => {
    stubFetch((url, init) => new Promise((_answer, fail) => {
      init.signal!.addEventListener("abort", () => fail(new Error(`request to ${url} aborted: ${(init.signal!.reason as Error).name}`)));
    }));

    const abandoned = await zapiClient.sendText({ ...TEXT_MESSAGE, timeoutMs: 20 }).catch((error: unknown) => error as Error);

    expect(abandoned).toBeInstanceOf(Error);
    expect((abandoned as Error).message).not.toMatch(/INSTANCE-SECRET|CLIENT-SECRET|zapi\.example/);
  });
});

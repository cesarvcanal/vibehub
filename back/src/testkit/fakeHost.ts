import { vi } from "vitest";

export type FakeRunScript = (script: string) => Promise<{ stdout: string; stderr: string }>;

export type FakePipeCommand = (line: string) => { file: string; args: string[] };

const runLineInBash: FakePipeCommand = (line) => ({ file: "bash", args: ["-c", line] });

export function mockHostExecutor(runScript: FakeRunScript, pipeCommand: FakePipeCommand = runLineInBash): void {
  vi.doMock("../runtime/host.js", async () => {
    const actual = await vi.importActual<typeof import("../runtime/host.js")>("../runtime/host.js");
    return { ...actual, hostExecutor: () => ({ kind: "local", label: "test", runScript, ptyCommand: vi.fn(), pipeCommand }) };
  });
}

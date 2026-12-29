import { describe, expect, it } from "vitest";
import type { SdkRow } from "@/features/board/lib/sdkChat";
import type { SlashCommandInfo } from "@/features/board/lib/slashMenu";
import { commandStatusRule, type CommandStatus } from "./commandStatus.rule";

const CATALOG: SlashCommandInfo[] = [{ name: "compact", source: "command" }];
const sentRow = (id: string, text: string): SdkRow => ({ kind: "user", id, text, state: "sent" });
const absorbedRow = (id: string, text: string): SdkRow => ({ kind: "user", id, text, state: "sent", absorbed: true });

describe("listSentCommands", () => {
  it.each<[string, SdkRow[], boolean, CommandStatus]>([
    ["o comando que abriu o turno em andamento está executando",
      [sentRow("c", "/compact")], true, "running"],
    ["mensagem encaixada depois não encerra o comando que abriu o turno",
      [sentRow("c", "/compact"), absorbedRow("u2", "e mergeia")], true, "running"],
    ["comando encaixado num turno em andamento está aguardando",
      [sentRow("u1", "corrija"), absorbedRow("c", "/compact")], true, "waiting"],
    ["comando encaixado continua aguardando quando outra mensagem entra no turno",
      [sentRow("u1", "corrija"), absorbedRow("c", "/compact"), absorbedRow("u2", "e mergeia")], true, "waiting"],
    ["mensagem que não chegou ao servidor não encerra o comando em execução",
      [sentRow("c", "/compact"), { kind: "user", id: "u2", text: "e mergeia", state: "undelivered" }], true, "running"],
    ["comando de um turno anterior está executado",
      [sentRow("c", "/compact"), sentRow("u2", "segue")], true, "done"],
    ["comando encaixado num turno anterior está executado",
      [sentRow("u1", "corrija"), absorbedRow("c", "/compact"), sentRow("u2", "segue")], true, "done"],
    ["sem turno em andamento, está executado",
      [sentRow("c", "/compact")], false, "done"],
  ])("%s", (_name, rows, turnRunning, status) => {
    expect(commandStatusRule.listSentCommands(rows, CATALOG, turnRunning).get("c")).toEqual({ name: "compact", args: "", source: "command", status });
  });

  it("mensagem comum e comando editado ficam de fora", () => {
    const rows: SdkRow[] = [sentRow("u1", "roda o /compact"), { kind: "user", id: "c", text: "/compact", state: "sent", edited: true }];
    expect(commandStatusRule.listSentCommands(rows, CATALOG, true).size).toBe(0);
  });
});

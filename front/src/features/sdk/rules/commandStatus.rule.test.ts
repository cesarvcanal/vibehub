import { describe, expect, it } from "vitest";
import type { SdkRow } from "@/features/board/lib/sdkChat";
import type { SlashCommandInfo } from "@/features/board/lib/slashMenu";
import { commandStatusRule, type CommandStatus } from "./commandStatus.rule";
import { heldCommandRule, NO_HELD_COMMANDS, type HeldCommands } from "./heldCommand.rule";

const CATALOG: SlashCommandInfo[] = [{ name: "compact", source: "command" }];
const sentRow = (id: string, text: string): SdkRow => ({ kind: "user", id, text, state: "sent" });
const absorbedRow = (id: string, text: string): SdkRow => ({ kind: "user", id, text, state: "sent", absorbed: true });

const holdingCommand = heldCommandRule.holdCommand(NO_HELD_COMMANDS, "c");
const runningHeldCommand = heldCommandRule.startNextCommand(holdingCommand);

describe("listSentCommands", () => {
  it.each<[string, SdkRow[], boolean, CommandStatus, HeldCommands?]>([
    ["o comando que abriu o turno em andamento está executando",
      [sentRow("c", "/compact")], true, "running"],
    ["mensagem encaixada depois não encerra o comando que abriu o turno",
      [sentRow("c", "/compact"), absorbedRow("u2", "e mergeia")], true, "running"],
    ["comando encaixado num turno em andamento está aguardando",
      [sentRow("u1", "corrija"), absorbedRow("c", "/compact")], true, "waiting", holdingCommand],
    ["comando encaixado continua aguardando quando outra mensagem entra no turno",
      [sentRow("u1", "corrija"), absorbedRow("c", "/compact"), absorbedRow("u2", "e mergeia")], true, "waiting", holdingCommand],
    ["mensagem que não chegou ao servidor não encerra o comando em execução",
      [sentRow("c", "/compact"), { kind: "user", id: "u2", text: "e mergeia", state: "undelivered" }], true, "running"],
    ["comando de um turno anterior está executado",
      [sentRow("c", "/compact"), sentRow("u2", "segue")], true, "done"],
    ["comando encaixado num turno anterior está executado",
      [sentRow("u1", "corrija"), absorbedRow("c", "/compact"), sentRow("u2", "segue")], true, "done"],
    ["comando que entrou como texto comum no turno em andamento executa com ele",
      [sentRow("u1", "corrija"), absorbedRow("c", "/compact")], true, "running", heldCommandRule.joinTurn(NO_HELD_COMMANDS, "c")],
    ["comando que entrou como texto no turno de um comando guardado executa com ele",
      [sentRow("u1", "corrija"), absorbedRow("c2", "/compact"), absorbedRow("c", "/compact")], true, "running", heldCommandRule.joinTurn({ ...NO_HELD_COMMANDS, runningId: "c2" }, "c")],
    ["comando que entrou como texto num turno já fechado não volta a executar num turno que o Claude Code abre sozinho",
      [sentRow("u1", "corrija"), absorbedRow("c", "/compact")], true, "done", heldCommandRule.startNextCommand(heldCommandRule.joinTurn(NO_HELD_COMMANDS, "c"))],
    ["comando guardado que chegou a vez está executando, mesmo com uma mensagem nova já enviada",
      [sentRow("u1", "corrija"), absorbedRow("c", "/compact"), sentRow("u2", "segue")], false, "running", runningHeldCommand],
    ["comando guardado que já rodou segue executado enquanto o próximo guardado roda",
      [sentRow("u1", "corrija"), absorbedRow("c", "/compact"), absorbedRow("c2", "/compact")], true, "done", { ...NO_HELD_COMMANDS, runningId: "c2" }],
    ["comando que entrou como texto num turno já fechado segue executado enquanto um guardado roda",
      [sentRow("u1", "corrija"), absorbedRow("c2", "/compact"), absorbedRow("c", "/compact")], true, "done", { ...NO_HELD_COMMANDS, runningId: "c2" }],
    ["comando que abriu um turno já fechado segue executado enquanto um guardado roda",
      [sentRow("c", "/compact"), absorbedRow("c2", "/compact")], true, "done", { ...NO_HELD_COMMANDS, runningId: "c2" }],
    ["comando enviado enquanto um guardado roda não aparece como executado",
      [sentRow("u1", "corrija"), absorbedRow("c2", "/compact"), sentRow("c", "/compact")], true, "running", { ...NO_HELD_COMMANDS, runningId: "c2" }],
    ["comando guardado que já rodou está executado",
      [sentRow("u1", "corrija"), absorbedRow("c", "/compact")], false, "done", heldCommandRule.startNextCommand(runningHeldCommand)],
    ["sem turno em andamento, está executado",
      [sentRow("c", "/compact")], false, "done"],
  ])("%s", (_name, rows, turnRunning, status, heldCommands = NO_HELD_COMMANDS) => {
    expect(commandStatusRule.listSentCommands({ rows, commands: CATALOG, heldCommands }, turnRunning).get("c")).toEqual({ name: "compact", args: "", source: "command", status });
  });

  it("mensagem comum e comando editado ficam de fora", () => {
    const rows: SdkRow[] = [sentRow("u1", "roda o /compact"), { kind: "user", id: "c", text: "/compact", state: "sent", edited: true }];
    expect(commandStatusRule.listSentCommands({ rows, commands: CATALOG, heldCommands: NO_HELD_COMMANDS }, true).size).toBe(0);
  });
});

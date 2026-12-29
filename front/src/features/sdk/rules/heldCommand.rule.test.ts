import { describe, expect, it } from "vitest";
import { heldCommandRule, NO_HELD_COMMANDS } from "./heldCommand.rule";

describe("heldCommandRule", () => {
  it("cada fim de turno passa a vez a um comando guardado, na ordem em que foram enviados", () => {
    const bothHeld = heldCommandRule.holdCommand(heldCommandRule.holdCommand(NO_HELD_COMMANDS, "c1"), "c2");
    const firstRunning = heldCommandRule.startNextCommand(bothHeld);
    const secondRunning = heldCommandRule.startNextCommand(firstRunning);
    expect(firstRunning).toEqual({ ...NO_HELD_COMMANDS, waitingIds: ["c2"], runningId: "c1" });
    expect(secondRunning).toEqual({ ...NO_HELD_COMMANDS, runningId: "c2" });
    expect(heldCommandRule.startNextCommand(secondRunning)).toEqual(NO_HELD_COMMANDS);
  });
});

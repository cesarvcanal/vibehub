import { opensTurn, type SdkRow } from "@/features/board/lib/sdkChat";
import { invokedCommand, type InvokedCommand, type SlashCommandInfo } from "@/features/board/lib/slashMenu";

export type CommandStatus = "waiting" | "running" | "done";
export type SentCommand = InvokedCommand & { status: CommandStatus };

export const commandStatusRule = {
  listSentCommands(rows: readonly SdkRow[], catalog: readonly SlashCommandInfo[], turnRunning: boolean): Map<string, SentCommand> {
    const standingRows = rows.filter((row) => row.kind === "user")
      .filter((row) => row.edited !== true && row.state !== "undelivered");
    const turnStartIndex = standingRows.findLastIndex(opensTurn);
    const readStatus = (index: number): CommandStatus => {
      if (!turnRunning || index < turnStartIndex) return "done";
      return index === turnStartIndex ? "running" : "waiting";
    };
    return new Map(standingRows.flatMap((row, index): [string, SentCommand][] => {
      const command = invokedCommand(row.text, catalog);
      return command ? [[row.id, { ...command, status: readStatus(index) }]] : [];
    }));
  },
};

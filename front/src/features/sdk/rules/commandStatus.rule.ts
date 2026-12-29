import { opensTurn, type SdkChatState } from "@/features/board/lib/sdkChat";
import { invokedCommand, type InvokedCommand } from "@/features/board/lib/slashMenu";

export type CommandStatus = "waiting" | "running" | "done";
export type SentCommand = InvokedCommand & { status: CommandStatus };
type SentCommandsSource = Pick<SdkChatState, "rows" | "commands" | "heldCommands">;

export const commandStatusRule = {
  listSentCommands({ rows, commands, heldCommands }: SentCommandsSource, turnRunning: boolean): Map<string, SentCommand> {
    const standingRows = rows.filter((row) => row.kind === "user").filter((row) => row.edited !== true);
    const turnStartIndex = standingRows.findLastIndex(opensTurn);
    const heldCommandOwnsTurn = standingRows.findIndex((row) => row.id === heldCommands.runningId) > turnStartIndex;
    const messageOwnsTurn = turnRunning && !heldCommandOwnsTurn;
    const turnOwnerId = messageOwnsTurn ? standingRows[turnStartIndex]?.id : undefined;
    const runningIds = [turnOwnerId, heldCommands.runningId, ...heldCommands.joinedTurnIds];
    const readStatus = (rowId: string): CommandStatus => {
      if (heldCommands.waitingIds.includes(rowId)) return "waiting";
      return runningIds.includes(rowId) ? "running" : "done";
    };
    return new Map(standingRows.flatMap((row): [string, SentCommand][] => {
      const command = invokedCommand(row.text, commands);
      return command ? [[row.id, { ...command, status: readStatus(row.id) }]] : [];
    }));
  },
};

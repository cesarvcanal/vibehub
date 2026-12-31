export interface HeldCommands {
  waitingIds: readonly string[];
  runningId: string | null;
  joinedTurnIds: readonly string[];
}

export const NO_HELD_COMMANDS: HeldCommands = { waitingIds: [], runningId: null, joinedTurnIds: [] };

export const heldCommandRule = {
  holdCommand(heldCommands: HeldCommands, rowId: string): HeldCommands {
    return { ...heldCommands, waitingIds: [...heldCommands.waitingIds, rowId] };
  },

  joinTurn(heldCommands: HeldCommands, rowId: string): HeldCommands {
    return { ...heldCommands, joinedTurnIds: [...heldCommands.joinedTurnIds, rowId] };
  },

  startNextCommand(heldCommands: HeldCommands): HeldCommands {
    const [nextId, ...waitingIds] = heldCommands.waitingIds;
    return nextId === undefined ? NO_HELD_COMMANDS : { waitingIds, runningId: nextId, joinedTurnIds: [] };
  },
};

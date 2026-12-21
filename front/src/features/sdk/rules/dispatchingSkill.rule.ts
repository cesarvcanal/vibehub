import { opensTurn, type SdkRow } from "@/features/board/lib/sdkChat";
import { readSkillName } from "@/features/sdk/lib/skillName";

export const dispatchingSkillRule = {
  findDispatchingSkill(rows: readonly SdkRow[], agentRowId: string): string | undefined {
    const lastSkillByCaller = new Map<string | undefined, string | undefined>();
    for (const row of rows) {
      if (opensTurn(row)) lastSkillByCaller.clear();
      if (row.kind !== "tool") continue;
      if (row.id === agentRowId) return lastSkillByCaller.get(row.parent);
      const isUnrefusedSkillCall = row.name === "Skill" && row.result?.isError !== true;
      if (isUnrefusedSkillCall) lastSkillByCaller.set(row.parent, readSkillName(row.input));
    }
    return undefined;
  },
};

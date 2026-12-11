import * as React from "react";
import { FleetRow, SdkDetailContext } from "@/features/board/components/SdkDetail";
import { toolHeadline, type CommandAgent } from "@/features/board/lib/sdkChat";
import { useNow, usePageVisible } from "@/lib/useNow";

export function CommandAgentRow({ agent }: { agent: CommandAgent }) {
  const { open } = React.useContext(SdkDetailContext);
  const now = useNow(usePageVisible());
  const currentStep = agent.currentTool ? toolHeadline(agent.currentTool.name, agent.currentTool.input).title : "";
  return (
    <FleetRow
      testId="sdk-command-agent"
      status="running"
      name={agent.description}
      now={currentStep}
      actions={agent.toolCount}
      durationMs={Math.max(0, now - agent.startedAt)}
      onClick={() => open({ kind: "agent", id: agent.agentId })}
    />
  );
}

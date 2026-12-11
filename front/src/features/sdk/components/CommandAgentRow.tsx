import * as React from "react";
import { AGENT_POLL_MS, FleetRow, SdkDetailContext } from "@/features/board/components/SdkDetail";
import { toolHeadline, type CommandAgent } from "@/features/board/lib/sdkChat";
import { useDetail, type AgentTimelineData } from "@/features/board/lib/sdkDetail";
import { useNow, usePageVisible } from "@/lib/useNow";

export function CommandAgentRow({ agent }: { agent: CommandAgent }) {
  const { open } = React.useContext(SdkDetailContext);
  const visible = usePageVisible();
  const now = useNow(visible);
  const { data } = useDetail<AgentTimelineData>("agent", { id: agent.agentId }, agent.agentId, visible ? AGENT_POLL_MS : undefined);
  const timeline = data?.found ? data : null;
  const lastTool = timeline?.items.findLast((item) => item.kind === "tool");
  const currentStep = lastTool?.kind === "tool" ? toolHeadline(lastTool.name, lastTool.input).title : "";
  return (
    <FleetRow
      testId="sdk-command-agent"
      status="running"
      name={agent.description}
      now={currentStep}
      actions={timeline?.toolCount}
      durationMs={agent.startedAt === undefined ? undefined : Math.max(0, now - agent.startedAt)}
      onClick={() => open({ kind: "agent", id: agent.agentId })}
    />
  );
}

import type { DefinitionRequest } from "@/api/types";
import { CentralPendencyAnswerForm } from "@/features/central/components/CentralPendencyAnswerForm.component";
import { CentralPendencyOptions } from "@/features/central/components/CentralPendencyOptions.component";
import type { PendencyReplyControls } from "@/features/central/types/pendencyReply.types";

export function DefinitionRequestReply({
  request, replyControls,
}: { request: Pick<DefinitionRequest, "question" | "options" | "recommendedOption">; replyControls: PendencyReplyControls }) {
  if (request.options === undefined) return <CentralPendencyAnswerForm {...replyControls} />;
  return (
    <CentralPendencyOptions question={request.question} options={request.options} recommendedOption={request.recommendedOption} {...replyControls} />
  );
}

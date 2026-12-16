import type { FindingDecision } from "@/api/types";
import type { Translate } from "@/i18n";
import type { DecisionChoice } from "@/features/review/types/decisionChoice";

const DECISION_TEXT_KEYS: Record<FindingDecision, { title: string; desc: string }> = {
  block: { title: "review.choice.block.title", desc: "review.choice.block.desc" },
  keep: { title: "review.choice.keep.title", desc: "review.choice.keep.desc" },
  accept_risk: { title: "review.choice.accept_risk.title", desc: "review.choice.accept_risk.desc" },
  drop: { title: "review.choice.drop.title", desc: "review.choice.drop.desc" },
};

export const decisionChoiceTextMapper = {
  decisionChoiceTitle(choice: DecisionChoice, t: Translate): string {
    if (choice.kind === "comment") return t("review.choice.comment.title");
    const title = choice.kind === "answer" ? choice.answer : t(DECISION_TEXT_KEYS[choice.decision].title);
    return choice.recommended ? `${title} ${t("review.choice.recommended")}` : title;
  },

  decisionChoiceDescription(choice: DecisionChoice, t: Translate): string {
    if (choice.kind === "comment") return t("review.choice.comment.desc");
    if (choice.kind === "answer") return t("review.choice.answer.desc");
    return t(DECISION_TEXT_KEYS[choice.decision].desc);
  },
};

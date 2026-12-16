import type { AnalysisFinding, Finding } from "@/api/types";
import type { Translate } from "@/i18n";
import type { DecisionChoice, DecisionChoiceKey, SuggestionChoice } from "@/features/review/types/decisionChoice";

const CHOICE_TEXT_KEYS: Record<DecisionChoiceKey, { title: string; desc: string }> = {
  fix: { title: "review.choice.fix.title", desc: "review.choice.fix.desc" },
  leave: { title: "review.choice.leave.title", desc: "review.choice.leave.desc" },
  keep: { title: "review.choice.keep.title", desc: "review.choice.keep.desc" },
  accept_risk: { title: "review.choice.accept_risk.title", desc: "review.choice.accept_risk.desc" },
  drop: { title: "review.choice.drop.title", desc: "review.choice.drop.desc" },
};

export const decisionChoiceTextMapper = {
  decisionChoiceTitle(choice: DecisionChoice | SuggestionChoice, t: Translate): string {
    if ("kind" in choice && choice.kind === "comment") return t("review.choice.comment.title");
    const title = "kind" in choice && choice.kind === "answer" ? choice.answer : t(CHOICE_TEXT_KEYS[choice.key].title);
    return choice.recommended ? `${title} ${t("review.choice.recommended")}` : title;
  },

  decisionChoiceDescription(choice: DecisionChoice | SuggestionChoice, t: Translate): string {
    if (!("kind" in choice)) return t(CHOICE_TEXT_KEYS[choice.key].desc);
    if (choice.kind === "comment") return t("review.choice.comment.desc");
    if (choice.kind === "answer") return t("review.choice.answer.desc");
    return t(CHOICE_TEXT_KEYS[choice.key].desc);
  },

  fixLabel(status: AnalysisFinding["status"], t: Translate): string {
    switch (status) {
      case "open":
        return t("review.finding.whatAiDoes");
      case "fixed":
        return t("review.finding.whatAiFixed");
      case "decided":
        return t("review.finding.proposedFix");
    }
  },

  recommendationLine(recommendation: NonNullable<Finding["recommendation"]>, t: Translate): string {
    const choice = t(CHOICE_TEXT_KEYS[recommendation.choice].title);
    return t("review.finding.recommendation", { choice, reason: recommendation.reason });
  },
};

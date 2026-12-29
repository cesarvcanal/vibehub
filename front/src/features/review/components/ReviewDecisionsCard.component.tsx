import * as React from "react";
import { useMutation } from "@tanstack/react-query";
import { ChevronRight, CircleHelp } from "lucide-react";
import { toast } from "sonner";
import type { Review } from "@/api/types";
import { ChoiceOption } from "@/components/ChoiceOption";
import { Button } from "@/components/ui/button";
import { reviewActions } from "@/features/board/lib/review";
import { reviewApi } from "@/features/review/api";
import { FindingScopeBadge } from "@/features/review/components/FindingScopeBadge.component";
import { chatDecisionsRule } from "@/features/review/rules/chatDecisions.rule";
import { DECISION_ANSWER_MAX_CHARS, decisionChoicesRule } from "@/features/review/rules/decisionChoices.rule";
import { decisionChoiceTextMapper } from "@/features/review/mappers/decisionChoiceText.mapper";
import type { ChatAnswers, ChatDecision } from "@/features/review/types/chatDecision";
import type { DecisionChoice, SuggestionChoice } from "@/features/review/types/decisionChoice";
import { useT } from "@/i18n";
import { apiErrorMessage } from "@/lib/apiError";
import { useAuth } from "@/providers/auth";

const isConflict = (error: unknown): boolean => (error as { response?: { status?: number } } | null)?.response?.status === 409;

async function sendChatAnswers(reviewId: string, answers: ChatAnswers): Promise<{ review?: Review; stale: boolean }> {
  const requests = [
    ...(answers.apply.length + answers.skip.length > 0
      ? [() => reviewApi.chooseSuggestions(reviewId, { apply: answers.apply, skip: answers.skip })]
      : []),
    ...answers.decisions.map((body) => () => reviewApi.decide(reviewId, body)),
  ];
  const outcome: { review?: Review; stale: boolean } = { stale: false };
  for (const send of requests) {
    try {
      outcome.review = (await send()).review;
    } catch (error) {
      if (!isConflict(error)) throw error;
      outcome.stale = true;
    }
  }
  return outcome;
}

export function ReviewDecisionsCard({ review, onReviewChanged, onReread }: {
  review: Review;
  onReviewChanged: (review: Review) => void;
  onReread: () => void;
}) {
  const t = useT();
  const { user, isOwner } = useAuth();
  const actions = reviewActions(review, user ? { id: user.id, isOwner } : null);
  const { batch, total } = chatDecisionsRule.listChatDecisions(review);
  const [picks, setPicks] = React.useState<Record<string, string>>({});
  const [comments, setComments] = React.useState<Record<string, string>>({});
  const [expanded, setExpanded] = React.useState(true);
  const canAnswer = (item: ChatDecision): boolean => (item.kind === "decision" ? actions.decide : actions.request);
  const answerable = batch.filter(canAnswer);
  const answers = chatDecisionsRule.readChatAnswers(answerable, picks, comments);
  const answerCount = answers.decisions.length + answers.apply.length + answers.skip.length;

  const send = useMutation({
    mutationFn: () => sendChatAnswers(review.id, answers),
    onSuccess: (outcome) => {
      if (outcome.review) onReviewChanged(outcome.review);
      if (outcome.stale) onReread();
    },
    onError: (error) => {
      toast.error(apiErrorMessage(error));
      onReread();
    },
  });

  if (batch.length === 0) return null;
  const pick = (findingId: string, key: string) => setPicks((previous) => ({ ...previous, [findingId]: key }));

  return (
    <div
      data-testid="review-decisions"
      className="mt-1.5 flex max-h-[45vh] flex-col gap-2 overflow-y-auto rounded-md border border-sky-500/40 bg-sky-500/10 px-3 py-2 text-xs"
    >
      <button
        type="button"
        aria-expanded={expanded}
        onClick={() => setExpanded((previous) => !previous)}
        className="flex items-center gap-1.5 text-left font-medium text-sky-500 hover:text-sky-400"
      >
        <ChevronRight className={`h-3.5 w-3.5 shrink-0 transition-transform ${expanded ? "rotate-90" : ""}`} aria-hidden="true" />
        <CircleHelp className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
        <span className="min-w-0 flex-1">{t("review.chat.title", { n: review.prNumber })}</span>
        {total > batch.length ? (
          <span className="shrink-0 font-normal tabular-nums text-muted-foreground">{t("review.chat.progress", { shown: batch.length, total })}</span>
        ) : null}
      </button>
      {expanded ? batch.map((item) => (
        <ChatDecisionQuestion
          key={item.finding.id}
          item={item}
          canAnswer={canAnswer(item)}
          picked={picks[item.finding.id]}
          comment={comments[item.finding.id] ?? ""}
          onPick={(key) => pick(item.finding.id, key)}
          onComment={(text) => setComments((previous) => ({ ...previous, [item.finding.id]: text }))}
        />
      )) : null}
      {expanded && answerable.length > 0 ? (
        <div className="sticky -bottom-2 -mx-3 -mb-2 border-t border-sky-500/30 bg-background/95 px-3 py-2 backdrop-blur">
          <Button
            type="button"
            size="sm"
            className="h-7 text-xs"
            disabled={answerCount === 0 || send.isPending}
            onClick={() => send.mutate()}
          >
            {t("review.chat.send", { n: answerCount })}
          </Button>
        </div>
      ) : null}
    </div>
  );
}

function ChatDecisionQuestion({ item, canAnswer, picked, comment, onPick, onComment }: {
  item: ChatDecision;
  canAnswer: boolean;
  picked: string | undefined;
  comment: string;
  onPick: (key: string) => void;
  onComment: (text: string) => void;
}) {
  const t = useT();
  const { finding } = item;
  const returnReason = decisionChoicesRule.readReturnReason(finding);
  const choices: (DecisionChoice | SuggestionChoice)[] = item.choices;
  const options = choices.map((choice) => ({
    key: choice.key,
    label: decisionChoiceTextMapper.decisionChoiceTitle(choice, t),
    isComment: "kind" in choice && choice.kind === "comment",
  }));
  const hasLongAnswers = item.kind === "decision" && item.choices.some((choice) => choice.kind === "answer");
  const commentPicked = options.some((option) => option.isComment && option.key === picked);

  return (
    <section role="group" aria-label={finding.title} className="flex flex-col gap-2 border-t border-sky-500/20 pt-2.5 first-of-type:border-t-0 first-of-type:pt-0">
      <div className="flex flex-wrap items-center gap-1.5">
        <span className="text-[11px] text-sky-500/80">{t(`review.severity.${finding.severity}`)}</span>
        {finding.scope ? <FindingScopeBadge scope={finding.scope} /> : null}
      </div>
      <div className="break-words text-sm font-medium leading-snug text-foreground">{finding.title}</div>
      {finding.problem ? (
        <div className="space-y-0.5">
          <div className="text-[11px] text-muted-foreground">{t("review.finding.whatHappens")}</div>
          <p className="whitespace-pre-line break-words leading-relaxed text-foreground/90">{finding.problem}</p>
        </div>
      ) : null}
      {returnReason ? (
        <div className="space-y-0.5">
          <div className="text-[11px] text-muted-foreground">{t("review.finding.askedAgain")}</div>
          <p className="whitespace-pre-line break-words leading-relaxed text-foreground/90">{returnReason}</p>
        </div>
      ) : null}
      {finding.fix ? (
        <div className="space-y-0.5 border-l-2 border-sky-500/50 pl-2.5">
          <div className="text-[11px] text-sky-500/90">{t("review.finding.whatAiDoes")}</div>
          <p className="whitespace-pre-line break-words leading-relaxed text-foreground">{finding.fix}</p>
        </div>
      ) : null}
      {finding.recommendation ? (
        <p className="break-words leading-relaxed text-muted-foreground">{decisionChoiceTextMapper.recommendationLine(finding.recommendation, t)}</p>
      ) : null}
      {canAnswer ? (
        <div className={hasLongAnswers ? "flex flex-col gap-1.5" : "flex flex-wrap gap-1.5"}>
          {options.map((option) => (
            <ChoiceOption
              key={option.key}
              type="button"
              label={option.label}
              stacked={hasLongAnswers}
              selected={picked === option.key}
              onClick={() => onPick(option.key)}
            />
          ))}
        </div>
      ) : (
        <>
          <ul className="list-disc space-y-0.5 pl-4 text-muted-foreground">
            {options.filter((option) => !option.isComment).map((option) => <li key={option.key} className="break-words">{option.label}</li>)}
          </ul>
          <p className="text-muted-foreground/80">{t(item.kind === "decision" ? "review.chat.reviewerDecides" : "review.chat.rolesDecide")}</p>
        </>
      )}
      {canAnswer && commentPicked ? (
        <textarea
          aria-label={t("review.choice.comment.label")}
          value={comment}
          onChange={(event) => onComment(event.target.value)}
          maxLength={DECISION_ANSWER_MAX_CHARS}
          rows={2}
          className="max-h-40 min-h-7 resize-none rounded-md border border-border/70 bg-background/80 px-2 py-1.5 text-xs leading-snug outline-none [field-sizing:content] placeholder:text-muted-foreground/60 focus:border-sky-500/60"
        />
      ) : null}
    </section>
  );
}

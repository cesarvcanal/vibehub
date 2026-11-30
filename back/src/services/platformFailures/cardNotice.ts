import { logger } from "../../utils/logger.js";
import * as registry from "../board/registry.js";
import { PLATFORM_FAILURE_LOG_MARK } from "./backendError.js";
import { listActivePlatformFailuresOfCard, onPlatformFailureChange, type PlatformFailureChange } from "./platformFailures.js";
import type { PlatformFailure } from "./types.js";

export interface PlatformFailureNotice {
  id: string;
  source: PlatformFailure["source"];
  status: PlatformFailure["status"];
  explanation?: string;
  occurrences: number;
  firstSeenAt: number;
  lastSeenAt: number;
  details?: Pick<PlatformFailure, "symptom" | "component" | "evidence" | "reproduction" | "hypothesis" | "narrative" | "narrativeUnavailable" | "investigationReport" | "previousInvestigationReport">;
  ongoingInvestigationCard?: { id: string; projectId: string };
}

export type CardFailureNoticeFrame =
  | { type: "platform_failures"; notices: PlatformFailureNotice[] }
  | { type: "platform_failure"; notice: PlatformFailureNotice };

async function readOngoingInvestigationCard(failure: PlatformFailure): Promise<PlatformFailureNotice["ongoingInvestigationCard"]> {
  if (failure.status !== "investigating" || !failure.investigationCardId) return undefined;
  const investigationCard = await registry.getCard(failure.investigationCardId);
  if (!investigationCard || investigationCard.column === "done") return undefined;
  return { id: investigationCard.id, projectId: investigationCard.projectId };
}

export async function buildCardFailureNotice(failure: PlatformFailure, cardId: string, viewerIsOwner: boolean): Promise<PlatformFailureNotice> {
  const canSeeDetails = viewerIsOwner || failure.originCardId === cardId;
  const ongoingInvestigationCard = viewerIsOwner ? await readOngoingInvestigationCard(failure) : undefined;
  return {
    id: failure.id,
    source: failure.source,
    status: failure.status,
    ...(failure.explanation ? { explanation: failure.explanation } : {}),
    occurrences: failure.occurrences,
    firstSeenAt: failure.firstSeenAt,
    lastSeenAt: failure.lastSeenAt,
    ...(canSeeDetails ? {
      details: {
        symptom: failure.symptom,
        component: failure.component,
        evidence: failure.evidence,
        ...(failure.reproduction ? { reproduction: failure.reproduction } : {}),
        ...(failure.hypothesis ? { hypothesis: failure.hypothesis } : {}),
        ...(failure.narrative ? { narrative: failure.narrative } : {}),
        ...(failure.narrativeUnavailable ? { narrativeUnavailable: failure.narrativeUnavailable } : {}),
        ...(failure.investigationReport ? { investigationReport: failure.investigationReport } : {}),
        ...(failure.previousInvestigationReport ? { previousInvestigationReport: failure.previousInvestigationReport } : {}),
      },
    } : {}),
    ...(ongoingInvestigationCard ? { ongoingInvestigationCard } : {}),
  };
}

export function streamCardFailureNotices(cardId: string, viewerIsOwner: boolean, send: (frame: CardFailureNoticeFrame) => void): () => void {
  const shownFailureIds = new Set<string>();
  const isChangeOfThisCard = ({ failure, newForCardId }: PlatformFailureChange) => newForCardId === undefined
    ? shownFailureIds.has(failure.id) || failure.affectedCardIds.includes(cardId)
    : newForCardId === cardId;
  const frames = { queue: Promise.resolve() };
  const sendInOrder = (buildFrame: () => Promise<CardFailureNoticeFrame>) => {
    const next = frames.queue.then(buildFrame).then(send);
    frames.queue = next.catch((err: unknown) => {
      logger.warn({ ...PLATFORM_FAILURE_LOG_MARK, card: cardId, detail: (err as Error).message }, "could not send the platform failures of a card");
    });
  };
  const stopListening = onPlatformFailureChange((change) => {
    if (!isChangeOfThisCard(change)) return;
    shownFailureIds.add(change.failure.id);
    sendInOrder(async () => ({ type: "platform_failure", notice: await buildCardFailureNotice(change.failure, cardId, viewerIsOwner) }));
  });
  sendInOrder(async () => {
    const failures = await listActivePlatformFailuresOfCard(cardId);
    for (const failure of failures) shownFailureIds.add(failure.id);
    const notices = await Promise.all(failures.map((failure) => buildCardFailureNotice(failure, cardId, viewerIsOwner)));
    return { type: "platform_failures", notices };
  });
  return stopListening;
}

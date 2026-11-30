import { logger } from "../../utils/logger.js";
import * as registry from "../board/registry.js";
import { isOpenInvestigationCard } from "./investigation.js";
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
  hasOpenInvestigationCard?: true;
}

export type CardFailureNoticeFrame =
  | { type: "platform_failures"; notices: PlatformFailureNotice[] }
  | { type: "platform_failure"; notice: PlatformFailureNotice };

async function readHasOpenInvestigationCard(failure: PlatformFailure): Promise<boolean> {
  if (failure.status !== "investigating" || !failure.investigationCardId) return false;
  return isOpenInvestigationCard(await registry.getCard(failure.investigationCardId));
}

export async function buildCardFailureNotice(failure: PlatformFailure, cardId: string, viewerIsOwner: boolean): Promise<PlatformFailureNotice> {
  const canSeeDetails = viewerIsOwner || failure.originCardId === cardId;
  const hasOpenInvestigationCard = viewerIsOwner && await readHasOpenInvestigationCard(failure);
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
    ...(hasOpenInvestigationCard ? { hasOpenInvestigationCard } : {}),
  };
}

export function streamCardFailureNotices(cardId: string, viewerIsOwner: boolean, send: (frame: CardFailureNoticeFrame) => void): () => void {
  const shownFailureIds = new Set<string>();
  const isChangeOfThisCard = ({ failure, newForCardId }: PlatformFailureChange) => newForCardId === undefined
    ? shownFailureIds.has(failure.id) || failure.affectedCardIds.includes(cardId)
    : newForCardId === cardId;
  const sendQueue = { queue: Promise.resolve() };
  const sendInOrder = (buildFrame: () => Promise<CardFailureNoticeFrame>) => {
    const next = sendQueue.queue.then(buildFrame).then(send);
    sendQueue.queue = next.catch((err: unknown) => {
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

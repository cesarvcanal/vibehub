import { JsonStore } from "../../store/jsonStore.js";
import { dataPath } from "../../config/env.js";
import {
  reportTimelineEntry,
  type AnalysisMergeGate, type AnalysisMergeRefusal, type AnalysisReport, type AnalysisRoles, type AnalysisRoundRequest,
  type AnalysisTimelineEntry,
} from "./analysisModel.js";

interface AnalysesDoc {
  analyses: AnalysisReport[];
  previousRounds: AnalysisReport[];
  roles: AnalysisRoles[];
  mergeRefusals: AnalysisMergeRefusal[];
  mergeGates: AnalysisMergeGate[];
  timeline: AnalysisTimelineEntry[];
}

const store = new JsonStore<AnalysesDoc>(
  dataPath("analyses.json"),
  () => ({ analyses: [], previousRounds: [], roles: [], mergeRefusals: [], mergeGates: [], timeline: [] }),
  (raw) => {
    const doc = (raw ?? {}) as Partial<AnalysesDoc>;
    return {
      analyses: Array.isArray(doc.analyses) ? doc.analyses : [],
      previousRounds: Array.isArray(doc.previousRounds) ? doc.previousRounds : [],
      roles: Array.isArray(doc.roles) ? doc.roles : [],
      mergeRefusals: Array.isArray(doc.mergeRefusals) ? doc.mergeRefusals : [],
      mergeGates: Array.isArray(doc.mergeGates) ? doc.mergeGates : [],
      timeline: Array.isArray(doc.timeline) ? doc.timeline : [],
    };
  },
);

export async function getAnalysis(cardId: string): Promise<AnalysisReport | undefined> {
  const found = (await store.load()).analyses.find((analysis) => analysis.cardId === cardId);
  return found && structuredClone(found);
}

export async function saveAnalysis(
  cardId: string,
  prepare: (saved: AnalysisReport | undefined) => { report: AnalysisReport; archiveCurrent: boolean },
): Promise<AnalysisReport> {
  return await store.mutate((doc) => {
    const saved = doc.analyses.find((analysis) => analysis.cardId === cardId);
    const { report, archiveCurrent } = prepare(saved);
    const otherCardsAnalyses = doc.analyses.filter((analysis) => analysis.cardId !== cardId);
    const pendingRound = !archiveCurrent && saved?.nextRound ? { nextRound: saved.nextRound } : {};
    const stored = { ...structuredClone(report), ...pendingRound };
    doc.analyses = [...otherCardsAnalyses, stored];
    if (archiveCurrent && saved) doc.previousRounds.push(withoutAskedRound(saved));
    appendUnlessRepeated(doc, reportTimelineEntry(stored));
    return structuredClone(stored);
  });
}

function withoutAskedRound({ nextRound: _asked, ...closedRound }: AnalysisReport): AnalysisReport {
  return closedRound;
}

export async function listPreviousRounds(cardId: string): Promise<AnalysisReport[]> {
  return structuredClone((await store.load()).previousRounds.filter((previous) => previous.cardId === cardId));
}

export async function saveAnalysisRoundRequest(
  cardId: string,
  buildRequest: (saved: AnalysisReport | undefined) => AnalysisRoundRequest,
): Promise<{ request: AnalysisRoundRequest; created: boolean }> {
  return await store.mutate((doc) => {
    const saved = doc.analyses.find((analysis) => analysis.cardId === cardId);
    if (saved?.nextRound) return { request: structuredClone(saved.nextRound), created: false };
    const request = buildRequest(saved);
    if (!saved) throw new Error(`análise não encontrada: ${cardId}`);
    saved.nextRound = structuredClone(request);
    return { request, created: true };
  });
}

export async function clearAnalysisRoundRequest(cardId: string, round: number): Promise<void> {
  await store.mutate((doc) => {
    const saved = doc.analyses.find((analysis) => analysis.cardId === cardId);
    if (saved?.nextRound?.round === round) delete saved.nextRound;
  });
}

export async function saveAnalysisRoles(roles: AnalysisRoles): Promise<void> {
  await store.mutate((doc) => {
    doc.roles = [...doc.roles.filter((saved) => saved.cardId !== roles.cardId), structuredClone(roles)];
  });
}

export async function getAnalysisRoles(cardId: string): Promise<AnalysisRoles | undefined> {
  const found = (await store.load()).roles.find((roles) => roles.cardId === cardId);
  return found && structuredClone(found);
}

function withoutInstant({ at: _at, ...event }: AnalysisTimelineEntry): string {
  return JSON.stringify(event);
}

function appendUnlessRepeated(doc: AnalysesDoc, entry: AnalysisTimelineEntry): void {
  const lastOfCard = doc.timeline.findLast((saved) => saved.cardId === entry.cardId);
  if (lastOfCard && withoutInstant(lastOfCard) === withoutInstant(entry)) return;
  doc.timeline.push(structuredClone(entry));
}

export async function listAnalysisTimeline(cardId: string): Promise<AnalysisTimelineEntry[]> {
  return structuredClone((await store.load()).timeline.filter((entry) => entry.cardId === cardId));
}

export async function appendAnalysisTimeline<Entry extends AnalysisTimelineEntry | undefined>(
  cardId: string,
  repeated: "skipRepeated" | "keepRepeated",
  buildEntry: (saved: AnalysisReport | undefined) => Entry,
): Promise<Entry> {
  return await store.mutate((doc) => {
    const entry = buildEntry(doc.analyses.find((analysis) => analysis.cardId === cardId));
    if (entry && repeated === "skipRepeated") appendUnlessRepeated(doc, entry);
    if (entry && repeated === "keepRepeated") doc.timeline.push(structuredClone(entry));
    return entry;
  });
}

export async function getAnalysisMergeRefusal(cardId: string): Promise<AnalysisMergeRefusal | undefined> {
  const found = (await store.load()).mergeRefusals.find((refusal) => refusal.cardId === cardId);
  return found && structuredClone(found);
}

export async function saveAnalysisMergeRefusal(cardId: string, refusal: AnalysisMergeRefusal | undefined): Promise<void> {
  await store.mutate((doc) => {
    const otherCardsRefusals = doc.mergeRefusals.filter((saved) => saved.cardId !== cardId);
    doc.mergeRefusals = refusal ? [...otherCardsRefusals, structuredClone(refusal)] : otherCardsRefusals;
  });
}

export async function getAnalysisMergeGate(cardId: string): Promise<AnalysisMergeGate | undefined> {
  const found = (await store.load()).mergeGates.find((gate) => gate.cardId === cardId);
  return found && structuredClone(found);
}

export async function saveAnalysisMergeGate(gate: AnalysisMergeGate): Promise<boolean> {
  return await store.mutate((doc) => {
    const analysis = doc.analyses.find((saved) => saved.cardId === gate.cardId);
    if (analysis?.analysedSha !== gate.analysedSha) return false;
    doc.mergeGates = [...doc.mergeGates.filter((saved) => saved.cardId !== gate.cardId), structuredClone(gate)];
    return true;
  });
}

export const analysisStore = {
  async readAnalysisWith<T>(cardId: string, read: (saved: Readonly<AnalysisReport> | undefined) => T): Promise<T> {
    return read((await store.load()).analyses.find((analysis) => analysis.cardId === cardId));
  },
};

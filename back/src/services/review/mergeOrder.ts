import {
  cardRegistry, claimMergeOrder, getCard, getGithubConnection, getProject, listCardsWithMergeOrder, releaseMergeOrder,
  saveMergeOrder, updateCard, type Card, type MergeOrder, type MergeOrderEnding,
} from "../board/registry.js";
import { ciGateService, type CiTarget } from "../maestro/ciGate.service.js";
import { cleanOutput } from "../maestro/runnerScript.js";
import { cardConnectionId, deliver, parsePrUrl, type DeliverOpts, type DeliverResult } from "../maestro/deliver.js";
import { githubClient, tokenFor } from "../github/client.js";
import { recordMessage } from "../events/cardEvents.js";
import { SEND_READY_WAIT_MS, sendToTerminal } from "../maestro/maestro.js";
import type { MessageOrigin } from "../chat/provenance.js";
import { logger } from "../../utils/logger.js";
import { deliverOwnAnalysis } from "./analysisMerge.js";
import { activeReviewFor } from "./store.js";

export const MERGE_ORDER_TTL_MS = 6 * 60 * 60_000;
export const STALLED_NOTICE_MS = 30 * 60_000;
export const CI_START_GRACE_MS = 10 * 60_000;
const MERGE_ORDER_TICK_MS = 60_000;
const MERGE_ORDER_ORIGIN: MessageOrigin = { kind: "system", name: "ordem de merge" };

type MergeOrderStep = { kind: "wait"; reason: string } | { kind: "follow_head"; sha: string } | { kind: "end"; ending: MergeOrderEnding };

export function startMergeOrders(): void {
  const timer = setInterval(() => {
    runMergeOrders().catch((err: unknown) => {
      logger.warn({ detail: (err as Error).message }, "merge orders could not be read — the next tick reads them again");
    });
  }, MERGE_ORDER_TICK_MS);
  timer.unref();
}

export async function runMergeOrders(now: number = Date.now()): Promise<void> {
  for (const card of await listCardsWithMergeOrder()) {
    await mergeOrderService.runMergeOrder(card.id, now).catch(async (err: unknown) => {
      logger.warn({ card: card.worktreeSlug, detail: (err as Error).message }, "merge order step failed — released for the next tick");
      if (card.mergeOrder) await releaseMergeOrder(card.id, card.mergeOrder.sha);
    });
  }
}

export const mergeOrderService = {
  async runMergeOrder(cardId: string, now: number): Promise<void> {
    const order = await claimMergeOrder(cardId, now);
    if (!order) return;
    const card = await getCard(cardId);
    if (!card) return;
    if (order.ending) {
      await mergeOrderService.publishEnding(card, order, order.ending);
      return;
    }
    const step = await mergeOrderService.runVerificationStep(card, order, now).catch((err: unknown): MergeOrderStep => {
      const reason = cleanOutput((err as Error).message);
      logger.warn({ card: card.worktreeSlug, sha: order.sha, detail: reason }, "merge order step failed — trying again next tick");
      return { kind: "wait", reason };
    });
    if (step.kind === "end") {
      await mergeOrderService.endMergeOrder(card, order, step.ending);
      return;
    }
    if (step.kind === "follow_head") {
      await cardRegistry.repinMergeOrder(card.id, order.sha, step.sha, now);
      logger.info(
        { audit: true, action: "maestro.merge_order", card: card.worktreeSlug, sha: order.sha, movedTo: step.sha, outcome: "repinned", by: order.orderedBy },
        "merge order follows the PR's new head: the CI decides on the new commit",
      );
      return;
    }
    await releaseMergeOrder(cardId, order.sha);
    await mergeOrderService.notifyIfStalled(card, order, step.reason, now);
  },

  async runVerificationStep(card: Card, order: MergeOrder, now: number): Promise<MergeOrderStep> {
    const shortSha = order.sha.slice(0, 7);
    if (card.column === "done") {
      return mergeOrderService.buildDropStep("card_done", `O card foi concluído: a ordem de merge guardada do commit ${shortSha} caiu sem merge.`);
    }
    if (now - order.orderedAt >= MERGE_ORDER_TTL_MS) {
      return mergeOrderService.buildDropStep("expired",
        `A ordem de merge guardada caiu: passaram ${MERGE_ORDER_TTL_MS / 3_600_000} h sem merge do commit ${shortSha}. A verificação (o CI do GitHub ou o verify:changed) não terminou ` +
        "verde a tempo, ou a leitura do PR no GitHub falhou em todas as tentativas. Nada foi mergeado.", "Entregue de novo.");
    }
    if (!(await getGithubConnection(order.connectionId))) {
      return mergeOrderService.buildDropStep("connection_gone",
        `A ordem de merge guardada caiu: a conexão GitHub de quem mandou foi removida do vibehub. Nada foi mergeado.`,
        "Entregue de novo com uma conta GitHub conectada.");
    }
    if (card.pushBranch === undefined && (await activeReviewFor(card.id))) {
      return mergeOrderService.buildDropStep("review_active",
        "A ordem de merge guardada caiu: o PR entrou em revisão, e o merge agora é do responsável pela revisão, no painel dela.");
    }
    const result = await deliverMergeOrder(card, order);
    if (result.reason === "merge_queued") {
      if (!(await mergeOrderService.readCiNeverStarted(order, now))) {
        return { kind: "wait", reason: result.output ?? "a verificação ainda não terminou" };
      }
      return mergeOrderService.buildDropStep("ci_not_started",
        `A ordem de merge guardada caiu: o CI do GitHub não começou no commit ${shortSha} em ${CI_START_GRACE_MS / 60_000} min. O GitHub dispara o CI ` +
        "num evento do PR (abrir, receber commit), nunca quando só a base muda nem com conflito: o workflow pode ter entrado em " +
        `${order.target} depois do último push, o PR pode estar em conflito, ou o workflow pode não valer para os arquivos deste PR. ` +
        "Nada foi mergeado.", `Para mergear, traga a ${order.target} para a branch, empurre e entregue de novo.`);
    }
    if (result.reason === "head_moved" && result.movedToSha && (await mergeOrderService.readRepoHasCi(order))) {
      return { kind: "follow_head", sha: result.movedToSha };
    }
    if (result.merged) {
      const cause = result.alreadyMerged
        ? `O PR já estava mergeado em ${order.target} no commit ${shortSha}, fora desta ordem: a ordem de merge guardada terminou sem merge novo.`
        : `Mergeado: a verificação ficou verde e a ordem de merge guardada saiu em ${order.target} (commit ${shortSha}).`;
      return { kind: "end", ending: { outcome: "merged", cause } };
    }
    const { cause, nextStep } = mergeOrderService.describeRefusal(result);
    return mergeOrderService.buildDropStep(result.reason, `A ordem de merge guardada caiu sem merge do commit ${shortSha}. ${cause}`, nextStep);
  },

  describeRefusal(result: DeliverResult): Pick<MergeOrderEnding, "cause" | "nextStep"> {
    if (result.reason === "head_moved") {
      return {
        cause: `O PR recebeu commit novo depois da ordem (${result.output ?? "outro commit"}).`,
        nextStep: "A ordem voltou para você: entregue de novo para mergear o commit novo.",
      };
    }
    const detail = result.output ?? "sem detalhe";
    if (result.reason === "gate") {
      return {
        cause: `A verificação não deixou o merge sair. Resultado:\n\n${detail}`,
        nextStep: "Leia o resultado acima. Se aponta erro no código, corrija, rode de novo o que falhou e entregue o commit novo; " +
          "se diz que ela não chegou a rodar, resolva o motivo dito e entregue de novo.",
      };
    }
    return { cause: `${result.reason}: ${detail}` };
  },

  buildDropStep(outcome: string, cause: string, nextStep?: string): MergeOrderStep {
    return { kind: "end", ending: { outcome, cause, ...(nextStep ? { nextStep } : {}) } };
  },

  async endMergeOrder(card: Card, order: MergeOrder, ending: MergeOrderEnding): Promise<void> {
    await cardRegistry.saveMergeOrderEnding(card.id, order, ending);
    await mergeOrderService.publishEnding(card, order, ending);
  },

  async publishEnding(card: Card, order: MergeOrder, ending: MergeOrderEnding): Promise<void> {
    const merged = ending.outcome === "merged";
    const currentCard = await getCard(card.id);
    const storedOrder = currentCard?.mergeOrder;
    const concludedByAnotherDelivery = !merged && !storedOrder && currentCard?.column === "done";
    if (!concludedByAnotherDelivery) {
      const replacedByNewOrder = storedOrder !== undefined && !cardRegistry.isSameMergeOrder(storedOrder, order);
      const concluded = merged && !replacedByNewOrder ? await concludeMergedCard(card.id) : "";
      const followUp = replacedByNewOrder
        ? "Este card já tem uma ordem de merge mais nova guardada, que segue valendo: não entregue de novo por causa desta."
        : concluded || ending.nextStep;
      const text = followUp ? `${ending.cause}\n\n${followUp}` : ending.cause;
      await mergeOrderService.recordOrderNotice(card, order, ending.outcome, merged ? "done" : "error", text);
      await cardRegistry.deleteEndedMergeOrder(card.id, order);
      if (!merged && card.column !== "done") await mergeOrderService.sendNoticeToAgent(card, order, text);
    }
    logger.info(
      { audit: true, action: "maestro.merge_order", card: card.worktreeSlug, sha: order.sha, outcome: ending.outcome, by: order.orderedBy },
      "merge order ended",
    );
  },

  async notifyIfStalled(card: Card, order: MergeOrder, waitReason: string, now: number): Promise<void> {
    const waitedMs = now - mergeOrderService.waitingSince(order);
    if (waitedMs < STALLED_NOTICE_MS || order.stalledNoticeAt !== undefined) return;
    if (!cardRegistry.isSameMergeOrder((await getCard(card.id))?.mergeOrder, order)) return;
    logger.warn(
      { audit: true, action: "maestro.merge_order", card: card.worktreeSlug, sha: order.sha, outcome: "stalled", detail: waitReason, by: order.orderedBy },
      "merge order is taking too long",
    );
    const text = `A ordem de merge do commit ${order.sha.slice(0, 7)} ainda não saiu depois de ${Math.floor(waitedMs / 60_000)} min. ` +
      `Motivo na última conferência: ${waitReason}. Ela segue guardada, e o servidor tenta de novo a cada ${MERGE_ORDER_TICK_MS / 60_000} min até ` +
      `${MERGE_ORDER_TTL_MS / 3_600_000} h depois da ordem. Conte ao usuário; se o motivo não se resolve sozinho (falta de permissão, CI travado), resolva-o.`;
    await mergeOrderService.recordOrderNotice(card, order, "stalled", "info", text);
    if (!(await cardRegistry.markMergeOrderStalled(card.id, order, now))) return;
    await mergeOrderService.sendNoticeToAgent(card, order, text);
  },

  async recordOrderNotice(card: Card, order: MergeOrder, outcome: string, type: "done" | "error" | "info", text: string): Promise<void> {
    await recordMessage({
      cardId: card.id, type, text, severity: type === "done" ? "info" : "warning",
      idempotencyKey: `merge-order:${order.sha}:${order.orderedAt}:${outcome}`,
    });
  },

  async sendNoticeToAgent(card: Card, order: MergeOrder, text: string): Promise<void> {
    await sendToTerminal(card.id, text, {
      by: `merge-order:${order.orderedBy}`,
      origin: MERGE_ORDER_ORIGIN,
      wake: true,
      requireAgent: true,
      guardInteractiveMenu: true,
      readyWaitMs: SEND_READY_WAIT_MS,
      viaNativeChat: true,
    }).catch((err: unknown) => {
      logger.warn(
        { card: card.worktreeSlug, sha: order.sha, detail: (err as Error).message },
        "merge order notice not typed into the card — the notice stays on the card",
      );
    });
  },

  waitingSince(order: MergeOrder): number {
    return order.repinnedAt ?? order.orderedAt;
  },

  async readCiTarget(order: MergeOrder): Promise<CiTarget> {
    const pr = parsePrUrl(order.prUrl);
    if (!pr) throw new Error(`the merge order's PR url names no GitHub repository: '${order.prUrl}'`);
    return { token: await tokenFor(order.connectionId), repo: pr.repo, prNumber: pr.number, base: order.target, sha: order.sha };
  },

  async readRepoHasCi(order: MergeOrder): Promise<boolean> {
    const { token, repo, base } = await mergeOrderService.readCiTarget(order);
    return await githubClient.readHasPullRequestWorkflow(token, repo, base);
  },

  async readCiNeverStarted(order: MergeOrder, now: number): Promise<boolean> {
    if (now - mergeOrderService.waitingSince(order) < CI_START_GRACE_MS) return false;
    if (!(await mergeOrderService.readRepoHasCi(order))) return false;
    const target = await mergeOrderService.readCiTarget(order);
    const runs = await githubClient.listWorkflowRuns(target.token, target.repo, target.sha);
    return !(await ciGateService.hasCiStarted(target, runs));
  },
};

function deliverMergeOrder(card: Card, order: MergeOrder): Promise<DeliverResult> {
  const opts: DeliverOpts & { by: string } = {
    authorized: true, mergeOnly: true, expectedHeadSha: order.sha, branch: order.target,
    connectionId: order.connectionId, by: order.orderedBy, queueWhileVerifying: true,
  };
  return card.pushBranch === undefined ? deliver(card.id, opts) : deliverOwnAnalysis(card, opts);
}

const MERGE_WATCH_COMMAND_TIMEOUT_MS = 5 * 60_000;
const MERGE_WATCH_LIMIT_MINUTES = 60;

export function buildMergeQueuedOutput(result: DeliverResult): string {
  const { queuedSha, prUrl } = result;
  if (!queuedSha || !prUrl) throw new Error("a queued merge needs the commit and the PR");
  const shortSha = queuedSha.slice(0, 7);
  const tickMinutes = MERGE_ORDER_TICK_MS / 60_000;
  const ttlHours = MERGE_ORDER_TTL_MS / 3_600_000;
  return `A verificação do merge (o CI do GitHub, ou o verify:changed no runner quando o repositório não tem CI) ainda não terminou: a ordem de merge ficou guardada no servidor, ` +
    `presa ao commit ${shortSha}. O servidor confere a cada ${tickMinutes} min, mergeia quando a verificação ficar verde (até ` +
    `${ttlHours} h) e conclui o card. Não encerre o turno: a ordem só está cumprida com o PR mergeado. Diga ao usuário que está ` +
    `esperando a verificação e acompanhe com \`gh pr view ${prUrl} --json state,mergeable\` a cada ~1 min (no Bash, um laço de ` +
    `até 5 min por comando, com timeout de ${MERGE_WATCH_COMMAND_TIMEOUT_MS} ms; repita) até MERGED. Não chame o vibehub_deliver ` +
    "de novo enquanto a ordem está guardada: o merge é do servidor. Verificação vermelha ou PR CONFLICTING: a ordem cai e o aviso, " +
    "com o fim da saída, chega neste card; conte ao usuário, corrija (a falha deste PR, ou traga a base) e entregue o commit novo. " +
    `PR ainda OPEN depois de ${MERGE_WATCH_LIMIT_MINUTES} min sem aviso: conte ao usuário que o merge guardado não saiu ainda, ` +
    "que o aviso do servidor chega neste card, e só então encerre.";
}

export async function saveOrderFromDelivery(card: Card, result: DeliverResult, orderedBy: string): Promise<void> {
  if (result.reason !== "merge_queued") {
    if (card.mergeOrder) await saveMergeOrder(card.id, undefined);
    return;
  }
  const project = await getProject(card.projectId);
  if (!project) throw new Error("project for this card not found");
  const connectionId = await cardConnectionId(card, project);
  if (!connectionId) throw new Error("the card has no GitHub connection to merge with later");
  if (!result.queuedSha || !result.prUrl) throw new Error("a queued merge needs the commit and the PR");
  await saveMergeOrder(card.id, {
    sha: result.queuedSha, target: result.branch, prUrl: result.prUrl, orderedBy, connectionId, orderedAt: Date.now(),
  });
  logger.info(
    { audit: true, action: "maestro.merge_order", card: card.worktreeSlug, sha: result.queuedSha, target: result.branch, by: orderedBy },
    "merge order kept until the verification is green",
  );
}

export async function concludeMergedCard(cardId: string): Promise<string> {
  try {
    const card = await getCard(cardId);
    if (!card || card.column === "done") return "";
    await updateCard(cardId, { column: "done" });
    logger.info({ audit: true, action: "maestro.deliver", card: card.worktreeSlug }, "card that merged its own PR moved to done");
    return "Mergeado pelo próprio card: ele foi para Concluído.";
  } catch (err) {
    return `O card NÃO foi para Concluído (${(err as Error).message}): conclua com vibehub_move_cards.`;
  }
}

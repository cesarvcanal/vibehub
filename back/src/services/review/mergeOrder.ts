import {
  cardRegistry, claimMergeOrder, deleteMergeOrderAt, getCard, getGithubConnection, getProject, listCardsWithMergeOrder, releaseMergeOrder,
  saveMergeOrder, updateCard, type Card, type MergeOrder,
} from "../board/registry.js";
import { cardConnectionId, deliver, parsePrUrl, type DeliverOpts, type DeliverResult } from "../maestro/deliver.js";
import { githubClient, tokenFor } from "../github/client.js";
import { recordMessage } from "../events/cardEvents.js";
import { SEND_READY_WAIT_MS, sendToTerminal } from "../maestro/maestro.js";
import type { MessageOrigin } from "../chat/provenance.js";
import { logger } from "../../utils/logger.js";
import { deliverOwnAnalysis } from "./analysisMerge.js";
import { activeReviewFor } from "./store.js";

export const MERGE_ORDER_TTL_MS = 6 * 60 * 60_000;
export const CI_START_GRACE_MS = 10 * 60_000;
const MERGE_ORDER_TICK_MS = 60_000;
const MERGE_ORDER_ORIGIN: MessageOrigin = { kind: "system", name: "ordem de merge" };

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
    const shortSha = order.sha.slice(0, 7);
    if (card.column === "done") {
      await dropMergeOrder(card, order, "card_done", `O card foi concluído: a ordem de merge guardada do commit ${shortSha} caiu sem merge.`);
      return;
    }
    if (now - order.orderedAt >= MERGE_ORDER_TTL_MS) {
      await dropMergeOrder(card, order, "expired",
        `A ordem de merge guardada caiu: passaram 6 h sem merge do commit ${shortSha}. A verificação (o CI do GitHub ou o verify:changed) não terminou ` +
        "verde a tempo, ou a leitura do PR no GitHub falhou em todas as tentativas. Nada foi mergeado; entregue de novo.");
      return;
    }
    if (!(await getGithubConnection(order.connectionId))) {
      await dropMergeOrder(card, order, "connection_gone",
        `A ordem de merge guardada caiu: a conexão GitHub de quem mandou foi removida do vibehub. Nada foi mergeado; entregue de ` +
        "novo com uma conta GitHub conectada.");
      return;
    }
    if (card.pushBranch === undefined && (await activeReviewFor(card.id))) {
      await dropMergeOrder(card, order, "review_active",
        "A ordem de merge guardada caiu: o PR entrou em revisão, e o merge agora é do responsável pela revisão, no painel dela.");
      return;
    }
    const result = await deliverMergeOrder(card, order).catch((err: unknown) => {
      logger.warn({ card: card.worktreeSlug, sha: order.sha, detail: (err as Error).message }, "merge order could not read the PR — trying again next tick");
      return null;
    });
    if (result?.reason === "merge_queued" && (await mergeOrderService.readCiNeverStarted(order, now))) {
      await dropMergeOrder(card, order, "ci_not_started",
        `A ordem de merge guardada caiu: o CI do GitHub não começou no commit ${shortSha} em ${CI_START_GRACE_MS / 60_000} min. O GitHub dispara o CI ` +
        `num evento do PR (abrir, receber commit), nunca quando só a base muda nem com conflito: o workflow pode ter entrado em ${order.target} depois do último push, o PR pode estar em ` +
        `conflito, ou o workflow pode não valer para os arquivos deste PR. Nada foi mergeado; traga a ${order.target} para a branch, empurre e entregue de novo.`);
      return;
    }
    if (!result || result.reason === "merge_queued") {
      await releaseMergeOrder(cardId, order.sha);
      return;
    }
    if (result.reason === "head_moved" && result.movedToSha && (await mergeOrderService.readRepoHasCi(order))) {
      await cardRegistry.repinMergeOrder(cardId, order.sha, result.movedToSha, now);
      logger.info(
        { audit: true, action: "maestro.merge_order", card: card.worktreeSlug, sha: order.sha, movedTo: result.movedToSha, outcome: "repinned", by: order.orderedBy },
        "merge order follows the PR's new head: the CI decides on the new commit",
      );
      return;
    }
    if (result.merged) {
      await deleteMergeOrderAt(cardId, order.sha);
      const concluded = await concludeMergedCard(cardId);
      const mergedText = result.alreadyMerged
        ? `O PR já estava mergeado em ${order.target} no commit ${shortSha}, fora desta ordem: a ordem de merge guardada terminou sem merge novo.`
        : `Mergeado: a verificação ficou verde e a ordem de merge guardada saiu em ${order.target} (commit ${shortSha}).`;
      await notifyMergeOrder(card, order, "merged", "done", `${mergedText} ${concluded}`.trim());
      return;
    }
    await dropMergeOrder(card, order, result.reason, `A ordem de merge guardada caiu sem merge do commit ${shortSha}. ${describeDroppedOrder(result)}`);
  },

  parseOrderRepo(order: MergeOrder): string {
    const repo = parsePrUrl(order.prUrl)?.repo;
    if (!repo) throw new Error(`the merge order's PR url names no GitHub repository: '${order.prUrl}'`);
    return repo;
  },

  async readRepoHasCi(order: MergeOrder): Promise<boolean> {
    const repo = mergeOrderService.parseOrderRepo(order);
    return await githubClient.readHasPullRequestWorkflow(await tokenFor(order.connectionId), repo, order.target);
  },

  async readCiNeverStarted(order: MergeOrder, now: number): Promise<boolean> {
    const waitingSince = order.repinnedAt ?? order.orderedAt;
    if (now - waitingSince < CI_START_GRACE_MS) return false;
    const repo = mergeOrderService.parseOrderRepo(order);
    const runs = await githubClient.listWorkflowRuns(await tokenFor(order.connectionId), repo, order.sha);
    return runs.length === 0 && (await mergeOrderService.readRepoHasCi(order));
  },
};

function describeDroppedOrder(result: DeliverResult): string {
  if (result.reason === "head_moved") {
    return `o PR recebeu commit novo depois da ordem (${result.output ?? "outro commit"}). A ordem voltou para você: entregue de novo para mergear o commit novo.`;
  }
  if (result.reason === "gate") {
    return "A verificação não deixou o merge sair: leia o resultado abaixo. Se aponta erro no código, corrija, rode de novo o que " +
      "falhou e entregue o commit novo; se diz que ela não chegou a rodar, resolva o motivo dito e entregue de novo." +
      `\n\n${result.output ?? "sem detalhe"}`;
  }
  return `${result.reason}: ${result.output ?? "sem detalhe"}`;
}

function deliverMergeOrder(card: Card, order: MergeOrder): Promise<DeliverResult> {
  const opts: DeliverOpts & { by: string } = {
    authorized: true, mergeOnly: true, expectedHeadSha: order.sha, branch: order.target,
    connectionId: order.connectionId, by: order.orderedBy, queueWhileVerifying: true,
  };
  return card.pushBranch === undefined ? deliver(card.id, opts) : deliverOwnAnalysis(card, opts);
}

async function dropMergeOrder(card: Card, order: MergeOrder, outcome: string, text: string): Promise<void> {
  await deleteMergeOrderAt(card.id, order.sha);
  await notifyMergeOrder(card, order, outcome, "error", text);
  if (card.column === "done") return;
  await sendDroppedOrderToAgent(card, order, text).catch((err: unknown) => {
    logger.warn(
      { card: card.worktreeSlug, sha: order.sha, detail: (err as Error).message },
      "dropped merge order not typed into the card — the notice stays on the card",
    );
  });
}

async function sendDroppedOrderToAgent(card: Card, order: MergeOrder, text: string): Promise<void> {
  await sendToTerminal(card.id, text, {
    by: `merge-order:${order.orderedBy}`,
    origin: MERGE_ORDER_ORIGIN,
    wake: true,
    requireAgent: true,
    guardInteractiveMenu: true,
    readyWaitMs: SEND_READY_WAIT_MS,
    viaNativeChat: true,
  });
}

async function notifyMergeOrder(card: Card, order: MergeOrder, outcome: string, type: "done" | "error", text: string): Promise<void> {
  logger.info({ audit: true, action: "maestro.merge_order", card: card.worktreeSlug, sha: order.sha, outcome, by: order.orderedBy }, "merge order ended");
  await recordMessage({
    cardId: card.id, type, text, severity: type === "done" ? "info" : "warning", idempotencyKey: `merge-order:${order.sha}:${outcome}`,
  });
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

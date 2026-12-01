import { describe, expect, it } from "vitest";
import type { Finding, Review, ReviewEvent } from "@/api/types";
import { readFindingOrigins, readFindingProgress, summarizeFindingProgress } from "@/features/review/lib/findingProgress";

function finding(over: Partial<Finding> & Pick<Finding, "id">): Finding {
  return { severity: "blocking", title: over.id, status: "open", introducedInRound: 1, ...over };
}

function reviewOf(findings: Finding[], log: ReviewEvent[], over: Partial<Review> = {}): Review {
  return {
    id: "r1", prNumber: 633, phase: "reviewing", round: 1, cardId: "c1", prUrl: "u", base: "prod",
    reviewerUserId: "rev", authorUserId: "aut", mergerUserId: "mer", reviewerCardId: "c2",
    findings, log, createdAt: 0, updatedAt: 0, ...over,
  } as Review;
}

const reviewerSaid = (round: number, items: ReviewEvent["items"]): ReviewEvent => ({ at: 0, round, who: "reviewer", text: "", items });
const authorSaid = (round: number, items: ReviewEvent["items"]): ReviewEvent => ({ at: 0, round, who: "author", text: "", items });

describe("readFindingProgress — um estado por achado, de quem é a vez agora", () => {
  it("bloqueante que o autor nunca citou está sem resposta do autor", () => {
    const review = reviewOf([finding({ id: "f1" })], [reviewerSaid(1, [{ id: "f1", status: "open", isNew: true }])]);

    expect(readFindingProgress(review).get("f1")).toBe("unanswered");
  });

  it("caso real (f21 do PR #633): o autor respondeu e o revisor reabriu, então volta a estar sem resposta do autor", () => {
    const review = reviewOf([finding({ id: "f21", severity: "improvement", authorReply: "feito", reviewerReply: "não" })], [
      reviewerSaid(1, [{ id: "f21", status: "open", isNew: true }]),
      authorSaid(1, [{ id: "f21", status: "fixed" }]),
      reviewerSaid(2, [{ id: "f21", status: "open" }]),
    ]);

    expect(readFindingProgress(review).get("f21")).toBe("unanswered");
  });

  it("o autor respondeu depois do último veredito: respondido, aguardando o revisor (aberto) ou corrigido sem conferência (fixed)", () => {
    const review = reviewOf(
      [finding({ id: "f1", severity: "suggestion", status: "open", authorReply: "x" }), finding({ id: "f2", status: "fixed", authorReply: "y" })],
      [
        reviewerSaid(1, [{ id: "f1", status: "open", isNew: true }, { id: "f2", status: "open", isNew: true }]),
        authorSaid(1, [{ id: "f1", status: "contested" }, { id: "f2", status: "fixed" }]),
      ],
    );
    const progress = readFindingProgress(review);

    expect(progress.get("f1")).toBe("answered");
    expect(progress.get("f2")).toBe("claimed_fixed");
  });

  it("corrigido que o revisor conferiu é fixed; descartado, não fazer e risco aceito são closed; refutado é refuted", () => {
    const review = reviewOf(
      [
        finding({ id: "f1", status: "fixed" }),
        finding({ id: "f2", status: "dropped" }),
        finding({ id: "f3", severity: "suggestion", status: "wontfix" }),
        finding({ id: "f4", status: "accepted_risk" }),
        finding({ id: "f5", severity: "refuted" }),
      ],
      [authorSaid(1, [{ id: "f1", status: "fixed" }]), reviewerSaid(2, [{ id: "f1", status: "fixed" }])],
    );

    expect([...readFindingProgress(review).entries()]).toEqual([
      ["f1", "fixed"], ["f2", "closed"], ["f3", "closed"], ["f4", "closed"], ["f5", "refuted"],
    ]);
  });

  it("contestado sem decisão de ninguém fica contested", () => {
    const review = reviewOf([finding({ id: "f1", status: "contested" })], [reviewerSaid(2, [{ id: "f1", status: "contested" }])]);

    expect(readFindingProgress(review).get("f1")).toBe("contested");
  });

  it("dúvida sem decisão e bloqueante travado no impasse estão com o revisor humano; o mantido volta ao autor", () => {
    const review = reviewOf(
      [
        finding({ id: "f1" }),
        finding({ id: "f2", severity: "question" }),
        finding({ id: "f3", humanDecision: "keep" }),
      ],
      [],
      { phase: "impasse", round: 3 },
    );

    expect([...readFindingProgress(review).entries()]).toEqual([["f1", "with_human"], ["f2", "with_human"], ["f3", "unanswered"]]);
  });

  it("revisão gravada antes do log ter itens: aberto é sem resposta, fixed é corrigido", () => {
    const review = reviewOf([finding({ id: "f1" }), finding({ id: "f2", status: "fixed" })], [{ at: 0, round: 1, who: "reviewer", text: "r1" }]);

    expect([...readFindingProgress(review).entries()]).toEqual([["f1", "unanswered"], ["f2", "fixed"]]);
  });
});

describe("summarizeFindingProgress — os números do painel e o que cada um soma", () => {
  it("caso real (PR #633): 49 em pé = 37 com o revisor humano (32 travados + 5 dúvidas) + 12 sem resposta do autor", () => {
    const stuck = Array.from({ length: 32 }, (_, index) => finding({ id: `b${index}` }));
    const questions = Array.from({ length: 5 }, (_, index) => finding({ id: `q${index}`, severity: "question" }));
    const withAuthor = Array.from({ length: 12 }, (_, index) => finding({ id: `i${index}`, severity: index < 9 ? "improvement" : "suggestion" }));
    const confirmed = Array.from({ length: 4 }, (_, index) => finding({ id: `x${index}`, status: "fixed" }));
    const refuted = finding({ id: "z", severity: "refuted" });
    const review = reviewOf([...stuck, ...questions, ...withAuthor, ...confirmed, refuted], [], { phase: "impasse", round: 3 });

    expect(summarizeFindingProgress(review, readFindingProgress(review))).toEqual({
      standing: 49, withHuman: 37, stuck: 32, questions: 5, unanswered: 12, contested: 0, answered: 0,
      claimedFixed: 0, fixed: 4, closed: 0, refuted: 1, newInLastCheck: 0,
    });
  });

  it("novos desta conferência são os que nasceram no último envio do revisor", () => {
    const review = reviewOf([finding({ id: "f1" }), finding({ id: "f2" }), finding({ id: "f3" })], [
      reviewerSaid(1, [{ id: "f1", status: "open", isNew: true }]),
      { at: 0, round: 1, who: "system", text: "rodada 2" },
      reviewerSaid(2, [{ id: "f1", status: "open" }, { id: "f2", status: "open", isNew: true }, { id: "f3", status: "open", isNew: true }]),
      { at: 0, round: 2, who: "system", text: "fixing" },
    ]);

    expect(summarizeFindingProgress(review, readFindingProgress(review)).newInLastCheck).toBe(2);
  });
});

describe("summarizeFindingProgress — conferência sem nada novo", () => {
  it("o último envio do revisor sem achado novo zera os novos desta conferência, e o derrubado nunca conta", () => {
    const withEmptyLastCheck = reviewOf([finding({ id: "f2" }), finding({ id: "f3" })], [
      reviewerSaid(3, [{ id: "f2", status: "open", isNew: true }, { id: "f3", status: "open", isNew: true }]),
      authorSaid(3, [{ id: "f2", status: "fixed" }]),
      { at: 0, round: 3, who: "reviewer", text: "nada novo" },
    ]);
    const withRefuted = reviewOf([finding({ id: "f4" }), finding({ id: "f5", severity: "refuted" })], [
      reviewerSaid(1, [{ id: "f4", status: "open", isNew: true }, { id: "f5", status: "open", isNew: true }]),
    ]);

    expect(summarizeFindingProgress(withEmptyLastCheck, readFindingProgress(withEmptyLastCheck)).newInLastCheck).toBe(0);
    expect(summarizeFindingProgress(withRefuted, readFindingProgress(withRefuted)).newInLastCheck).toBe(1);
  });
});

describe("readFindingOrigins — onde o achado nasceu", () => {
  it("caso real (PR #633): achado da quarta conferência da rodada 3 diz a conferência extra e o commit", () => {
    const sha = "7b0cb738b".padEnd(40, "0");
    const review = reviewOf([finding({ id: "f64", introducedInRound: 3, introducedAtSha: sha })], [
      reviewerSaid(3, [{ id: "f1", status: "open" }]),
      reviewerSaid(3, [{ id: "f45", status: "open", isNew: true }]),
      reviewerSaid(3, [{ id: "f53", status: "open", isNew: true }]),
      reviewerSaid(3, [{ id: "f64", status: "open", isNew: true }]),
    ]);

    expect(readFindingOrigins(review).get(review.findings[0]!.id)).toEqual({ round: 3, extraCheck: 3, sha });
  });

  it("achado da primeira conferência da rodada não tem conferência extra", () => {
    const review = reviewOf([finding({ id: "f1" })], [reviewerSaid(1, [{ id: "f1", status: "open", isNew: true }])]);

    expect(readFindingOrigins(review).get(review.findings[0]!.id)).toEqual({ round: 1 });
  });

  it("achado antigo, sem commit gravado e sem a marca de nascimento no log, diz só a rodada", () => {
    const review = reviewOf([finding({ id: "f1", introducedInRound: 2 })], [{ at: 0, round: 2, who: "reviewer", text: "r2" }]);

    expect(readFindingOrigins(review).get(review.findings[0]!.id)).toEqual({ round: 2 });
  });
});

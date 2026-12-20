import { describe, expect, it } from "vitest";
import {
  lastActivity,
  moveProjectLocal,
  nextPosition,
  readLocation,
  sameLocation,
  sortProjects,
  cardHref,
  cardState,
  cardStateTitle,
  locationHref,
  wantsReviewPanel,
  withoutReviewFlag,
  writeLocation,
} from "@/features/board/lib/board";
import type { BoardCard, BoardProject } from "@/features/board/api";
import type { CardColumn } from "@/api/types";

function card(overrides: Partial<BoardCard> & { id: string }): BoardCard {
  return {
    projectId: "p1",
    title: overrides.id,
    column: "backlog" as CardColumn,
    position: 0,
    // Derived server-side from the id and the title; fixtures mirror that shape.
    tmuxSession: `card-${overrides.id}`,
    worktreeSlug: overrides.id,
    createdAt: 1_000,
    ...overrides,
  };
}

function project(overrides: Partial<BoardProject> & { id: string }): BoardProject {
  return { name: overrides.id, baseBranch: "dev", position: 0, createdAt: 1_000, ...overrides };
}

describe("nextPosition", () => {
  it("is one past the highest position in the target column", () => {
    const cards = [
      card({ id: "a", column: "done", position: 0 }),
      card({ id: "b", column: "done", position: 4 }),
      card({ id: "c", column: "backlog", position: 9 }),
    ];
    expect(nextPosition(cards, "done")).toBe(5);
  });

  it("is 0 for an empty column", () => {
    expect(nextPosition([card({ id: "a", column: "backlog" })], "done")).toBe(0);
  });
});

describe("cardState", () => {
  const kind = (o: Partial<BoardCard>) => cardState(card({ id: "a", ...o }))?.kind ?? null;

  it("has no state for a card that was never opened", () => {
    expect(kind({})).toBeNull();
  });

  it("is idle — never blank — for a live session that has not reported yet", () => {
    expect(kind({ column: "waiting", openedAt: 1 })).toBe("idle");
  });

  it("is working while the hook says so", () => {
    expect(cardState(card({ id: "a", status: "working", openedAt: 1 }))).toEqual({
      kind: "working",
      label: "Working",
    });
  });

  it("is a neutral 'your turn' when the turn ended and the agent said nothing", () => {
    expect(kind({ status: "waiting", openedAt: 1 })).toBe("your_turn");
  });

  it("takes the agent's own report once the turn is over, summary included", () => {
    expect(kind({ status: "waiting", openedAt: 1, declaredState: "needs_me" })).toBe("needs_me");
    expect(kind({ status: "waiting", openedAt: 1, declaredState: "blocked" })).toBe("blocked");
    const ready = cardState(
      card({ id: "a", status: "waiting", openedAt: 1, declaredState: "ready", declaredSummary: " PR #9 aberto " }),
    );
    expect(ready).toMatchObject({ kind: "ready", summary: "PR #9 aberto" });
    expect(cardStateTitle(ready!)).toBe(`${ready!.label}\nPR #9 aberto`);
  });

  it("ignores a declared 'working' — the hook is the one that knows whether a turn is running", () => {
    expect(kind({ status: "waiting", openedAt: 1, declaredState: "working" })).toBe("your_turn");
  });

  it("lets a running turn beat a report and a pending pause", () => {
    expect(kind({ status: "working", openedAt: 1, declaredState: "ready" })).toBe("working");
    expect(kind({ status: "working", openedAt: 1, column: "paused" })).toBe("working");
  });

  it("is needs_me while the running turn waits on a decision (question or permission card open)", () => {
    expect(cardState(card({ id: "a", status: "working", openedAt: 1, awaitingDecisionAt: 9 }))).toEqual({
      kind: "needs_me",
      label: "Needs you — the agent is waiting for a decision",
    });
    // Decided: the stamp comes off and the turn goes on — back to the spinner.
    expect(kind({ status: "working", openedAt: 1, awaitingDecisionAt: null })).toBe("working");
    // Nothing runs behind a hibernated card, whatever was pending.
    expect(kind({ status: "working", openedAt: 1, hibernatedAt: 5, awaitingDecisionAt: 9 })).toBe("hibernated");
  });

  it("is needs_me when a deploy left the question card open and the turn ended (status waiting, decision stamp)", () => {
    expect(kind({ status: "waiting", openedAt: 1, awaitingDecisionAt: 9 })).toBe("needs_me");
    expect(kind({ status: "waiting", openedAt: 1, hibernatedAt: 5, awaitingDecisionAt: 9 })).toBe("needs_me");
    expect(kind({ status: "waiting", openedAt: 1, declaredState: "ready", awaitingDecisionAt: 9 })).toBe("needs_me");
    expect(kind({ column: "done", openedAt: 1, awaitingDecisionAt: 9 })).toBe("done");
    expect(kind({ column: "paused", openedAt: 1, pausedAt: 2, awaitingDecisionAt: 9 })).toBe("paused");
  });

  it("is needs_me once the turn ENDED on a question to the person — the chat's pending-decisions tray", () => {
    // Production, 2026-10-27 (card 37fa689a): "Quer que eu abra um PR pequeno…?" in the tray, and the
    // sidebar drew the neutral your-turn circle.
    expect(cardState(card({ id: "a", status: "waiting", openedAt: 1, pendingQuestionAt: 9 }))).toEqual({
      kind: "needs_me",
      label: "Needs you — the agent is waiting for a decision",
    });
    // A cold session still has the question waiting on the person.
    expect(kind({ status: "waiting", openedAt: 1, hibernatedAt: 5, pendingQuestionAt: 9 })).toBe("needs_me");
    // The agent saying "ready" and then asking is still asking.
    expect(kind({ status: "waiting", openedAt: 1, declaredState: "ready", pendingQuestionAt: 9 })).toBe("needs_me");
    // Its own needs-me/blocked carries a summary, so that one stays.
    expect(cardState(card({ id: "a", status: "waiting", openedAt: 1, declaredState: "needs_me", declaredSummary: "aprovar o PR", pendingQuestionAt: 9 })))
      .toMatchObject({ kind: "needs_me", summary: "aprovar o PR" });
    expect(kind({ status: "waiting", openedAt: 1, declaredState: "blocked", pendingQuestionAt: 9 })).toBe("blocked");
    // A new turn running is not waiting on anyone; the person's own filing wins.
    expect(kind({ status: "working", openedAt: 1, pendingQuestionAt: 9 })).toBe("working");
    expect(kind({ column: "done", openedAt: 1, pendingQuestionAt: 9 })).toBe("done");
    expect(kind({ column: "paused", openedAt: 1, pausedAt: 2, pendingQuestionAt: 9 })).toBe("paused");
    expect(kind({ column: "paused", openedAt: 1, pausedAt: 2, hibernatedAt: 5, pendingQuestionAt: 9 })).toBe("hibernated");
    // Answered: back to the neutral circle.
    expect(kind({ status: "waiting", openedAt: 1, pendingQuestionAt: null })).toBe("your_turn");
  });

  it("puts the user's filing over the agent's report", () => {
    expect(kind({ column: "done", openedAt: 1, declaredState: "needs_me" })).toBe("done");
    expect(kind({ column: "paused", openedAt: 1, pausedAt: 2, declaredState: "ready" })).toBe("paused");
  });

  it("is hibernated whatever the last status said — nothing runs behind it", () => {
    expect(kind({ status: "waiting", openedAt: 1, hibernatedAt: 5 })).toBe("hibernated");
    expect(kind({ status: "working", openedAt: 1, hibernatedAt: 5 })).toBe("hibernated");
  });
});

describe("recency", () => {
  it("takes the latest stamp the card carries: status, open, pause, hibernate, creation", () => {
    expect(lastActivity(card({ id: "a", statusAt: 2_005, openedAt: 2_009 }))).toBe(2_009);
    // Pausing/hibernating clears statusAt on the server; the stamp of the kill is the stand-in.
    expect(lastActivity(card({ id: "a", openedAt: 2_009, pausedAt: 2_020 }))).toBe(2_020);
    expect(lastActivity(card({ id: "a", openedAt: 2_009, hibernatedAt: 2_030 }))).toBe(2_030);
    // A card that was only just written down counts as touched at creation, not never.
    expect(lastActivity(card({ id: "a" }))).toBe(1_000);
  });

});

describe("locationHref", () => {
  it("is a relative query string, so every card is a real link", () => {
    expect(cardHref("p1", "c2")).toBe("?project=p1&card=c2");
    expect(locationHref({ projectId: "p1", cardId: null })).toBe("?project=p1");
  });

  it("is the aggregated board when nothing is selected", () => {
    expect(locationHref({ projectId: null, cardId: null })).toBe("?");
  });

  it("escapes an id rather than pasting it in raw", () => {
    expect(cardHref("a b", "c/d")).toBe("?project=a+b&card=c%2Fd");
  });
});

describe("the review flag of a card link", () => {
  it("cardHref carries ?review=1 only when asked, after the card", () => {
    expect(cardHref("p1", "c2", { review: true })).toBe("?project=p1&card=c2&review=1");
    expect(cardHref("p1", "c2", { review: false })).toBe("?project=p1&card=c2");
  });

  it("the flag is not part of the location: the board still reads the same project and card", () => {
    const params = new URLSearchParams("project=p1&card=c2&review=1");
    expect(readLocation(params)).toEqual({ projectId: "p1", cardId: "c2" });
  });

  it("wantsReviewPanel is true only for the card the URL names", () => {
    const params = new URLSearchParams("project=p1&card=c2&review=1");
    expect(wantsReviewPanel(params, "c2")).toBe(true);
    expect(wantsReviewPanel(params, "c3")).toBe(false);
    expect(wantsReviewPanel(new URLSearchParams("project=p1&card=c2"), "c2")).toBe(false);
    expect(wantsReviewPanel(new URLSearchParams("project=p1&card=c2&review=0"), "c2")).toBe(false);
    // A card without a project is not addressable (see readLocation): no flag either.
    expect(wantsReviewPanel(new URLSearchParams("card=c2&review=1"), "c2")).toBe(false);
  });

  it("withoutReviewFlag drops the flag and keeps everything else", () => {
    const next = withoutReviewFlag(new URLSearchParams("project=p1&card=c2&review=1&x=y"));
    expect(next.toString()).toBe("project=p1&card=c2&x=y");
  });
});

describe("sortProjects", () => {
  it("orders by position and falls back to creation for a project written before it existed", () => {
    // "legacy" has no `position` at all — a document written before the field existed.
    const legacy = { ...project({ id: "legacy", createdAt: 1 }) } as Partial<BoardProject> & { id: string };
    delete legacy.position;
    const projects = [
      legacy as BoardProject,
      project({ id: "second", position: 1, createdAt: 50 }),
      project({ id: "first", position: 0, createdAt: 99 }),
    ];
    expect(sortProjects(projects).map((p) => p.id)).toEqual(["first", "second", "legacy"]);
  });
});

describe("moveProjectLocal", () => {
  const projects = [
    project({ id: "a", position: 0 }),
    project({ id: "b", position: 1 }),
    project({ id: "c", position: 2 }),
  ];

  it("renumbers 0..n-1 so the optimistic list matches what the server returns", () => {
    const next = moveProjectLocal(projects, "c", 0);
    expect(next.map((p) => p.id)).toEqual(["c", "a", "b"]);
    expect(next.map((p) => p.position)).toEqual([0, 1, 2]);
  });

  it("clamps an index past the end", () => {
    expect(moveProjectLocal(projects, "a", 99).map((p) => p.id)).toEqual(["b", "c", "a"]);
  });

  it("returns the input unchanged for an unknown id", () => {
    expect(moveProjectLocal(projects, "nope", 0)).toBe(projects);
  });

  it("does not mutate the input", () => {
    moveProjectLocal(projects, "c", 0);
    expect(projects.map((p) => p.id)).toEqual(["a", "b", "c"]);
  });
});

describe("deep links", () => {
  it("round-trips a project and a card", () => {
    const params = writeLocation({ projectId: "p1", cardId: "c1" });
    expect(params.toString()).toBe("project=p1&card=c1");
    expect(readLocation(params)).toEqual({ projectId: "p1", cardId: "c1" });
  });

  it("keeps a bare project", () => {
    expect(readLocation(writeLocation({ projectId: "p1", cardId: null }))).toEqual({
      projectId: "p1",
      cardId: null,
    });
  });

  it("ignores a card with no project — the terminal view needs both", () => {
    expect(readLocation(new URLSearchParams("card=c1"))).toEqual({ projectId: null, cardId: null });
    expect(writeLocation({ projectId: null, cardId: "c1" }).toString()).toBe("");
  });

  it("treats blank values as absent", () => {
    expect(readLocation(new URLSearchParams("project=%20&card=c1"))).toEqual({
      projectId: null,
      cardId: null,
    });
  });

  it("compares locations", () => {
    expect(sameLocation({ projectId: "p", cardId: null }, { projectId: "p", cardId: null })).toBe(true);
    expect(sameLocation({ projectId: "p", cardId: "a" }, { projectId: "p", cardId: "b" })).toBe(false);
  });
});

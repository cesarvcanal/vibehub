import { describe, expect, it } from "vitest";
import {
  ACCOUNT_USAGE_KEY,
  cardSessionKey,
  cardUsageKey,
  isCardUsageKey,
  IMPLICIT_MODEL,
  implicitModelTitle,
  accountInUseName,
  cardNeedsOpen,
  cardOpensInstantly,
  cardRunnerHint,
  mcpSecretNames,
  mcpSecretStatus,
  modelInUse,
  effortInUse,
  whitelistModel,
} from "@/features/board/api";
import type { BoardAccount, BoardCard, BoardMcp } from "@/features/board/api";
import type { CardSessionInfo } from "@/api/types";

function mcp(overrides: Partial<BoardMcp> & { id: string }): BoardMcp {
  return { name: overrides.id, kind: "stdio", ...overrides };
}

/**
 * The status badge is the only thing standing between "this MCP is configured" and an agent that
 * gets stuck on a 401 twenty minutes into a task. The rule that matters: anything not *known* to
 * have a value counts as missing.
 */
describe("mcpSecretNames", () => {
  it("reads env vars for stdio and headers for http/sse", () => {
    expect(mcpSecretNames(mcp({ id: "a", envKeys: ["TOKEN"] }))).toEqual(["TOKEN"]);
    expect(mcpSecretNames(mcp({ id: "b", kind: "http", headerKeys: ["Authorization"] }))).toEqual([
      "Authorization",
    ]);
  });

  it("declares nothing when the server takes no secrets", () => {
    expect(mcpSecretNames(mcp({ id: "c" }))).toEqual([]);
  });
});

describe("mcpSecretStatus", () => {
  it("is ready when every declared name has a value in the vault", () => {
    const status = mcpSecretStatus(mcp({ id: "m", envKeys: ["A", "B"] }), { A: true, B: true });
    expect(status).toMatchObject({ ready: true, none: false, missing: [] });
    expect(status.names).toEqual(["A", "B"]);
  });

  it("names exactly the ones still empty, in declaration order", () => {
    const status = mcpSecretStatus(mcp({ id: "m", envKeys: ["A", "B", "C"] }), { B: true });
    expect(status.missing).toEqual(["A", "C"]);
    expect(status.ready).toBe(false);
  });

  it("treats a name the server never mentioned as MISSING, not as fine", () => {
    // The safe default for "unknown" is the one that makes you look at it.
    expect(mcpSecretStatus(mcp({ id: "m", envKeys: ["TOKEN"] }), {}).missing).toEqual(["TOKEN"]);
    expect(mcpSecretStatus(mcp({ id: "m", envKeys: ["TOKEN"] }), undefined).missing).toEqual([
      "TOKEN",
    ]);
  });

  it("treats an explicit false the same as an absent name", () => {
    expect(mcpSecretStatus(mcp({ id: "m", envKeys: ["TOKEN"] }), { TOKEN: false }).ready).toBe(false);
  });

  it("has no status at all when nothing is declared — not a green tick", () => {
    // Green would claim "configured" about a server that was never asked for anything.
    const status = mcpSecretStatus(mcp({ id: "m" }), {});
    expect(status.none).toBe(true);
    expect(status.ready).toBe(false);
    expect(status.missing).toEqual([]);
  });

  it("covers headers the same way as env vars", () => {
    const http = mcp({ id: "m", kind: "http", headerKeys: ["Authorization", "X-Key"] });
    expect(mcpSecretStatus(http, { Authorization: true }).missing).toEqual(["X-Key"]);
  });
});


/* --------------------------------------------------------------- the pills */

function session(overrides: Partial<CardSessionInfo> = {}): CardSessionInfo {
  return { model: null, modelLabel: null, effort: null, account: { slug: null, name: "" }, situation: "waiting", ...overrides };
}

/**
 * The pills answer one question: what am I talking to RIGHT NOW. "Default model" and "(inherited)"
 * answered a different one — what somebody typed into this card — which is never what is being
 * asked while a terminal is running.
 */
describe("modelInUse", () => {
  it("prefers the LIVE session over the card's pin: the bar is about the conversation on screen", () => {
    // The bug it answers: the bar read "Opus" (the pin) while every reply came from Fable, because
    // a pin only reaches Claude when the process starts. The pin is a promise; the session is a fact.
    expect(modelInUse({ model: "haiku" }, session({ model: "claude-opus-5-5", modelLabel: "Opus 5.5" }))).toEqual({
      id: "claude-opus-5-5",
      label: "Opus 5.5",
    });
  });

  it("falls back to the pin for a card whose session has not answered yet", () => {
    expect(modelInUse({ model: "haiku" }, session({ model: null }))).toEqual({ id: "haiku", label: "Haiku" });
  });

  it("reads the live transcript when the card pins nothing", () => {
    expect(modelInUse({ model: null }, session({ model: "claude-opus-5", modelLabel: "Opus 5" }))).toEqual({
      id: "claude-opus-5",
      label: "Opus 5",
    });
  });

  it("names an unlisted model from the server's label, and falls back to the raw id", () => {
    expect(modelInUse(null, session({ model: "claude-x-9", modelLabel: "Experimental" })).label).toBe(
      "Experimental",
    );
    expect(modelInUse(null, session({ model: "claude-x-9" })).label).toBe("claude-x-9");
  });

  it("assumes Claude Code's own default before the first reply, and flags it as an assumption", () => {
    // Never "Default model": a name plus a title saying it is unconfirmed beats a non-answer.
    expect(modelInUse(null, null)).toEqual({
      id: IMPLICIT_MODEL.id,
      label: IMPLICIT_MODEL.label,
      title: implicitModelTitle(),
    });
    expect(IMPLICIT_MODEL.label).toBe("Opus");
  });

  it("treats an empty pin as no pin at all", () => {
    expect(modelInUse({ model: "   " }, session({ model: "claude-sonnet-5" })).id).toBe("claude-sonnet-5");
  });

  it("the server's label carries the VERSION, so it wins over the bare family name", () => {
    // The pin is a family alias: "Opus" alone cannot say whether it already moved to the new release.
    expect(modelInUse(null, session({ model: "claude-sonnet-5-5", modelLabel: "Sonnet 5.5" })).label).toBe("Sonnet 5.5");
    // Without a server label, the family still names it.
    expect(modelInUse(null, session({ model: "opus" })).label).toBe("Opus");
    expect(modelInUse(null, session({ model: "claude-sonnet-5-20260101" })).label).toBe("Sonnet");
  });
});

describe("effortInUse", () => {
  it("ticks the level the session RUNS on, even when the card pins nothing", () => {
    expect(effortInUse({ effort: null }, session({ effort: "medium" }))).toBe("medium");
  });

  it("the server's reading beats the pin (it already weighs a fresh pin against the transcript)", () => {
    expect(effortInUse({ effort: "max" }, session({ effort: "low" }))).toBe("low");
  });

  it("falls back to the pin while there is no reading; nothing at all is unknown, not a guess", () => {
    expect(effortInUse({ effort: "high" }, session({ effort: null }))).toBe("high");
    expect(effortInUse({ effort: "high" }, null)).toBe("high");
    expect(effortInUse(null, session())).toBeUndefined();
  });

  it("ignores a level the menu does not know", () => {
    expect(effortInUse({ effort: "low" }, session({ effort: "turbo" }))).toBe("low");
  });
});

describe("whitelistModel", () => {
  it("maps an alias, a versioned id and a dated id onto the FAMILY row of the menu", () => {
    // Without this the menu grew a SECOND, checked "Opus" underneath the real one.
    expect(whitelistModel("opus")?.id).toBe("opus");
    expect(whitelistModel("claude-opus-5-5")?.id).toBe("opus");
    expect(whitelistModel("claude-opus-4-5-20251101")?.id).toBe("opus");
    expect(whitelistModel("claude-haiku-4-5")?.id).toBe("haiku");
  });

  it("answers nothing for a model no row stands for", () => {
    expect(whitelistModel("claude-x-9")).toBeUndefined();
    expect(whitelistModel("")).toBeUndefined();
    expect(whitelistModel(null)).toBeUndefined();
  });
});

describe("accountInUseName", () => {
  const accounts: BoardAccount[] = [{ slug: "personal", name: "Personal", createdAt: 1 }];

  it("takes the effective account the server resolved, whatever the card says", () => {
    expect(accountInUseName(null, session({ account: { slug: "work", name: "Work" } }), accounts, "Main")).toBe(
      "Work",
    );
  });

  it("names the pinned account when the session has not answered", () => {
    expect(accountInUseName({ accountSlug: "personal" }, null, accounts, "Main")).toBe("Personal");
    // A slug with no account record left is still better than a blank pill.
    expect(accountInUseName({ accountSlug: "gone" }, null, accounts, "Main")).toBe("gone");
  });

  it("falls back to what the card inherits, with no suffix attached", () => {
    expect(accountInUseName(null, null, accounts, "Main")).toBe("Main");
  });
});

describe("cardRunnerHint", () => {
  it("is the footer line that became a tooltip", () => {
    const card = {
      id: "c1",
      projectId: "p1",
      title: "t",
      column: "working",
      base: "dev",
      worktreeSlug: "fix-the-totals-abcd",
      tmuxSession: "card-abcdef12",
      createdAt: 1,
    } as BoardCard;
    expect(cardRunnerHint(card)).toBe("card/fix-the-totals-abcd · base dev · tmux card-abcdef12");
  });

  it("drops the pieces the runner has not written yet rather than printing blanks", () => {
    expect(cardRunnerHint({ id: "c", projectId: "p", title: "t", column: "backlog", base: "dev", createdAt: 1 } as BoardCard)).toBe(
      "base dev",
    );
    expect(cardRunnerHint(undefined)).toBe("");
  });
});

describe("cardNeedsOpen", () => {
  const base = { id: "c1", projectId: "p1", title: "t", base: "dev", createdAt: 1 };
  const c = (over: Partial<BoardCard>): BoardCard => ({ ...base, column: "working", ...over } as BoardCard);

  it("says NO for a card that is already open and live — the runner has nothing to do", () => {
    // The call is a provisioning script, serialized per project. Asking for it on a card that needs
    // nothing is what makes the card that DOES need it wait.
    expect(cardNeedsOpen(c({ openedAt: 10 }))).toBe(false);
    expect(cardNeedsOpen(c({ openedAt: 10, column: "waiting" }))).toBe(false);
    expect(cardNeedsOpen(c({ openedAt: 10, column: "done" }))).toBe(false);
  });

  it("says YES when there is something to build or to revive", () => {
    expect(cardNeedsOpen(c({ column: "backlog" }))).toBe(true); // never opened
    expect(cardNeedsOpen(c({ openedAt: 10, pausedAt: 20, column: "paused" }))).toBe(true);
    expect(cardNeedsOpen(c({ openedAt: 10, hibernatedAt: 30 }))).toBe(true);
    // Opening a backlog card is what moves it to `waiting`: a real change, even with a session.
    expect(cardNeedsOpen(c({ openedAt: 10, column: "backlog" }))).toBe(true);
  });

  it("says YES when nothing is known — the server decides, not a guess here", () => {
    expect(cardNeedsOpen(undefined)).toBe(true);
    expect(cardNeedsOpen(null)).toBe(true);
  });

  it("is not the same question as `cardOpensInstantly`", () => {
    // A paused card attaches instantly (its worktree is there) AND needs the open (its session is
    // not). Collapsing the two is how one of them ends up wrong.
    const paused = c({ openedAt: 10, pausedAt: 20, column: "paused" });
    expect(cardOpensInstantly(paused)).toBe(true);
    expect(cardNeedsOpen(paused)).toBe(true);
  });
});

describe("isCardUsageKey", () => {
  it.each([
    ["o uso de um card", cardUsageKey("card-1"), true],
    ["a sessão de um card", cardSessionKey("card-1"), false],
    ["o uso de todas as contas", ACCOUNT_USAGE_KEY, false],
  ])("%s", (_label, queryKey, expected) => {
    expect(isCardUsageKey(queryKey)).toBe(expected);
  });
});

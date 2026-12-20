import { describe, it, expect, onTestFinished } from "vitest";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cardOwnerService } from "./cardOwner.service.js";

const USERS = [
  { id: "user-creator", username: "creator", createdAt: "2026-01-01T00:00:00.000Z" },
  { id: "user-helper", username: "helper", createdAt: "2026-01-01T00:00:00.000Z" },
];
const AFTER_USERS_EXIST = Date.parse("2026-06-01T00:00:00.000Z");
const CARDS = [
  { id: "card-owned", title: "já tem dono", ownerUserId: "user-helper" },
  { id: "card-message", title: "primeira mensagem", participantUserIds: ["user-helper"] },
  { id: "card-participant", title: "primeiro participante", participantUserIds: ["user-removed", "user-helper"], actorUserId: "user-creator" },
  { id: "card-actor", title: "última ordem", actorUserId: "user-creator" },
  { id: "card-orphan", title: "ninguém", actorUserId: "user-removed" },
];

function writeInstallCopy(): { boardFile: string; usersFile: string; provenanceDir: string; dataDir: string } {
  const dataDir = mkdtempSync(join(tmpdir(), "vibehub-owner-dry-run-"));
  onTestFinished(() => rmSync(dataDir, { recursive: true, force: true }));
  const provenanceDir = join(dataDir, "provenance");
  mkdirSync(provenanceDir);
  writeFileSync(join(dataDir, "board.json"), JSON.stringify({ projects: [], cards: CARDS }));
  writeFileSync(join(dataDir, "users.json"), JSON.stringify({ users: USERS }));
  const firstMessages = [
    { at: AFTER_USERS_EXIST, key: "x", origin: { kind: "agent", name: "outro card" } },
    { at: AFTER_USERS_EXIST + 1, key: "x", origin: { kind: "user", name: "creator" } },
  ];
  writeFileSync(join(provenanceDir, "card-message.ndjson"), `${firstMessages.map((entry) => JSON.stringify(entry)).join("\n")}\n{"torn`);
  return { boardFile: join(dataDir, "board.json"), usersFile: join(dataDir, "users.json"), provenanceDir, dataDir };
}

describe("simulação do dono dos cards antigos", () => {
  it("lista cada card sem dono com o dono resolvido e a origem, e a contagem por dono", async () => {
    const copy = writeInstallCopy();

    const report = await cardOwnerService.describeDryRunOfFiles(copy.boardFile, copy.usersFile, copy.provenanceDir);

    expect(report.split("\n")).toEqual([
      "cards: 5 · already owned: 1 · to resolve: 4",
      "",
      "card\tsource\towner\ttitle",
      "card-message\tfirst-message\tcreator [user-creator]\tprimeira mensagem",
      "card-participant\tparticipant\thelper [user-helper]\tprimeiro participante",
      "card-actor\tactor\tcreator [user-creator]\túltima ordem",
      "card-orphan\tnone\t(no owner)\tninguém",
      "",
      "cards\towner",
      "2\tcreator [user-creator]",
      "1\thelper [user-helper]",
      "1\t(no owner)",
    ]);
  });

  it("a simulação não grava nem cria arquivo na cópia dos dados", async () => {
    const copy = writeInstallCopy();
    const boardBefore = readFileSync(copy.boardFile, "utf8");

    await cardOwnerService.describeDryRunOfFiles(copy.boardFile, copy.usersFile, copy.provenanceDir);

    expect(readFileSync(copy.boardFile, "utf8")).toBe(boardBefore);
    expect(readdirSync(copy.dataDir).sort()).toEqual(["board.json", "provenance", "users.json"]);
  });
});

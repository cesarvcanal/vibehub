import { describe, it, expect, onTestFinished } from "vitest";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cardOwnerService } from "./cardOwner.service.js";

const USERS = [
  { id: "user-creator", username: "creator", role: "owner", createdAt: "2026-01-01T00:00:00.000Z" },
  { id: "user-helper", username: "helper", role: "owner", createdAt: "2026-01-01T00:00:00.000Z" },
  { id: "user-former", username: "former", role: "member", createdAt: "2026-01-01T00:00:00.000Z" },
  { id: "user-worker", username: "worker", role: "member", createdAt: "2026-01-01T00:00:00.000Z" },
];
const AFTER_USERS_EXIST = Date.parse("2026-06-01T00:00:00.000Z");
const CARDS = [
  { id: "card-owned", projectId: "project-1", title: "já tem dono", ownerUserId: "user-helper" },
  { id: "card-ownerless", projectId: "project-1", title: "já resolvido sem dono", ownerUserId: null, actorUserId: "user-creator" },
  { id: "card-message", projectId: "project-1", title: "primeira mensagem", participantUserIds: ["user-helper"] },
  { id: "card-participant", projectId: "project-1", title: "primeiro participante", participantUserIds: ["user-removed", "user-helper"], actorUserId: "user-creator" },
  { id: "card-actor", projectId: "project-1", title: "última ordem", actorUserId: "user-creator" },
  { id: "card-orphan", projectId: "project-1", title: "ninguém", actorUserId: "user-removed" },
  { id: "card-lost", projectId: "project-1", title: "membro perdeu o acesso", participantUserIds: ["user-former", "user-worker", "user-helper"] },
  { id: "card-shared", projectId: "project-1", title: "membro trabalha nele", participantUserIds: ["user-former", "user-worker", "user-helper"] },
  { id: "card-nobody", projectId: "project-1", title: "só quem perdeu o acesso", actorUserId: "user-former" },
  { id: "card-project", projectId: "project-1", title: "membro trabalhava pelo projeto", actorUserId: "user-worker" },
];
const SHARES = [
  { kind: "project", targetId: "project-1", userId: "user-worker", level: "work" },
  { kind: "card", targetId: "card-shared", userId: "user-worker", level: "work" },
  { kind: "card", targetId: "card-lost", userId: "user-worker", level: "view" },
];

function writeInstallCopy(): { boardFile: string; usersFile: string; provenanceDir: string; dataDir: string } {
  const dataDir = mkdtempSync(join(tmpdir(), "vibehub-owner-dry-run-"));
  onTestFinished(() => rmSync(dataDir, { recursive: true, force: true }));
  const provenanceDir = join(dataDir, "provenance");
  mkdirSync(provenanceDir);
  writeFileSync(join(dataDir, "board.json"), JSON.stringify({ projects: [], cards: CARDS, shares: SHARES }));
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
      "cards: 10 · already resolved: 2 · to resolve: 8",
      "",
      "card\tsource\towner\tmember candidates (never made owner)\ttitle",
      "card-message\tfirst-message\tcreator [user-creator]\t-\tprimeira mensagem",
      "card-participant\tparticipant\thelper [user-helper]\t-\tprimeiro participante",
      "card-actor\tactor\tcreator [user-creator]\t-\túltima ordem",
      "card-orphan\tnone\t(no owner)\t-\tninguém",
      "card-lost\tparticipant\thelper [user-helper]\tformer [user-former], worker [user-worker]\tmembro perdeu o acesso",
      "card-shared\tparticipant\thelper [user-helper]\tformer [user-former], worker [user-worker]\tmembro trabalha nele",
      "card-nobody\tnone\t(no owner)\tformer [user-former]\tsó quem perdeu o acesso",
      "card-project\tnone\t(no owner)\tworker [user-worker]\tmembro trabalhava pelo projeto",
      "",
      "cards\towner",
      "2\tcreator [user-creator]",
      "3\thelper [user-helper]",
      "3\t(no owner)",
      "",
      "card shares to create (member candidates who worked through the project share; open reviews not simulated)",
      "card\tmember",
      "card-project\tworker [user-worker]",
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

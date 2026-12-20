import { cardOwnerService } from "../src/services/board/cardOwner.service.js";

const [boardFile, usersFile, provenanceDir] = process.argv.slice(2);
if (!boardFile || !usersFile || !provenanceDir) {
  process.stderr.write("usage: npx tsx scripts/cardOwnerDryRun.ts <board.json> <users.json> <provenance dir>\n");
  process.exit(2);
}
process.stdout.write(`${await cardOwnerService.describeDryRunOfFiles(boardFile, usersFile, provenanceDir)}\n`);

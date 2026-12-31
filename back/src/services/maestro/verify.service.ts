import { CONTAINER_DEADLINE_MARGIN_MS, assertSafeRemotePath, containerScriptCommand, hostExecutor, shQuote } from "../../runtime/host.js";
import { config } from "../../config/env.js";
import { testWorkerExports } from "../../runtime/testWorkers.js";
import { SKIP_TEST_QUEUE_EXPORT } from "../../runtime/testQueue.script.js";
import { assertBranchName } from "../board/registry.js";
import { CREATE_CARD_TMPDIR, cardTmpDir, cardTmpEnv } from "../board/cardTmp.js";
import { CARD_ID_RE } from "../board/cardId.js";
import { logger } from "../../utils/logger.js";
import { FULL_SHA_RE, OUTPUT_TAIL_BYTES, cleanOutput, buildDecodeCommand, ghTokenPreamble } from "./runnerScript.js";

export interface GateResult {
  passed: boolean;
  output: string;
  noVerifyScript?: true;
  notRun?: true;
  pending?: true;
  conflict?: true;
}

export interface VerifyTarget {
  cardId: string;
  cwd: string;
  token: string;
  prUrl: string;
  sha: string;
  base: string;
}

export interface VerificationRun {
  done: Promise<GateResult>;
  settled?: GateResult;
  settledAt?: number;
}

const VERIFY_SCRIPT_NAME = "verify:changed";
export const VERIFY_TIMEOUT_MS = 20 * 60_000;
export const VERIFY_WRAP_UP_SECONDS = 30;
const VERIFY_RESULT_TTL_MS = 6 * 60 * 60_000;
const KILLED_BY_TIMEOUT_EXIT_CODE = 137;
const MARKER = "__VIBEHUB_VERIFY__";

export const NO_VERIFY_SCRIPT_OUTPUT =
  `o repositório não tem o script ${VERIFY_SCRIPT_NAME} nem um workflow do GitHub Actions que rode em pull_request: ` +
  `adicione o script ${VERIFY_SCRIPT_NAME} ao package.json da raiz, ou um workflow de CI, que o vibehub passa a esperar no lugar dele. ` +
  `O vibehub roda \`npm run ${VERIFY_SCRIPT_NAME} -- origin/<base>\` no commit que vai entrar e só mergeia com ele verde ` +
  "(código de saída 0); o script recebe a branch base e decide o que verificar do que mudou (lint, tipos, testes afetados, build).";

export function verifyCommandLine(base: string): string {
  return `npm run ${VERIFY_SCRIPT_NAME} -- origin/${base}`;
}

export function verifyLogPath(cardId: string, sha: string, base: string): string {
  return `${cardTmpDir(cardId)}/verify-changed-${encodeURIComponent(base)}-${sha.toLowerCase()}.log`;
}

function formatDuration(seconds: number): string {
  return `${Math.floor(seconds / 60)} min ${seconds % 60} s`;
}

export const verifyService = {
  buildVerifyScript(containerName: string, target: VerifyTarget, timeoutMs: number = VERIFY_TIMEOUT_MS): string {
    assertSafeRemotePath(target.cwd);
    if (!FULL_SHA_RE.test(target.sha)) throw new Error("the verification is held to a full commit sha");
    if (!CARD_ID_RE.test(target.cardId)) throw new Error(`invalid card id for the verification: '${target.cardId}'`);
    const base = assertBranchName(target.base);
    const sha = target.sha.toLowerCase();
    const verifySeconds = Math.floor((timeoutMs - CONTAINER_DEADLINE_MARGIN_MS) / 1000) - VERIFY_WRAP_UP_SECONDS;
    if (verifySeconds < 1) throw new Error(`timeout too short for the verification: ${timeoutMs}ms`);
    const pin = shQuote(sha);
    const pr = shQuote(target.prUrl);
    const onPinnedCommit = `{ [ "$(git rev-parse HEAD 2>/dev/null)" = ${pin} ] && [ -z "$(git status --porcelain --untracked-files=no 2>&1)" ]; }`;
    const readPackageScripts =
      `const fs = require("fs"); if (!fs.existsSync("package.json")) process.exit(1); ` +
      `const readPackage = () => { try { return JSON.parse(fs.readFileSync("package.json", "utf8")); } catch (error) { console.log(String(error.message).split("\\n")[0]); process.exit(2); } }; ` +
      `const scripts = readPackage().scripts; process.exit(typeof scripts?.[process.argv[1]] === "string" ? 0 : 1)`;
    const commentHeader = `**Verificação do vibehub: verde** no commit \`${sha.slice(0, 7)}\`\n\n- Comando: \`${verifyCommandLine(base)}\`\n`;
    const ciChecksJq = 'map(.name + ": " + .bucket) | join(", ")';
    const body = [
      ...ghTokenPreamble(target.token),
      `VERIFY_DEADLINE=$(( $(date +%s) + ${verifySeconds} ))`,
      `cd ${shQuote(target.cwd)} || { echo "${MARKER} error"; exit 0; }`,
      `export VIBEHUB_CARD_ID=${shQuote(target.cardId)}`,
      ...cardTmpEnv(target.cardId).map(([name, value]) => `export ${name}=${shQuote(value)}`),
      CREATE_CARD_TMPDIR.trim(),
      `VERIFY_LOG=${shQuote(verifyLogPath(target.cardId, sha, base))}`,
      `VERIFY_RESULT="$VERIFY_LOG.result"`,
      `exec 9>"$VERIFY_LOG.lock"`,
      `if ! flock -n 9; then`,
      `  WAIT_START=$(date +%s)`,
      `  flock 9`,
      `  if [ -f "$VERIFY_RESULT" ] && [ "$(stat -c %Y "$VERIFY_RESULT")" -ge "$WAIT_START" ]; then`,
      `    cat "$VERIFY_RESULT"; exit 0`,
      `  fi`,
      `fi`,
      `(`,
      `exec 9>&-`,
      `if ! ${onPinnedCommit}; then`,
      `  echo "${MARKER} off_commit $(git rev-parse HEAD 2>/dev/null)"; git status --porcelain --untracked-files=no 2>&1 | head -n 20; exit 0`,
      `fi`,
      `PACKAGE_ERROR=$(node -e ${shQuote(readPackageScripts)} ${shQuote(VERIFY_SCRIPT_NAME)} </dev/null 2>&1)`,
      `case $? in`,
      `  0) ;;`,
      `  1) echo "${MARKER} missing"; exit 0 ;;`,
      `  *) printf '%s\n' "$PACKAGE_ERROR"; echo "${MARKER} package_unreadable"; exit 0 ;;`,
      `esac`,
      testWorkerExports().trim(),
      SKIP_TEST_QUEUE_EXPORT,
      `VERIFY_START=$(date +%s)`,
      `VERIFY_BUDGET=$(( VERIFY_DEADLINE - VERIFY_START ))`,
      `if [ "$VERIFY_BUDGET" -lt 1 ]; then echo "o prazo da verificação acabou na espera pela anterior do mesmo commit"; exit 0; fi`,
      `env -u GH_TOKEN timeout -s KILL "$VERIFY_BUDGET" npm run ${shQuote(VERIFY_SCRIPT_NAME)} -- ${shQuote(`origin/${base}`)} ` +
        `>"$VERIFY_LOG" 2>&1 </dev/null`,
      `VERIFY_CODE=$?`,
      `VERIFY_SECONDS=$(( $(date +%s) - VERIFY_START ))`,
      `tail -c ${OUTPUT_TAIL_BYTES} "$VERIFY_LOG"; echo`,
      `${onPinnedCommit} || { rm -f "$VERIFY_LOG"; echo "${MARKER} moved"; exit 0; }`,
      `case "$VERIFY_CODE" in`,
      `  0)`,
      `    rm -f "$VERIFY_LOG"`,
      `    CI_CHECKS=$(gh pr checks ${pr} --json name,bucket --jq ${shQuote(ciChecksJq)} 2>/dev/null </dev/null)`,
      `    if { ${buildDecodeCommand(commentHeader)}; printf -- '- Tempo: %d min %d s\\n- Resultado: verde (código de saída 0)\\n' $((VERIFY_SECONDS / 60)) $((VERIFY_SECONDS % 60));`,
      `      [ -z "$CI_CHECKS" ] || printf -- '- CI do GitHub (só informação, não barra o merge): %s\\n' "$CI_CHECKS"; } | gh pr comment ${pr} --body-file - >/dev/null; then`,
      `      echo "${MARKER} commented"`,
      `    fi`,
      `    echo "${MARKER} pass $VERIFY_SECONDS" ;;`,
      `  ${KILLED_BY_TIMEOUT_EXIT_CODE}) echo "${MARKER} timeout $VERIFY_SECONDS" ;;`,
      `  *) echo "${MARKER} fail $VERIFY_CODE $VERIFY_SECONDS" ;;`,
      `esac`,
      `) >"$VERIFY_RESULT.partial" 2>&1`,
      `mv "$VERIFY_RESULT.partial" "$VERIFY_RESULT"`,
      `cat "$VERIFY_RESULT"`,
    ];
    const delimiter = "VIBEHUB_VERIFY";
    return [`${containerScriptCommand(containerName, timeoutMs)} <<'${delimiter}'`, ...body, delimiter].join("\n");
  },
};

export function parseVerifyRun(stdout: string, target: VerifyTarget): GateResult {
  const sha = target.sha.toLowerCase();
  const commit = sha.slice(0, 7);
  const command = verifyCommandLine(target.base);
  const log = cleanOutput(stdout.replace(new RegExp(`^${MARKER} .*$\\n?`, "gm"), "").trim());
  const marker = (name: string) => new RegExp(`^${MARKER} ${name}(?: (.*))?$`, "m").exec(stdout);
  if (marker("missing")) return { passed: false, noVerifyScript: true, output: NO_VERIFY_SCRIPT_OUTPUT };
  if (marker("package_unreadable")) {
    return {
      passed: false,
      output: `não deu para ler o package.json da raiz no commit ${commit}, então o script ${VERIFY_SCRIPT_NAME} não foi procurado: ` +
        `${log}. Corrija o arquivo e entregue de novo.`,
    };
  }
  const offCommit = marker("off_commit");
  if (offCommit) {
    const head = offCommit[1]?.trim();
    return {
      passed: false, notRun: true,
      output: `a verificação roda na worktree do card, e ela não está no commit ${commit} com os arquivos rastreados sem mudança ` +
        `(HEAD em ${head ? head.slice(0, 7) : "?"}): um verde dela não seria desse commit. Commite ou descarte as mudanças, ` +
        `deixe a worktree no commit do PR e peça de novo.${log ? `\n${log}` : ""}`,
    };
  }
  if (marker("moved")) {
    return {
      passed: false, notRun: true,
      output: `a worktree do card saiu do commit ${commit} (ou ganhou mudança em arquivo rastreado) enquanto \`${command}\` rodava: ` +
        "o resultado não seria desse commit. Deixe a worktree parada no commit do PR e peça de novo.",
    };
  }
  const passed = marker("pass");
  if (passed) {
    const commentNote = marker("commented") ? "" : "; o comentário com o resultado não entrou no PR";
    return {
      passed: true,
      output: `\`${command}\` verde no commit ${commit} em ${formatDuration(Number(passed[1]))}${commentNote}`,
    };
  }
  const fullLogNote = `A saída inteira ficou em ${verifyLogPath(target.cardId, sha, target.base)}, no runner. Fim da saída:\n${log}`;
  const timedOut = marker("timeout");
  if (timedOut) {
    return {
      passed: false,
      output: `\`${command}\` passou do prazo no commit ${commit} (${formatDuration(Number(timedOut[1]))}) e foi encerrado, com todos ` +
        `os processos dele mortos no runner. ${fullLogNote}`,
    };
  }
  const failed = marker("fail");
  if (failed) {
    const [code, seconds] = String(failed[1]).split(" ");
    return {
      passed: false,
      output: `\`${command}\` saiu com código ${code} no commit ${commit} em ${formatDuration(Number(seconds))}. ${fullLogNote}`,
    };
  }
  return {
    passed: false, notRun: true,
    output: `a verificação não chegou ao fim no runner (o script parou antes do resultado): não é vermelho do código.${log ? `\n${log}` : ""}`,
  };
}

const verifications = new Map<string, VerificationRun>();
// eslint-disable-next-line no-restricted-syntax -- estado vivo: a cauda da fila única de verificações do runner, trocada a cada pedido
let queue: Promise<unknown> = Promise.resolve();

function forgetOldVerifications(now: number): void {
  for (const [key, run] of verifications) {
    if (run.settledAt !== undefined && now - run.settledAt >= VERIFY_RESULT_TTL_MS) verifications.delete(key);
  }
}

async function runVerification(target: VerifyTarget, queuedAt: number): Promise<GateResult> {
  const startedAt = Date.now();
  const result = await hostExecutor().runScript(verifyService.buildVerifyScript(config.runner.container, target), { timeoutMs: VERIFY_TIMEOUT_MS })
    .then((out) => parseVerifyRun(`${out.stderr ?? ""}${out.stdout}`, target))
    .catch((err: unknown): GateResult => ({
      passed: false, notRun: true, output: `a verificação não chegou a rodar no runner: ${cleanOutput((err as Error).message)}`,
    }));
  logger.info(
    {
      audit: true, action: "maestro.verify", card: target.cardId, sha: target.sha, base: target.base, passed: result.passed,
      ...(result.notRun ? { notRun: true } : {}), ...(result.noVerifyScript ? { noVerifyScript: true } : {}),
      waitedMs: startedAt - queuedAt, durationMs: Date.now() - startedAt,
    },
    "verify:changed ran",
  );
  return result;
}

export function verifyCommit(target: VerifyTarget, opts: { rerunFailed: boolean }): VerificationRun {
  const now = Date.now();
  forgetOldVerifications(now);
  const key = JSON.stringify([target.cardId, target.sha.toLowerCase(), target.base]);
  const current = verifications.get(key);
  const failedBefore = current?.settled !== undefined && !current.settled.passed;
  if (current && !(opts.rerunFailed && failedBefore)) return current;
  const next = queue.then(() => runVerification(target, now));
  queue = next.catch(() => undefined);
  const run: VerificationRun = {
    done: next.then((result) => {
      run.settled = result;
      run.settledAt = Date.now();
      return result;
    }),
  };
  verifications.set(key, run);
  return run;
}

import { describe, it, expect, beforeEach, onTestFinished } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { config } from "../config/env.js";
import {
  buildStatusUrlProbeScript,
  buildRunScript, buildSetupScript, runnerSettingsJson, hookCommand, statusUrl,
} from "./runner.js";

beforeEach(() => {
  config.publicUrl = "http://vibehub:3010";
  config.runner.container = "vibehub-runner";
  config.runner.image = "node:24-bookworm";
  config.runner.baseDir = "/opt/vibehub/runner";
});

describe("statusUrl", () => {
  it("hangs the status route off the public URL", () => {
    expect(statusUrl()).toBe("http://vibehub:3010/api/runner/status");
  });
  it("tolerates a trailing slash", () => {
    config.publicUrl = "http://vibehub:3010/";
    expect(statusUrl()).toBe("http://vibehub:3010/api/runner/status");
  });
});

describe("hookCommand", () => {
  it("reads the token from disk instead of embedding it", () => {
    const cmd = hookCommand("working");
    expect(cmd).toContain("$(cat /root/.vibehub-token)");
    expect(cmd).toContain("$VIBEHUB_STATUS_URL");
    expect(cmd).toContain("$VIBEHUB_CARD_ID");
    expect(cmd).toContain('\\"status\\":\\"working\\"');
  });
  it("times out fast — a hook must never hang the agent", () => {
    expect(hookCommand("waiting")).toContain("-m 3");
  });

  it("never fails the hook — a lost telemetry POST must not print an error inside the card", () => {
    expect(hookCommand("working").trimEnd().endsWith("|| true")).toBe(true);
  });
});

describe("runnerSettingsJson", () => {
  it("wires every hook that can mean 'waiting for the human' or 'back to work'", () => {
    const settings = JSON.parse(runnerSettingsJson()) as { hooks: Record<string, unknown> };
    expect(Object.keys(settings.hooks).sort()).toEqual(
      ["Notification", "PermissionRequest", "PreToolUse", "SessionStart", "Stop", "StopFailure", "UserPromptSubmit"],
    );
  });

  it("returns a card to working when the agent resumes on its own (PreToolUse), not just on a prompt", () => {
    const s = JSON.parse(runnerSettingsJson()) as { hooks: Record<string, [{ hooks: [{ command: string }] }]> };
    expect(s.hooks.PreToolUse?.[0].hooks[0].command).toContain('\\"working\\"');
  });
  it("marks a fresh session as waiting, not working", () => {
    const s = JSON.parse(runnerSettingsJson()) as { hooks: Record<string, [{ hooks: [{ command: string }] }]> };
    expect(s.hooks.SessionStart?.[0].hooks[0].command).toContain('\\"waiting\\"');
    expect(s.hooks.UserPromptSubmit?.[0].hooks[0].command).toContain('\\"working\\"');
  });
  it("o hook do prompt pede o status em texto — o que ele imprime entra no contexto do agente; os outros, não", () => {
    const s = JSON.parse(runnerSettingsJson()) as { hooks: Record<string, [{ hooks: [{ command: string }] }]> };
    expect(s.hooks.UserPromptSubmit?.[0].hooks[0].command).toContain('-H "accept: text/plain"');
    for (const hook of ["PreToolUse", "SessionStart", "Stop", "Notification", "PermissionRequest", "StopFailure"]) {
      expect(s.hooks[hook]?.[0].hooks[0].command).not.toContain("text/plain");
    }
  });
  it("a compactação no meio do turno não marca o card como aguardando: o hook de status do SessionStart ignora a fonte compact", () => {
    const settings = JSON.parse(runnerSettingsJson()) as { hooks: Record<string, { matcher?: string; hooks: [{ command: string }] }[]> };
    const statusEntries = settings.hooks.SessionStart?.filter((entry) => entry.hooks[0].command.includes("VIBEHUB_STATUS_URL")) ?? [];
    expect(statusEntries).toHaveLength(1);
    const matcher = new RegExp(`^(?:${statusEntries[0]!.matcher ?? ".*"})$`);
    expect(["startup", "resume", "clear", "fork"].filter((source) => matcher.test(source))).toEqual(["startup", "resume", "clear", "fork"]);
    expect(matcher.test("compact")).toBe(false);
  });
  it("depois de toda compactação a sessão recebe o lembrete de reler o CLAUDE.md e o AGENTS.md e seguir a tarefa", () => {
    const settings = JSON.parse(runnerSettingsJson()) as { hooks: Record<string, { matcher?: string; hooks: [{ command: string }] }[]> };
    const afterCompact = settings.hooks.SessionStart?.filter((entry) => entry.matcher === "compact") ?? [];
    expect(afterCompact).toHaveLength(1);
    const reminder = afterCompact[0]!.hooks[0].command;
    expect(reminder).toContain("CLAUDE.md");
    expect(reminder).toContain("AGENTS.md");
    expect(reminder).toContain("without asking for confirmation");
    expect(reminder).not.toContain("VIBEHUB_STATUS_URL");
  });
  it("only bypasses permissions when the install chose autonomy", () => {
    const auto = JSON.parse(runnerSettingsJson({ autonomous: true })) as Record<string, unknown>;
    const asks = JSON.parse(runnerSettingsJson({ autonomous: false })) as Record<string, unknown>;
    expect(auto.permissions).toEqual({ defaultMode: "bypassPermissions" });
    expect(asks.permissions).toBeUndefined();
    expect(asks.skipDangerousModePermissionPrompt).toBeUndefined();
  });
  it("keeps sessions persistent so a card can be resumed", () => {
    expect(JSON.parse(runnerSettingsJson()).env).toEqual({ CLAUDE_CODE_FORCE_SESSION_PERSISTENCE: "1" });
  });
  it("keeps transcripts far longer than Claude Code's 30-day default: a card idle for weeks must still resume", () => {
    expect(JSON.parse(runnerSettingsJson()).cleanupPeriodDays).toBeGreaterThanOrEqual(365);
  });
});

describe("fluxo de trabalho do repositório: os lembretes que todo card recebe", () => {
  type HookEntry = { matcher?: string; hooks: [{ command: string }] };
  const settingsHooks = (): Record<string, HookEntry[]> =>
    (JSON.parse(runnerSettingsJson()) as { hooks: Record<string, HookEntry[]> }).hooks;
  const workflowEntry = (event: string): HookEntry => {
    const entries = settingsHooks()[event]?.filter((entry) => !entry.hooks[0].command.includes("VIBEHUB_STATUS_URL")) ?? [];
    expect(entries).toHaveLength(1);
    return entries[0]!;
  };
  const runHook = (command: string, projectFiles: string[]): string => {
    const projectDir = mkdtempSync(join(tmpdir(), "vibehub-repo-workflow-"));
    onTestFinished(() => rmSync(projectDir, { recursive: true, force: true }));
    for (const file of projectFiles) {
      mkdirSync(dirname(join(projectDir, file)), { recursive: true });
      writeFileSync(join(projectDir, file), "# regras\n");
    }
    return execFileSync("bash", ["-c", command], { env: { ...process.env, CLAUDE_PROJECT_DIR: projectDir }, encoding: "utf8" });
  };

  it("os hooks de status continuam na primeira posição de cada evento", () => {
    expect(settingsHooks().UserPromptSubmit?.[0]?.hooks[0].command).toContain("VIBEHUB_STATUS_URL");
    expect(settingsHooks().PreToolUse?.[0]?.hooks[0].command).toContain("VIBEHUB_STATUS_URL");
  });

  it.each([[".claude/CLAUDE.md"], ["CLAUDE.md"], ["AGENTS.md"]])(
    "repositório com %s: cada mensagem do usuário lembra que o fluxo dele é obrigatório",
    (file) => {
      const printed = runHook(workflowEntry("UserPromptSubmit").hooks[0].command, [file]);
      expect(printed).toContain(".claude/CLAUDE.md");
      expect(printed).toContain("AGENTS.md");
      expect(printed).toContain("Skill");
    },
  );

  it("repositório sem regras próprias não recebe lembrete nenhum a cada mensagem", () => {
    expect(runHook(workflowEntry("UserPromptSubmit").hooks[0].command, ["CLAUDE.local.md", "README.md"])).toBe("");
  });

  it("chamar um subagente entrega ao agente o lembrete de usar o agente que o repositório indica, sem decidir a permissão", () => {
    const entry = workflowEntry("PreToolUse");
    expect(entry.matcher).toBe("Agent");
    const output = JSON.parse(runHook(entry.hooks[0].command, [".claude/CLAUDE.md"])) as {
      hookSpecificOutput: { hookEventName: string; additionalContext: string; permissionDecision?: string };
    };
    expect(output.hookSpecificOutput.hookEventName).toBe("PreToolUse");
    expect(output.hookSpecificOutput.permissionDecision).toBeUndefined();
    expect(output.hookSpecificOutput.additionalContext).toContain("general-purpose");
    expect(output.hookSpecificOutput.additionalContext).toContain("vibehub_review_start");
  });

  it("o lembrete do subagente não proíbe a revisão que o próprio repositório define: só os revisores que o terminal inventa no lugar da do painel", () => {
    const output = JSON.parse(runHook(workflowEntry("PreToolUse").hooks[0].command, ["AGENTS.md"])) as {
      hookSpecificOutput: { additionalContext: string };
    };
    expect(output.hookSpecificOutput.additionalContext).toContain("A review or a verification the repository defines goes through the skill or agent it names");
    expect(output.hookSpecificOutput.additionalContext).toContain("When the user asks for the multi-agent review of a pull request");
  });

  it("card sem regras de repositório chama subagente sem lembrete nenhum", () => {
    expect(runHook(workflowEntry("PreToolUse").hooks[0].command, ["CLAUDE.local.md"])).toBe("");
  });
});

describe("buildRunScript", () => {
  const opts = { container: "vibehub-runner", image: "node:24-bookworm", baseDir: "/opt/vibehub/runner" };

  it("starts an existing container instead of recreating it", () => {
    const script = buildRunScript(opts);
    expect(script).toContain("docker ps -aq -f name=^vibehub-runner$");
    expect(script).toContain("docker start 'vibehub-runner'");
  });
  it("creates the container with both persistent mounts", () => {
    const script = buildRunScript(opts);
    expect(script).toContain("-v '/opt/vibehub/runner/root':/root");
    expect(script).toContain("-v '/opt/vibehub/runner/work':/work");
  });
  it("sets the environment the agent needs to run under root", () => {
    const script = buildRunScript(opts);
    expect(script).toContain("-e IS_SANDBOX=1");
    expect(script).toContain("-e LANG=C.UTF-8");
  });
  it("keeps the container alive and restarting", () => {
    const script = buildRunScript(opts);
    expect(script).toContain("sleep infinity");
    expect(script).toContain("--restart unless-stopped");
  });
  it("runs a REAL init as PID 1 — `sleep infinity` never reaps, so every orphan killed became a zombie", () => {
    const script = buildRunScript(opts);
    expect(script).toMatch(/docker run -d --name 'vibehub-runner' \\\n\s+--init \\/);
  });
  it("joins the configured network on create AND on an existing container — a fresh compose install must reach `vibehub:3010`", () => {
    const script = buildRunScript({ ...opts, network: "vibehub" });
    expect(script).toContain("--network 'vibehub'");
    expect(script).toContain("docker network connect 'vibehub' 'vibehub-runner'");
  });

  it("stays on the default bridge when no network is configured", () => {
    const script = buildRunScript(opts);
    expect(script).not.toContain("--network");
    expect(script).not.toContain("network connect");
  });

  it("rejects a network name that is not a docker identifier", () => {
    expect(() => buildRunScript({ ...opts, network: "x; rm -rf /" })).toThrow(/invalid docker network/);
  });

  it("quotes a hostile container name into a single argument", () => {
    const script = buildRunScript({ ...opts, container: "a'; rm -rf /; '" });
    expect(script).toContain(`'a'\\''; rm -rf /; '\\'''`);
  });
});

describe("buildSetupScript", () => {
  const base = {
    container: "vibehub-runner",
    token: "tok-123",
    settingsJson: runnerSettingsJson(),
    git: { name: "Ada Lovelace", email: "ada@example.com" },
  };

  it("plants the token INSIDE the runner at 600 — /root is a bind mount, so it persists", () => {
    const script = buildSetupScript(base);
    const lines = script.split("\n");
    const dockerAt = lines.findIndex((l) => l.startsWith("docker exec"));
    const tokenAt = lines.findIndex((l) => l.includes(".vibehub-token"));
    expect(dockerAt).toBeGreaterThanOrEqual(0);
    // The token write must happen AFTER entering the container. With RUNNER_KIND=local the outer
    // shell is vibehub's own container, so writing there lands in the wrong filesystem.
    expect(tokenAt).toBeGreaterThan(dockerAt);
    expect(script).toContain("/root/.vibehub-token");
    expect(script).toContain("chmod 600");
  });

  it("never writes the token into the outer shell's filesystem", () => {
    const script = buildSetupScript(base);
    const outer = script.split("\n").slice(0, script.split("\n").findIndex((l) => l.startsWith("docker exec")));
    expect(outer.join("\n")).not.toContain("vibehub-token");
  });
  it("never passes the token as an argument to docker", () => {
    const script = buildSetupScript(base);
    const dockerLine = script.split("\n").find((l) => l.startsWith("docker exec")) ?? "";
    expect(dockerLine).not.toContain("tok-123");
    expect(dockerLine).toContain("bash -s");
  });
  it("installs the terminal and browser toolchain plus Claude Code", () => {
    const script = buildSetupScript(base);
    expect(script).toContain("tmux git ripgrep curl");
    expect(script).toContain("npm i -g @anthropic-ai/claude-code");
    expect(script).toContain("playwright install");
  });
  it("instala o que os anexos precisam: leitores de Excel/Word/PDF e o ffmpeg do áudio", () => {
    expect(buildSetupScript(base)).toContain(
      "apt-get install -y -qq poppler-utils python3-openpyxl python3-xlrd python3-docx catdoc ffmpeg >/dev/null",
    );
  });
  it("installs the gh WRAPPER right after gh itself — and no longer plants the `.bashrc` shim", () => {
    const lines = buildSetupScript(base).split("\n");
    const gh = lines.findIndex((l) => l.includes("apt-get install -y -qq gh"));
    const wrapper = lines.findIndex((l) => l.includes("VIBEHUB_GH_WRAPPER"));
    expect(gh).toBeGreaterThan(-1);
    // After: the wrapper only installs over a real /usr/bin/gh.
    expect(wrapper).toBeGreaterThan(gh);
    expect(lines.join("\n")).toContain("/usr/local/bin/gh");
    // The shim was a bash FUNCTION: only a shell that sources .bashrc ever saw it — not the native
    // chat's Claude, not a script — so `gh` there ran as the runner's own login.
    expect(lines.join("\n")).not.toContain("VIBEHUB_GH_SHIM");
  });

  it("instala no runner novo a fila de rodadas de teste", () => {
    expect(buildSetupScript(base)).toContain("VIBEHUB_NODE_WRAPPER");
  });

  it("clears npm's leftover staging dir before installing Claude Code, and fails without a claude on PATH", () => {
    const lines = buildSetupScript(base).split("\n");
    const cleanup = lines.findIndex((l) => l.includes("@anthropic-ai/.claude-code-*"));
    const install = lines.findIndex((l) => l.startsWith("npm i -g @anthropic-ai/claude-code"));
    const check = lines.findIndex((l) => l.startsWith("command -v claude"));
    expect(cleanup).toBeGreaterThan(-1);
    expect(cleanup).toBeLessThan(install);
    expect(check).toBeGreaterThan(install);
    expect(lines[check]).toContain("exit 1");
  });
  it("uses the configured git identity, not a hard-coded one", () => {
    const script = buildSetupScript(base);
    expect(script).toContain("git config --global user.name 'Ada Lovelace'");
    expect(script).toContain("git config --global user.email 'ada@example.com'");
  });
  it("quotes a git identity containing quotes", () => {
    const script = buildSetupScript({ ...base, git: { name: "O'Brien", email: "o@example.com" } });
    expect(script).toContain(`'O'\\''Brien'`);
  });
  it("writes settings.json through a heredoc inside the container", () => {
    const script = buildSetupScript(base);
    expect(script).toContain("cat > /root/.claude/settings.json <<'VIBEHUB_SETTINGS'");
    expect(script).toContain('"CLAUDE_CODE_FORCE_SESSION_PERSISTENCE": "1"');
  });
  it("configures tmux for truecolor and no status bar", () => {
    const script = buildSetupScript(base);
    expect(script).toContain("tmux-256color");
    expect(script).toContain("status off");
  });

  it("sizes a tmux window to the LATEST client, not the smallest — a second tab must not leave a dead band", () => {
    const script = buildSetupScript(base);
    expect(script).toContain("window-size latest");
    expect(script).toContain("aggressive-resize on");
  });
});

describe("status hook reach (the runner → back route the hooks use)", () => {
  it("probes the status URL from INSIDE the runner, read-only, never throwing", () => {
    const script = buildStatusUrlProbeScript("vibehub-runner", "http://10.8.0.25:20003/api/runner/status");
    expect(script).toBe(
      "docker exec 'vibehub-runner' curl -s -m 5 -o /dev/null -w '%{http_code}' -X POST 'http://10.8.0.25:20003/api/runner/status' 2>/dev/null || true",
    );
  });
});

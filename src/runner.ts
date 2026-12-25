import { spawn, type ChildProcess } from "node:child_process";
import { createWriteStream, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { ROOT, env } from "./env.ts";
import { redact } from "./redact.ts";

export interface RunOptions {
  skill: string;
  arg: string;
  /** The job's own MCP endpoint and bearer. Without it the agent has only web search. */
  mcp?: { configPath: string };
  logPath: string;
  timeoutMs: number;
  maxTurns: number;
}

export interface RunOutcome {
  ok: boolean;
  timedOut: boolean;
  exitCode: number | null;
  /** The agent's final text, from the stream-json `result` event. */
  resultText?: string;
  costUsd?: number;
  error?: string;
}

const live = new Set<ChildProcess>();

/** Kill the agent and everything it spawned (it runs in its own process group). */
function killTree(child: ChildProcess): void {
  if (!child.pid) return;
  try {
    process.kill(-child.pid, "SIGKILL");
  } catch {
    child.kill("SIGKILL");
  }
}

/** Kill every running agent. Call on shutdown so none outlive the server. */
export function killAll(): void {
  for (const c of live) killTree(c);
}

const PASS = /^(PATH|HOME|USER|LOGNAME|SHELL|TMPDIR|LANG|LC_\w+|TERM|TZ|CLAUDE_CONFIG_DIR|NODE_EXTRA_CA_CERTS|SSL_CERT_FILE|https?_proxy|HTTPS?_PROXY|no_proxy|NO_PROXY)$/;

/** The agent gets its Claude login and nothing else from `.env`. The server holds every other key. */
export function claudeEnv(): NodeJS.ProcessEnv {
  const child: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(process.env)) if (PASS.test(k)) child[k] = v;
  // A subscription token wins. With both set, `claude` would bill the API key.
  if (env("CLAUDE_CODE_OAUTH_TOKEN")) child.CLAUDE_CODE_OAUTH_TOKEN = env("CLAUDE_CODE_OAUTH_TOKEN");
  else if (env("ANTHROPIC_API_KEY")) child.ANTHROPIC_API_KEY = env("ANTHROPIC_API_KEY");
  child.CLAUDE_CODE_DISABLE_AUTO_MEMORY = "1";
  return child;
}

/**
 * Outsiders write the text the agent reads, so assume it can be hijacked. No shell, no files, no web fetch,
 * no user settings or MCP servers. Anything not listed is denied without a prompt.
 */
export function lockdownArgs(mcpConfigPath?: string): string[] {
  return [
    "--restricted",
    "--tools", "WebSearch",
    "--allowedTools", "WebSearch,mcp__gtm",
    "--permission-mode", "dontAsk",
    "--setting-sources", "project",
    "--strict-mcp-config",
    "--no-chrome",
    "--no-session-persistence",
    ...(mcpConfigPath ? ["--mcp-config", mcpConfigPath] : []),
  ];
}

/** Spawn `claude -p "/<skill> <arg>"` and resolve when it exits. */
export function runClaude(opts: RunOptions): Promise<RunOutcome> {
  mkdirSync(dirname(opts.logPath), { recursive: true, mode: 0o700 });
  const log = createWriteStream(opts.logPath, { flags: "a", mode: 0o600 });
  log.write(`# ${new Date().toISOString()} /${opts.skill} ${opts.arg}\n`);

  return new Promise((resolve) => {
    const child = spawn(
      env("CLAUDE_BIN") ?? "claude",
      [
        "-p",
        `/${opts.skill} ${opts.arg}`,
        "--output-format",
        "stream-json",
        "--verbose",
        "--max-turns",
        String(opts.maxTurns),
        ...lockdownArgs(opts.mcp?.configPath),
      ],
      { cwd: ROOT, env: claudeEnv(), stdio: ["ignore", "pipe", "pipe"], detached: true },
    );
    live.add(child);

    let settled = false;
    let buffer = "";
    let result: { is_error?: boolean; result?: string; total_cost_usd?: number } | null = null;
    let stderr = "";
    let timedOut = false;

    child.stdout!.on("data", (chunk: Buffer) => {
      buffer += chunk.toString();
      let nl: number;
      while ((nl = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, nl).trim();
        buffer = buffer.slice(nl + 1);
        if (!line) continue;
        // Whole lines, so a secret split across two chunks is still caught.
        if (!settled) log.write(redact(line) + "\n");
        try {
          const ev = JSON.parse(line);
          if (ev?.type === "result") result = ev;
        } catch {
          // partial line
        }
      }
    });
    child.stderr!.on("data", (chunk: Buffer) => {
      if (!settled) log.write(redact(chunk.toString()));
      stderr = (stderr + chunk.toString()).slice(-2000);
    });

    const settle = (o: RunOutcome, tail: string) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      live.delete(child);
      log.end(tail);
      resolve(o);
    };

    const timer = setTimeout(() => {
      timedOut = true;
      killTree(child);
      // A grandchild can hold the pipe open after the kill. Do not wait for it.
      setTimeout(() => settle({ ok: false, timedOut: true, exitCode: null, error: "killed on timeout" }, "\nkilled on timeout\n"), 2000);
    }, opts.timeoutMs);

    child.on("error", (err) => {
      settle({ ok: false, timedOut: false, exitCode: null, error: `could not spawn claude: ${err.message}` }, `\nspawn error: ${err.message}\n`);
    });

    // `close`, not `exit`: close waits for stdout to drain, so the result line is in.
    child.on("close", (code) => {
      const ok = code === 0 && !timedOut && !result?.is_error;
      settle({
        ok,
        timedOut,
        exitCode: code,
        resultText: result?.result,
        costUsd: result?.total_cost_usd,
        error: ok ? undefined : describe({ code, timedOut, resultText: result?.result, stderr }),
      }, `\nexit ${code}\n`);
    });
  });
}

function describe(o: { code: number | null; timedOut: boolean; resultText?: string; stderr: string }): string {
  if (o.timedOut) return "killed on timeout";
  const text = o.resultText?.trim();
  if (text) return redact(text).slice(0, 300);
  const tail = o.stderr.split("\n").map((l) => l.trim()).filter(Boolean).slice(-3).join(" | ");
  return redact(`claude exited with code ${o.code}${tail ? `: ${tail}` : ""}`).slice(0, 300);
}

import { randomBytes, timingSafeEqual } from "node:crypto";
import { readFile } from "node:fs/promises";
import { spawn } from "node:child_process";
import { createServer, type Server } from "node:http";
import type {
  LiveEventInput,
  LiveHarness,
  LiveTurn
} from "@orchestrat/protocol";
import type { LiveApi } from "@orchestrat/sdk";
import { clip, resultText, summarizeToolInput, TEXT_LIMIT } from "./driver.js";
import { agentTurnPrompt } from "./runner.js";

// Native mode (`orchestrat claude --tui`): the agent keeps its own interface.
// Orchestrat watches through hooks added for this run only (the user's own
// config is untouched) and delivers queued turns from the dashboard or other
// agents when the agent's current turn ends, through the Stop hook.

type Api = Pick<
  LiveApi,
  | "commands"
  | "startLocalTurn"
  | "beginTurn"
  | "appendEvents"
  | "finishTurn"
  | "update"
>;

export const LIVE_HOOK_EVENTS = ["UserPromptSubmit", "PostToolUse", "Stop"];

const shellQuote = (value: string) => `'${value.replace(/'/g, `'\\''`)}'`;

/** The command a hook runs: this same CLI, forwarding to the wrapper. */
export function liveHookCommand(
  harness: LiveHarness,
  node = process.execPath,
  cli = process.argv[1] ?? "orchestrat"
) {
  return `${shellQuote(node)} ${shellQuote(cli)} live-hook ${harness}`;
}

/** Arguments that add Orchestrat's hooks to one native run. */
export function nativeArgs(
  harness: LiveHarness,
  command: string,
  options: { resume?: string; extraArgs?: string[]; trustArgs?: string[] }
) {
  if (harness === "claude-code") {
    const settings = {
      hooks: Object.fromEntries(
        LIVE_HOOK_EVENTS.map((event) => [
          event,
          [
            {
              ...(event === "PostToolUse" ? { matcher: "*" } : {}),
              hooks: [{ type: "command", command, timeout: 30 }]
            }
          ]
        ])
      )
    };
    return [
      "--settings",
      JSON.stringify(settings),
      ...(options.resume ? ["--resume", options.resume] : []),
      ...(options.extraArgs ?? [])
    ];
  }
  return [
    ...codexHookArgs(command),
    ...(options.trustArgs ?? []),
    ...(options.resume ? ["resume", options.resume] : []),
    ...(options.extraArgs ?? [])
  ];
}

/**
 * Codex reads hooks from config, and -c takes TOML values, so each event
 * becomes an inline array of tables.
 */
export function codexHookArgs(command: string) {
  const toml = (value: string) => JSON.stringify(value);
  return LIVE_HOOK_EVENTS.flatMap((event) => [
    "-c",
    `hooks.${event}=[{hooks=[{type="command",command=${toml(command)},timeout=30}]}]`
  ]);
}

type CodexHook = {
  key: string;
  command?: string;
  source?: string;
  currentHash: string;
  trustStatus?: string;
};

/**
 * Codex only runs hooks the user has trusted. Orchestrat trusts the hooks it
 * adds for this run, and only those: it asks Codex for the hooks' keys and
 * hashes and marks exactly those as trusted, never the repository's own.
 */
export function codexTrustArgs(hooks: CodexHook[], command: string) {
  const ours = hooks.filter(
    (hook) =>
      hook.source === "sessionFlags" &&
      hook.command === command &&
      hook.trustStatus !== "trusted" &&
      hook.trustStatus !== "managed"
  );
  if (!ours.length) return [];
  const entries = ours.map(
    (hook) =>
      `${JSON.stringify(hook.key)}={trusted_hash=${JSON.stringify(hook.currentHash)}}`
  );
  return ["-c", `hooks.state={${entries.join(",")}}`];
}

/** Lists the hooks Codex would load with `args`, through `codex app-server`. */
export async function listCodexHooks(
  args: string[],
  cwd: string,
  env: NodeJS.ProcessEnv,
  binary = "codex",
  timeoutMs = 15_000
): Promise<CodexHook[]> {
  const child = spawn(binary, [...args, "app-server"], {
    cwd,
    env,
    stdio: ["pipe", "pipe", "ignore"]
  });
  try {
    return await new Promise<CodexHook[]>((resolve, reject) => {
      const timer = setTimeout(
        () => reject(new Error("codex hooks/list timed out")),
        timeoutMs
      );
      let buffer = "";
      const send = (message: Record<string, unknown>) =>
        child.stdin.write(`${JSON.stringify(message)}\n`);
      child.once("error", reject);
      child.once("exit", () => reject(new Error("codex exited")));
      child.stdout.setEncoding("utf8");
      child.stdout.on("data", (chunk: string) => {
        buffer += chunk;
        let index;
        while ((index = buffer.indexOf("\n")) >= 0) {
          const line = buffer.slice(0, index);
          buffer = buffer.slice(index + 1);
          let message: { id?: number; result?: unknown; error?: unknown };
          try {
            message = JSON.parse(line);
          } catch {
            continue;
          }
          if (message.id === 1) {
            send({ method: "initialized" });
            send({ id: 2, method: "hooks/list", params: { cwds: [cwd] } });
          } else if (message.id === 2) {
            clearTimeout(timer);
            const data = (
              message.result as { data?: { hooks?: CodexHook[] }[] } | undefined
            )?.data;
            if (!data) reject(new Error("codex hooks/list failed"));
            else resolve(data.flatMap((entry) => entry.hooks ?? []));
          }
        }
      });
      send({
        id: 1,
        method: "initialize",
        params: {
          clientInfo: { name: "orchestrat", title: "Orchestrat", version: "0" },
          capabilities: null
        }
      });
    });
  } finally {
    child.kill();
  }
}

export type HookPayload = Record<string, unknown>;
export type HookReply = { block?: string };

/** Reads the last assistant text from a Claude Code transcript (JSONL). */
export async function lastAssistantText(path: string) {
  try {
    const lines = (await readFile(path, "utf8")).trimEnd().split("\n");
    for (let index = lines.length - 1; index >= 0; index -= 1) {
      const entry = JSON.parse(lines[index]!) as HookPayload;
      if (entry.type !== "assistant") continue;
      const content = (entry.message as HookPayload | undefined)?.content;
      const text = resultText(
        Array.isArray(content)
          ? content.filter((part) => (part as HookPayload).type === "text")
          : content
      );
      if (text) return text;
    }
  } catch {
    // An unreadable transcript just means no result text.
  }
  return "";
}

/**
 * Turns hook calls into live-session turns. One turn is open at a time: a
 * prompt the user typed, or a queued turn delivered at the last Stop.
 */
export class NativeSession {
  private current?: { id: string; texts: string[] };
  private readonly queue: LiveTurn[] = [];
  private readonly seen = new Set<string>();
  private externalId?: string;
  private serial: Promise<unknown> = Promise.resolve();

  constructor(
    private readonly api: Api,
    private readonly liveSessionId: string,
    private readonly agentName: (
      id: string
    ) => Promise<string | undefined> = async () => undefined
  ) {}

  /** Queued turns from the latest commands poll. */
  enqueue(turns: LiveTurn[]) {
    for (const turn of turns) {
      if (this.seen.has(turn.id)) continue;
      this.seen.add(turn.id);
      this.queue.push(turn);
    }
  }

  get queued() {
    return this.queue.length;
  }

  /** Hook calls are handled one at a time, in order. */
  handle(event: string, payload: HookPayload): Promise<HookReply> {
    const next = this.serial.then(() => this.dispatch(event, payload));
    this.serial = next.catch(() => undefined);
    return next;
  }

  async end() {
    await this.serial;
    await this.finish("interrupted", "");
  }

  private async dispatch(
    event: string,
    payload: HookPayload
  ): Promise<HookReply> {
    const sessionId =
      typeof payload.session_id === "string" ? payload.session_id : undefined;
    if (sessionId && sessionId !== this.externalId) {
      this.externalId = sessionId;
      await this.api
        .update(this.liveSessionId, { external_session_id: sessionId })
        .catch(() => undefined);
    }
    switch (event) {
      case "UserPromptSubmit": {
        await this.finish("completed", "");
        const prompt = typeof payload.prompt === "string" ? payload.prompt : "";
        if (prompt.trim()) await this.open(prompt);
        return {};
      }
      case "PostToolUse": {
        if (!this.current) await this.open("(continuing)");
        const tool = String(payload.tool_name ?? "tool");
        const response = payload.tool_response;
        const failed =
          !!response &&
          typeof response === "object" &&
          ((response as HookPayload).is_error === true ||
            (response as HookPayload).success === false);
        await this.events([
          {
            kind: "tool_call",
            tool,
            summary: summarizeToolInput(tool, payload.tool_input)
          },
          {
            kind: "tool_result",
            tool,
            text: clip(
              resultText(
                response &&
                  typeof response === "object" &&
                  "content" in response
                  ? (response as HookPayload).content
                  : response
              ),
              TEXT_LIMIT
            ),
            is_error: failed
          }
        ]);
        return {};
      }
      case "Stop": {
        const last =
          typeof payload.last_assistant_message === "string"
            ? payload.last_assistant_message
            : typeof payload.transcript_path === "string"
              ? await lastAssistantText(payload.transcript_path)
              : "";
        if (this.current && last)
          await this.events([{ kind: "text", text: clip(last, TEXT_LIMIT) }]);
        await this.finish("completed", last);
        return this.deliverNext();
      }
      default:
        return {};
    }
  }

  private async deliverNext(): Promise<HookReply> {
    while (this.queue.length) {
      const queued = this.queue.shift()!;
      try {
        const { turn } = await this.api.beginTurn(queued.id);
        this.current = { id: turn.id, texts: [] };
        const from =
          turn.origin.type === "agent" && turn.origin.agent_id
            ? await this.agentName(turn.origin.agent_id)
            : undefined;
        return {
          block:
            turn.origin.type === "agent"
              ? agentTurnPrompt(turn, from)
              : `[Orchestrat: a message from your user, sent from the dashboard.]\n\n${turn.prompt}`
        };
      } catch {
        // Cancelled meanwhile: try the next one.
      }
    }
    return {};
  }

  private async open(prompt: string) {
    try {
      const { turn } = await this.api.startLocalTurn(
        this.liveSessionId,
        prompt.slice(0, 32_000)
      );
      this.current = { id: turn.id, texts: [] };
    } catch {
      this.current = undefined;
    }
  }

  private async events(events: LiveEventInput[]) {
    if (!this.current) return;
    await this.api
      .appendEvents(this.current.id, { events })
      .catch(() => undefined);
  }

  private async finish(status: "completed" | "interrupted", result: string) {
    const current = this.current;
    if (!current) return;
    this.current = undefined;
    await this.api
      .finishTurn(current.id, { status, result: result.slice(0, 64_000) })
      .catch(() => undefined);
  }
}

/**
 * A loopback HTTP endpoint the hook commands call. A random token keeps other
 * local processes from posting into the session.
 */
export async function startHookServer(
  handle: (event: string, payload: HookPayload) => Promise<HookReply>
): Promise<{ url: string; token: string; server: Server }> {
  const token = randomBytes(24).toString("base64url");
  const expected = Buffer.from(token);
  const server = createServer((request, response) => {
    const given = Buffer.from(
      String(request.headers["x-orchestrat-token"] ?? "")
    );
    if (
      request.method !== "POST" ||
      given.length !== expected.length ||
      !timingSafeEqual(given, expected)
    ) {
      response.writeHead(403).end();
      return;
    }
    const chunks: Buffer[] = [];
    let size = 0;
    request.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > 1024 * 1024) request.destroy();
      else chunks.push(chunk);
    });
    request.on("end", () => {
      void (async () => {
        let reply: HookReply = {};
        try {
          const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
            payload?: HookPayload;
          };
          const payload = body.payload ?? {};
          const event = String(payload.hook_event_name ?? "");
          reply = await handle(event, payload);
        } catch {
          reply = {};
        }
        response
          .writeHead(200, { "content-type": "application/json" })
          .end(JSON.stringify(reply));
      })();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  return { url: `http://127.0.0.1:${port}/hook`, token, server };
}

/**
 * `orchestrat live-hook <harness>`: forwards a hook payload to the wrapper
 * that started this agent. Never breaks the agent: without a wrapper, or on
 * any failure, it allows everything. A Stop reply with a queued turn becomes
 * "keep going" with that turn as the reason (exit 2, reason on stderr).
 */
export async function runLiveHook(
  input: unknown,
  env: NodeJS.ProcessEnv = process.env,
  fetchImpl: typeof fetch = fetch
): Promise<{ exitCode: number; stderr?: string }> {
  const url = env.ORCHESTRAT_LIVE_HOOK_URL;
  const token = env.ORCHESTRAT_LIVE_HOOK_TOKEN;
  if (!url || !token || !/^http:\/\/127\.0\.0\.1:\d+\/hook$/.test(url))
    return { exitCode: 0 };
  try {
    if (!input || typeof input !== "object") return { exitCode: 0 };
    const payload = input as HookPayload;
    const response = await fetchImpl(url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-orchestrat-token": token
      },
      body: JSON.stringify({ payload }),
      signal: AbortSignal.timeout(20_000)
    });
    const reply = (await response.json()) as HookReply;
    if (payload.hook_event_name === "Stop" && typeof reply.block === "string")
      return { exitCode: 2, stderr: `${reply.block}\n` };
  } catch {
    // Fail open.
  }
  return { exitCode: 0 };
}

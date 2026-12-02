import { randomUUID } from "node:crypto";
import type { ChildProcess, SpawnOptions } from "node:child_process";
import { spawn as nodeSpawn } from "node:child_process";
import { createInterface } from "node:readline";
import type { LiveTurnOptions } from "@orchestrat/protocol";
import {
  clip,
  effortLabel,
  limitLabel,
  percent,
  promptWithMentions,
  unixDate,
  resultText,
  summarizeToolInput,
  TEXT_LIMIT,
  type AgentDriver,
  type DriverCapabilities,
  type DriverUsage,
  type TurnHandlers,
  type TurnOutcome
} from "./driver.js";

type Spawn = (
  command: string,
  args: string[],
  options: SpawnOptions
) => ChildProcess;

export type ClaudeDriverOptions = {
  cwd: string;
  env: NodeJS.ProcessEnv;
  resume?: string;
  /** Extra arguments for `claude`, after `--`. */
  extraArgs?: string[];
  binary?: string;
  spawn?: Spawn;
};

type Message = Record<string, unknown>;
type ActiveTurn = {
  handlers: TurnHandlers;
  resolve: (outcome: TurnOutcome) => void;
  interrupted: boolean;
  /** Whether the prompt has gone to Claude Code yet. */
  sent: boolean;
  texts: string[];
};

/**
 * Drives Claude Code headlessly: one `claude -p` process with stream-json on
 * stdin and stdout, the protocol the Claude Agent SDK uses. Permission prompts
 * come back as `can_use_tool` control requests, which the runner answers from
 * the terminal or the dashboard. The user's own permission settings apply;
 * nothing here adds a permission-bypass flag.
 */
export function claudeArgs(
  options: Pick<ClaudeDriverOptions, "resume" | "extraArgs">
) {
  return [
    "-p",
    "--input-format",
    "stream-json",
    "--output-format",
    "stream-json",
    "--verbose",
    "--permission-prompt-tool",
    "stdio",
    ...(options.resume ? ["--resume", options.resume] : []),
    ...(options.extraArgs ?? [])
  ];
}

/** The payload of a control response. */
const response = (message: Message) =>
  (message.response as Message | undefined) ?? {};

export class ClaudeDriver implements AgentDriver {
  readonly harness = "claude-code" as const;
  private child?: ChildProcess;
  private sessionId?: string;
  private turn?: ActiveTurn;
  private readonly pending = new Map<string, (response: Message) => void>();
  private exitListeners: ((reason: string) => void)[] = [];
  private exited = false;
  private stderrTail = "";
  private info: Message = {};
  private model: string | null = null;
  private effort: string | null = null;
  private limits = new Map<string, DriverUsage["limits"][number]>();
  private context: { tokens: number; window: number | null } | null = null;

  constructor(private readonly options: ClaudeDriverOptions) {
    this.sessionId = options.resume;
  }

  externalSessionId() {
    return this.sessionId;
  }

  onExit(listener: (reason: string) => void) {
    this.exitListeners.push(listener);
  }

  async start() {
    const spawn = this.options.spawn ?? nodeSpawn;
    const child = spawn(
      this.options.binary ?? "claude",
      claudeArgs(this.options),
      {
        cwd: this.options.cwd,
        env: this.options.env,
        stdio: ["pipe", "pipe", "pipe"]
      }
    );
    this.child = child;
    child.stderr?.on("data", (chunk: Buffer) => {
      this.stderrTail = (this.stderrTail + chunk.toString()).slice(-2000);
    });
    const lines = createInterface({ input: child.stdout! });
    lines.on("line", (line) => this.receive(line));
    const ended = (reason: string) => {
      if (this.exited) return;
      this.exited = true;
      this.turn?.resolve({
        status: "failed",
        result: this.turn.texts.join("\n\n"),
        error: reason
      });
      this.turn = undefined;
      for (const listener of this.exitListeners) listener(reason);
    };
    child.on("error", (error) =>
      ended(
        (error as NodeJS.ErrnoException).code === "ENOENT"
          ? "Claude Code isn't installed or `claude` isn't on PATH."
          : error.message
      )
    );
    child.on("exit", (code, signal) =>
      ended(
        `Claude Code exited (${signal ?? code})${this.stderrTail ? `: ${this.stderrTail.trim().split("\n").at(-1)}` : ""}`
      )
    );
    this.info = response(await this.control({ subtype: "initialize" }));
    const settings = response(
      await this.control({ subtype: "get_settings" }).catch(() => ({}))
    );
    const applied = (settings.applied as Message | undefined) ?? {};
    const models = this.models();
    this.model =
      typeof applied.model === "string" && applied.model
        ? applied.model
        : models.some((model) => model.value === "default")
          ? "default"
          : null;
    this.effort =
      typeof applied.effort === "string" && applied.effort
        ? applied.effort
        : null;
  }

  async capabilities(): Promise<DriverCapabilities> {
    const models = this.models();
    const current = models.find((model) => model.value === this.model);
    const efforts = (
      current?.supportedEffortLevels ?? [
        ...new Set(models.flatMap((model) => model.supportedEffortLevels ?? []))
      ]
    ).map((id) => ({ id, label: effortLabel(id) }));
    const commands = Array.isArray(this.info.commands)
      ? (this.info.commands as Message[])
      : [];
    const agents = Array.isArray(this.info.agents)
      ? (this.info.agents as Message[])
      : [];
    return {
      models: models.map((model) => ({
        id: model.value,
        label: model.displayName ?? model.value,
        ...(model.description
          ? { description: clip(model.description, 500) }
          : {})
      })),
      model: this.model,
      efforts,
      effort: this.effort,
      // Fast mode isn't switchable from a headless session.
      speeds: [],
      speed: null,
      commands: [
        ...commands
          .filter((command) => typeof command.name === "string")
          .map((command) => ({
            name: String(command.name),
            description: clip(String(command.description ?? ""), 500),
            kind: "command" as const
          })),
        ...agents
          .filter((agent) => typeof agent.name === "string")
          .map((agent) => ({
            name: String(agent.name),
            description: clip(String(agent.description ?? ""), 500),
            kind: "agent" as const
          }))
      ].slice(0, 500)
    };
  }

  runTurn(
    prompt: string,
    handlers: TurnHandlers,
    options?: LiveTurnOptions | null
  ): Promise<TurnOutcome> {
    if (this.exited)
      return Promise.resolve({
        status: "failed",
        result: "",
        error: "Claude Code isn't running."
      });
    if (this.turn) throw new Error("A turn is already running");
    return new Promise((resolve) => {
      const turn: ActiveTurn = {
        handlers,
        resolve,
        interrupted: false,
        sent: false,
        texts: []
      };
      this.turn = turn;
      void this.applyOptions(options, handlers).then(() => {
        if (this.turn !== turn) return;
        if (turn.interrupted) {
          this.turn = undefined;
          return resolve({ status: "interrupted", result: "" });
        }
        turn.sent = true;
        this.write({
          type: "user",
          message: {
            role: "user",
            content: promptWithMentions(prompt, options?.attachments)
          },
          parent_tool_use_id: null,
          session_id: this.sessionId ?? ""
        });
      });
    });
  }

  private models() {
    return (Array.isArray(this.info.models) ? this.info.models : []).filter(
      (
        model
      ): model is {
        value: string;
        displayName?: string;
        description?: string;
        supportedEffortLevels?: string[];
      } => typeof (model as Message)?.value === "string"
    );
  }

  /** Switches model and effort between turns, the way /model and /effort do. */
  private async applyOptions(
    options: LiveTurnOptions | null | undefined,
    handlers: TurnHandlers
  ) {
    const changed: string[] = [];
    try {
      if (options?.model && options.model !== this.model) {
        await this.control({ subtype: "set_model", model: options.model });
        this.model = options.model;
        const name = this.models().find((model) => model.value === this.model);
        changed.push(`model ${name?.displayName ?? options.model}`);
      }
      if (options?.effort && options.effort !== this.effort) {
        await this.control({
          subtype: "apply_flag_settings",
          settings: { effortLevel: options.effort }
        });
        this.effort = options.effort;
        changed.push(`effort ${effortLabel(options.effort).toLowerCase()}`);
      }
    } catch (error) {
      handlers.onEvent({
        kind: "error",
        text: `Couldn't change the settings: ${error instanceof Error ? error.message : "unknown error"}`
      });
    }
    if (changed.length)
      handlers.onEvent({ kind: "status", text: `Using ${changed.join(", ")}` });
  }

  interrupt() {
    if (!this.turn || this.turn.interrupted) return;
    this.turn.interrupted = true;
    // A turn still switching settings stops before its prompt is sent.
    if (!this.turn.sent) return;
    void this.control({ subtype: "interrupt" }).catch(() => undefined);
  }

  async close() {
    if (!this.child || this.exited) return;
    this.child.stdin?.end();
    const child = this.child;
    await new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        child.kill("SIGTERM");
        resolve();
      }, 3000);
      child.once("exit", () => {
        clearTimeout(timer);
        resolve();
      });
    });
  }

  private write(message: Message) {
    this.child?.stdin?.write(`${JSON.stringify(message)}\n`);
  }

  private control(request: Message): Promise<Message> {
    const requestId = randomUUID();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(requestId);
        reject(
          new Error(`Claude Code didn't answer ${String(request.subtype)}`)
        );
      }, 60_000);
      this.pending.set(requestId, (response) => {
        clearTimeout(timer);
        if (response.subtype === "error")
          reject(new Error(String(response.error ?? "Claude Code refused")));
        else resolve(response);
      });
      this.write({ type: "control_request", request_id: requestId, request });
    });
  }

  private receive(line: string) {
    let message: Message;
    try {
      message = JSON.parse(line) as Message;
    } catch {
      return;
    }
    if (typeof message.session_id === "string" && message.session_id)
      this.sessionId = message.session_id;
    switch (message.type) {
      case "control_response": {
        const response = message.response as Message | undefined;
        const id = response?.request_id;
        if (typeof id === "string") {
          this.pending.get(id)?.(response!);
          this.pending.delete(id);
        }
        return;
      }
      case "control_request":
        void this.answerControl(message);
        return;
      case "assistant":
        return this.assistant(message);
      case "user":
        return this.toolResults(message);
      case "result":
        return this.result(message);
      case "rate_limit_event":
        return this.rateLimit(message);
      default:
        return;
    }
  }

  private assistant(message: Message) {
    const turn = this.turn;
    // Sub-agent traffic carries a parent tool id; the parent's tool call
    // already stands for it.
    if (!turn || message.parent_tool_use_id) return;
    const content = (message.message as Message | undefined)?.content;
    if (!Array.isArray(content)) return;
    for (const block of content as Message[]) {
      if (
        block.type === "text" &&
        typeof block.text === "string" &&
        block.text
      ) {
        turn.texts.push(block.text);
        turn.handlers.onEvent({
          kind: "text",
          text: clip(block.text, TEXT_LIMIT)
        });
      } else if (
        block.type === "thinking" &&
        typeof block.thinking === "string" &&
        block.thinking.trim()
      ) {
        turn.handlers.onEvent({
          kind: "thinking",
          text: clip(block.thinking, TEXT_LIMIT)
        });
      } else if (block.type === "tool_use") {
        const tool = String(block.name ?? "tool");
        turn.handlers.onEvent({
          kind: "tool_call",
          tool,
          tool_call_id: String(block.id ?? ""),
          summary: summarizeToolInput(tool, block.input)
        });
      }
    }
  }

  private toolResults(message: Message) {
    const turn = this.turn;
    if (!turn || message.parent_tool_use_id) return;
    const content = (message.message as Message | undefined)?.content;
    if (!Array.isArray(content)) return;
    for (const block of content as Message[]) {
      if (block.type !== "tool_result") continue;
      turn.handlers.onEvent({
        kind: "tool_result",
        tool_call_id: String(block.tool_use_id ?? ""),
        text: clip(resultText(block.content), TEXT_LIMIT),
        is_error: block.is_error === true
      });
    }
  }

  usage(): DriverUsage | undefined {
    if (!this.limits.size && !this.context) return undefined;
    const account = (this.info.account as Message | undefined) ?? {};
    return {
      limits: [...this.limits.values()],
      context_tokens: this.context?.tokens ?? null,
      context_window: this.context?.window ?? null,
      plan:
        typeof account.subscriptionType === "string"
          ? account.subscriptionType
          : null
    };
  }

  /** Claude Code's subscription limits: 5-hour, weekly and so on. */
  private rateLimit(message: Message) {
    const info = (message.rate_limit_info as Message | undefined) ?? {};
    const status = (value: unknown): "ok" | "warning" | "limited" =>
      value === "rejected"
        ? "limited"
        : value === "allowed_warning"
          ? "warning"
          : "ok";
    const windows = (info.unifiedWindows as Record<string, Message>) ?? {};
    for (const [id, window] of Object.entries(windows)) {
      const used = percent(
        typeof window.utilization === "number"
          ? window.utilization * 100
          : undefined
      );
      this.limits.set(id, {
        id,
        label: limitLabel(id),
        used_percent: used,
        resets_at: unixDate(window.resetsAt),
        status:
          status(window.status) === "ok" && used !== null && used >= 80
            ? "warning"
            : status(window.status)
      });
    }
    if (!Object.keys(windows).length && typeof info.rateLimitType === "string")
      this.limits.set(info.rateLimitType, {
        id: info.rateLimitType,
        label: limitLabel(info.rateLimitType),
        used_percent: percent(
          typeof info.utilization === "number"
            ? info.utilization * 100
            : undefined
        ),
        resets_at: unixDate(info.resetsAt),
        status: status(info.status)
      });
  }

  private result(message: Message) {
    const turn = this.turn;
    if (!turn) return;
    this.turn = undefined;
    const usage = (message.usage as Message | undefined) ?? {};
    const byModel = (message.modelUsage as Record<string, Message>) ?? {};
    const models = Object.fromEntries(
      Object.entries(byModel).map(([model, part]) => [
        model,
        {
          input_tokens: part.inputTokens,
          output_tokens: part.outputTokens,
          cache_read_input_tokens: part.cacheReadInputTokens,
          cache_creation_input_tokens: part.cacheCreationInputTokens,
          cost_usd: part.costUSD
        }
      ])
    );
    const main = Object.entries(byModel).sort(
      ([, a], [, b]) => Number(b.costUSD ?? 0) - Number(a.costUSD ?? 0)
    )[0];
    // The last request's prompt is what's in the context window now.
    const iterations = Array.isArray(usage.iterations)
      ? (usage.iterations as Message[])
      : [];
    const last = iterations.at(-1) ?? usage;
    const inContext = [
      "input_tokens",
      "cache_read_input_tokens",
      "cache_creation_input_tokens",
      "output_tokens"
    ]
      .map((key) => Number(last[key] ?? 0))
      .reduce((sum, value) => sum + (Number.isFinite(value) ? value : 0), 0);
    if (inContext > 0)
      this.context = {
        tokens: inContext,
        window:
          typeof main?.[1].contextWindow === "number"
            ? main[1].contextWindow
            : null
      };
    const details = (usage.output_tokens_details as Message | undefined) ?? {};
    const failed = message.subtype !== "success" || message.is_error === true;
    const text =
      typeof message.result === "string" && message.result
        ? message.result
        : turn.texts.join("\n\n");
    turn.resolve({
      status: turn.interrupted
        ? "interrupted"
        : failed
          ? "failed"
          : "completed",
      result: text,
      ...(failed && !turn.interrupted
        ? {
            error: clip(
              Array.isArray(message.errors) && message.errors.length
                ? (message.errors as unknown[]).map(String).join("; ")
                : `Claude Code ended the turn (${String(message.subtype)}).`,
              2000
            )
          }
        : {}),
      usage: {
        ...(main ? { model: main[0] } : {}),
        input_tokens: usage.input_tokens,
        output_tokens: usage.output_tokens,
        cache_read_input_tokens: usage.cache_read_input_tokens,
        cache_creation_input_tokens: usage.cache_creation_input_tokens,
        reasoning_tokens: details.thinking_tokens,
        cost_usd: message.total_cost_usd,
        duration_ms: message.duration_ms,
        num_turns: message.num_turns,
        ...(Object.keys(models).length ? { models } : {})
      }
    });
  }

  private async answerControl(message: Message) {
    const requestId = String(message.request_id ?? "");
    const request = (message.request as Message | undefined) ?? {};
    const reply = (response: Message) =>
      this.write({
        type: "control_response",
        response: { subtype: "success", request_id: requestId, response }
      });
    if (request.subtype !== "can_use_tool") {
      this.write({
        type: "control_response",
        response: {
          subtype: "error",
          request_id: requestId,
          error: `Orchestrat doesn't handle ${String(request.subtype)}`
        }
      });
      return;
    }
    const tool = String(request.display_name ?? request.tool_name ?? "tool");
    const input = (request.input as Message | undefined) ?? {};
    const turn = this.turn;
    if (!turn)
      return reply({ behavior: "deny", message: "No turn is running." });
    try {
      const answer = await turn.handlers.onApproval({
        requestId: String(request.tool_use_id ?? requestId),
        tool,
        summary:
          typeof request.description === "string" && request.description
            ? `${summarizeToolInput(tool, input)} (${request.description})`
            : summarizeToolInput(tool, input)
      });
      reply(
        answer.decision === "allow"
          ? { behavior: "allow", updatedInput: input }
          : {
              behavior: "deny",
              message: answer.note
                ? `The user declined: ${answer.note}`
                : "The user declined this action."
            }
      );
    } catch {
      reply({
        behavior: "deny",
        message: "The approval couldn't be collected."
      });
    }
  }
}

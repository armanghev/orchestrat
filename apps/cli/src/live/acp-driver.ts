import type { ChildProcess, SpawnOptions } from "node:child_process";
import { spawn as nodeSpawn } from "node:child_process";
import { createInterface } from "node:readline";
import { isAbsolute, join } from "node:path";
import { pathToFileURL } from "node:url";
import type {
  LiveChoice,
  LiveHarness,
  LiveTurnOptions
} from "@orchestrat/protocol";
import {
  clip,
  effortLabel,
  summarizeToolInput,
  SUMMARY_LIMIT,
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

/** How to start one agent in ACP mode. */
export type AcpLaunch = {
  /** The binaries to try, in order (the first one on PATH wins). */
  binaries: string[];
  /** Argument lists to try, in order (older releases used other flags). */
  args: string[][];
};

export type AcpDriverOptions = {
  harness: LiveHarness;
  /** "Gemini CLI", shown in messages. */
  label: string;
  launch: AcpLaunch;
  cwd: string;
  env: NodeJS.ProcessEnv;
  /** A session id to load. */
  resume?: string;
  /** Extra arguments for the agent, placed after the ACP flags. */
  extraArgs?: string[];
  clientVersion?: string;
  spawn?: Spawn;
};

type Message = Record<string, unknown>;
type ConfigOption = {
  id: string;
  name?: string;
  category?: string | null;
  type?: string;
  currentValue?: unknown;
  options?: unknown;
};
type ActiveTurn = {
  handlers: TurnHandlers;
  resolve: (outcome: TurnOutcome) => void;
  interrupted: boolean;
  text: string;
  thinking: string;
  lastMessage: string;
  /** Tool calls already shown as started, and finished. */
  started: Set<string>;
  finished: Set<string>;
  /** The session's cost when this turn began. */
  costBase: number | null;
};

const PROTOCOL_VERSION = 1;
/** npx-launched agents can take a while to install on first run. */
const INITIALIZE_TIMEOUT = 90_000;

/**
 * Drives any agent that speaks the Agent Client Protocol (Gemini CLI,
 * OpenCode, Copilot CLI, Cursor, Qwen Code, Goose, Kimi and others): JSON-RPC
 * over stdio, one JSON object per line. Orchestrat is the client: it starts
 * a session, sends prompts, shows session updates and answers permission
 * requests from the terminal or the dashboard. It offers no file system or
 * terminal of its own, so the agent uses its own tools and its own
 * permission settings.
 */
export class AcpDriver implements AgentDriver {
  readonly harness: LiveHarness;
  private child?: ChildProcess;
  private sessionId?: string;
  private turn?: ActiveTurn;
  private nextId = 1;
  private readonly pending = new Map<
    number,
    { resolve: (value: Message) => void; reject: (error: Error) => void }
  >();
  private exitListeners: ((reason: string) => void)[] = [];
  private exited = false;
  private stderrTail = "";
  private configOptions: ConfigOption[] = [];
  /** Older agents list models apart from config options. */
  private models: { current: string | null; available: Message[] } | null =
    null;
  private commands: { name: string; description: string }[] = [];
  private context: { tokens: number; window: number | null } | null = null;
  private cost: number | null = null;
  private loadSession = false;

  constructor(private readonly options: AcpDriverOptions) {
    this.harness = options.harness;
  }

  externalSessionId() {
    return this.sessionId;
  }

  onExit(listener: (reason: string) => void) {
    this.exitListeners.push(listener);
  }

  async start() {
    const { binaries, args } = this.options.launch;
    let lastError: Error | undefined;
    // Try each binary and flag set until one answers `initialize`.
    for (const binary of binaries) {
      for (const flags of args) {
        try {
          await this.spawnAndInitialize(binary, flags);
          await this.openSession();
          return;
        } catch (error) {
          lastError = error as Error;
          const missing = (error as Error & { missing?: boolean }).missing;
          await this.reset();
          if (missing) break;
          // Once the agent answered `initialize`, other flags won't help.
          if ((error as Error & { initialized?: boolean }).initialized)
            throw error;
        }
      }
    }
    throw lastError ?? new Error(`${this.options.label} didn't start.`);
  }

  private async reset() {
    const child = this.child;
    this.child = undefined;
    if (child && child.exitCode === null && !child.killed)
      child.kill("SIGTERM");
    for (const { reject } of this.pending.values())
      reject(new Error("restarted"));
    this.pending.clear();
    this.exited = false;
    this.stderrTail = "";
  }

  private spawnAndInitialize(binary: string, flags: string[]) {
    const spawn = this.options.spawn ?? nodeSpawn;
    const child = spawn(binary, [...flags, ...(this.options.extraArgs ?? [])], {
      cwd: this.options.cwd,
      env: this.options.env,
      stdio: ["pipe", "pipe", "pipe"]
    });
    this.child = child;
    child.stderr?.on("data", (chunk: Buffer) => {
      this.stderrTail = (this.stderrTail + chunk.toString()).slice(-2000);
    });
    createInterface({ input: child.stdout! }).on("line", (line) => {
      if (this.child === child) this.receive(line);
    });
    let missing = false;
    const ended = (reason: string) => {
      if (this.child !== child || this.exited) return;
      this.exited = true;
      for (const { reject } of this.pending.values())
        reject(Object.assign(new Error(reason), { missing }));
      this.pending.clear();
      this.flush();
      this.turn?.resolve({
        status: "failed",
        result: this.turn.lastMessage,
        error: reason
      });
      this.turn = undefined;
      if (this.sessionId)
        for (const listener of this.exitListeners) listener(reason);
    };
    child.on("error", (error) => {
      missing = (error as NodeJS.ErrnoException).code === "ENOENT";
      ended(
        missing
          ? `${this.options.label} isn't installed or \`${binary}\` isn't on PATH.`
          : error.message
      );
    });
    child.on("exit", (code, signal) => {
      const tail = this.stderrTail.trim().split("\n").at(-1);
      ended(
        `${this.options.label} exited (${signal ?? code})${tail ? `: ${clip(tail, 300)}` : ""}`
      );
    });
    // An agent that doesn't know the flags may sit waiting for a terminal.
    const timer = setTimeout(
      () => ended(`${this.options.label} didn't answer over ACP.`),
      INITIALIZE_TIMEOUT
    );
    return this.request("initialize", {
      protocolVersion: PROTOCOL_VERSION,
      clientCapabilities: {
        fs: { readTextFile: false, writeTextFile: false },
        terminal: false
      },
      clientInfo: {
        name: "orchestrat",
        title: "Orchestrat",
        version: this.options.clientVersion ?? "0.0.0"
      }
    }).then((response) => {
      clearTimeout(timer);
      const capabilities = response.agentCapabilities as Message | undefined;
      this.loadSession = capabilities?.loadSession === true;
    });
  }

  private async openSession() {
    const base = { cwd: this.options.cwd, mcpServers: [] };
    try {
      let response: Message;
      if (this.options.resume) {
        if (!this.loadSession)
          throw new Error(
            `${this.options.label} can't resume sessions over ACP.`
          );
        response = await this.request("session/load", {
          ...base,
          sessionId: this.options.resume
        });
        this.sessionId = this.options.resume;
      } else {
        response = await this.request("session/new", base);
        if (typeof response.sessionId !== "string")
          throw new Error(`${this.options.label} didn't start a session.`);
        this.sessionId = response.sessionId;
      }
      this.session(response);
    } catch (error) {
      const message = (error as Error).message;
      throw Object.assign(
        new Error(
          /auth/i.test(message)
            ? `${this.options.label} needs you to sign in first. Run it once on its own, sign in, then try again. (${message})`
            : message
        ),
        { initialized: true }
      );
    }
  }

  /** Reads models and options from a session/new or session/load answer. */
  private session(response: Message) {
    if (Array.isArray(response.configOptions))
      this.configOptions = response.configOptions as ConfigOption[];
    const models = response.models as Message | undefined;
    if (models && Array.isArray(models.availableModels))
      this.models = {
        current:
          typeof models.currentModelId === "string"
            ? models.currentModelId
            : null,
        available: models.availableModels as Message[]
      };
  }

  usage(): DriverUsage | undefined {
    if (!this.context) return undefined;
    return {
      limits: [],
      context_tokens: this.context.tokens,
      context_window: this.context.window,
      plan: null
    };
  }

  private option(category: string) {
    return this.configOptions.find(
      (option) =>
        option.category === category &&
        (option.type === undefined || option.type === "select")
    );
  }

  private currentModel() {
    const option = this.option("model");
    if (option && typeof option.currentValue === "string")
      return option.currentValue;
    return this.models?.current ?? null;
  }

  private modelName(id: string | null) {
    if (!id) return null;
    const option = this.option("model");
    const choice = option
      ? selectChoices(option.options).find((choice) => choice.id === id)
      : undefined;
    if (choice) return choice.label;
    const model = this.models?.available.find((item) => item.modelId === id);
    return typeof model?.name === "string" ? model.name : id;
  }

  async capabilities(): Promise<DriverCapabilities> {
    const modelOption = this.option("model");
    const models: LiveChoice[] = modelOption
      ? selectChoices(modelOption.options)
      : (this.models?.available ?? [])
          .filter((model) => typeof model.modelId === "string")
          .map((model) => ({
            id: String(model.modelId),
            label: String(model.name ?? model.modelId),
            ...(typeof model.description === "string" && model.description
              ? { description: clip(model.description, 500) }
              : {})
          }));
    const effortOption = this.option("thought_level");
    return {
      models: models.slice(0, 200),
      model: this.currentModel(),
      efforts: effortOption
        ? selectChoices(effortOption.options).map((choice) => ({
            ...choice,
            label: choice.label || effortLabel(choice.id)
          }))
        : [],
      effort:
        effortOption && typeof effortOption.currentValue === "string"
          ? effortOption.currentValue
          : null,
      speeds: [],
      speed: null,
      commands: this.commands.slice(0, 500).map((command) => ({
        name: command.name,
        description: clip(command.description, 500),
        kind: "command" as const
      }))
    };
  }

  /** The prompt blocks: text (with a leading /command) and linked files. */
  private prompt(prompt: string, options?: LiveTurnOptions | null) {
    const attachments = options?.attachments ?? [];
    const commands = attachments.filter(
      (item) => item.type === "command" || item.type === "skill"
    );
    const agents = attachments
      .filter((item) => item.type === "agent")
      .map((item) => `@${item.name}`);
    const lead = commands[0] ? `/${commands[0].name} ` : "";
    const extra = commands
      .slice(1)
      .map((item) => `Also use /${item.name}.`)
      .join(" ");
    const text = `${lead}${[prompt, agents.join(" "), extra].filter(Boolean).join(" ")}`;
    const blocks: Message[] = [{ type: "text", text: text.trim() }];
    for (const item of attachments) {
      if (item.type !== "file") continue;
      const path = item.path ?? item.name;
      const absolute = isAbsolute(path) ? path : join(this.options.cwd, path);
      blocks.push({
        type: "resource_link",
        name: item.name,
        uri: pathToFileURL(absolute).href
      });
    }
    return blocks;
  }

  /** Applies a model or effort the person picked, before the prompt. */
  private async applyOptions(
    options: LiveTurnOptions | null | undefined,
    handlers: TurnHandlers
  ) {
    const changed: string[] = [];
    if (options?.model && options.model !== this.currentModel()) {
      const option = this.option("model");
      if (option) await this.setOption(option, options.model);
      else if (this.models) {
        await this.request("session/set_model", {
          sessionId: this.sessionId,
          modelId: options.model
        });
        this.models.current = options.model;
      }
      changed.push(`model ${this.modelName(options.model) ?? options.model}`);
    }
    const effort = this.option("thought_level");
    if (effort && options?.effort && options.effort !== effort.currentValue) {
      await this.setOption(effort, options.effort);
      changed.push(`effort ${effortLabel(options.effort).toLowerCase()}`);
    }
    if (changed.length)
      handlers.onEvent({ kind: "status", text: `Using ${changed.join(", ")}` });
  }

  private async setOption(option: ConfigOption, value: string) {
    const response = await this.request("session/set_config_option", {
      sessionId: this.sessionId,
      configId: option.id,
      value
    });
    if (Array.isArray(response.configOptions))
      this.configOptions = response.configOptions as ConfigOption[];
    else option.currentValue = value;
  }

  async runTurn(
    prompt: string,
    handlers: TurnHandlers,
    options?: LiveTurnOptions | null
  ): Promise<TurnOutcome> {
    if (this.exited || !this.sessionId)
      return {
        status: "failed",
        result: "",
        error: `${this.options.label} isn't running.`
      };
    if (this.turn) throw new Error("A turn is already running");
    const done = new Promise<TurnOutcome>((resolve) => {
      this.turn = {
        handlers,
        resolve,
        interrupted: false,
        text: "",
        thinking: "",
        lastMessage: "",
        started: new Set(),
        finished: new Set(),
        costBase: this.cost
      };
    });
    const turn = this.turn!;
    const finish = (outcome: Omit<TurnOutcome, "result">) => {
      if (this.turn !== turn) return;
      this.flush();
      this.turn = undefined;
      turn.resolve({ ...outcome, result: turn.lastMessage });
    };
    try {
      await this.applyOptions(options, handlers);
      if (turn.interrupted) {
        finish({ status: "interrupted" });
        return done;
      }
      const response = await this.request("session/prompt", {
        sessionId: this.sessionId,
        prompt: this.prompt(prompt, options)
      });
      const stop = String(response.stopReason ?? "end_turn");
      const usage = this.turnUsage(turn, response.usage as Message | undefined);
      finish({
        status:
          stop === "cancelled" || turn.interrupted
            ? "interrupted"
            : "completed",
        ...(stop === "refusal"
          ? { error: `${this.options.label} refused the request.` }
          : stop === "max_tokens" || stop === "max_turn_requests"
            ? { error: `${this.options.label} stopped early (${stop}).` }
            : {}),
        ...(usage ? { usage } : {})
      });
    } catch (error) {
      finish({
        status: turn.interrupted ? "interrupted" : "failed",
        error: clip(
          error instanceof Error
            ? error.message
            : `${this.options.label} refused the turn.`,
          2000
        )
      });
    }
    return done;
  }

  /** Token counts if the agent reports them, and the cost change. */
  private turnUsage(turn: ActiveTurn, usage: Message | undefined) {
    const count = (value: unknown) =>
      typeof value === "number" && Number.isFinite(value) && value > 0
        ? value
        : 0;
    const model = this.modelName(this.currentModel());
    const cost =
      this.cost !== null ? this.cost - (turn.costBase ?? 0) : undefined;
    if (!usage && cost === undefined) return undefined;
    const cached = count(usage?.cachedReadTokens);
    const part = {
      input_tokens: count(usage?.inputTokens),
      output_tokens: count(usage?.outputTokens),
      cache_read_input_tokens: cached,
      cache_creation_input_tokens: count(usage?.cachedWriteTokens),
      ...(cost !== undefined && cost >= 0 ? { cost_usd: cost } : {})
    };
    return {
      ...(model ? { model } : {}),
      ...part,
      reasoning_tokens: count(usage?.thoughtTokens),
      ...(model ? { models: { [model]: part } } : {})
    };
  }

  interrupt() {
    if (!this.turn || this.turn.interrupted) return;
    this.turn.interrupted = true;
    if (this.sessionId)
      this.send({
        jsonrpc: "2.0",
        method: "session/cancel",
        params: { sessionId: this.sessionId }
      });
  }

  async close() {
    if (!this.child || this.exited) return;
    const child = this.child;
    child.stdin?.end();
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

  private send(message: Message) {
    this.child?.stdin?.write(`${JSON.stringify(message)}\n`);
  }

  private request(method: string, params: Message): Promise<Message> {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.send({ jsonrpc: "2.0", id, method, params });
    });
  }

  private receive(line: string) {
    let message: Message;
    try {
      message = JSON.parse(line) as Message;
    } catch {
      return;
    }
    const hasId =
      typeof message.id === "number" || typeof message.id === "string";
    if (hasId && typeof message.method === "string") {
      void this.agentRequest(message);
      return;
    }
    if (hasId) {
      const waiter = this.pending.get(message.id as number);
      if (!waiter) return;
      this.pending.delete(message.id as number);
      const error = message.error as Message | undefined;
      if (error) {
        const data = error.data as Message | string | undefined;
        const detail =
          typeof data === "string"
            ? data
            : typeof data?.details === "string"
              ? data.details
              : "";
        waiter.reject(
          new Error(
            [String(error.message ?? "Request failed"), detail]
              .filter(Boolean)
              .join(": ")
          )
        );
      } else waiter.resolve((message.result as Message) ?? {});
      return;
    }
    if (message.method === "session/update")
      this.update((message.params as Message | undefined) ?? {});
  }

  /** Sends text or thinking gathered from chunks as one event. */
  private flush() {
    const turn = this.turn;
    if (!turn) return;
    if (turn.thinking.trim())
      turn.handlers.onEvent({
        kind: "thinking",
        text: clip(turn.thinking.trim(), TEXT_LIMIT)
      });
    turn.thinking = "";
    if (turn.text.trim()) {
      turn.lastMessage = turn.text.trim();
      turn.handlers.onEvent({
        kind: "text",
        text: clip(turn.lastMessage, TEXT_LIMIT)
      });
    }
    turn.text = "";
  }

  private update(params: Message) {
    if (this.sessionId && params.sessionId !== this.sessionId) return;
    const update = (params.update as Message | undefined) ?? {};
    switch (update.sessionUpdate) {
      case "available_commands_update":
        this.commands = (
          Array.isArray(update.availableCommands)
            ? (update.availableCommands as Message[])
            : []
        )
          .filter((command) => typeof command.name === "string")
          .map((command) => ({
            name: String(command.name).replace(/^\//, ""),
            description: String(command.description ?? "")
          }));
        return;
      case "config_option_update":
        if (Array.isArray(update.configOptions))
          this.configOptions = update.configOptions as ConfigOption[];
        return;
      case "usage_update": {
        const used = Number(update.used);
        const size = Number(update.size);
        if (Number.isFinite(used) && used >= 0)
          this.context = {
            tokens: used,
            window: Number.isFinite(size) && size > 0 ? size : null
          };
        const cost = update.cost as Message | null | undefined;
        if (
          cost &&
          typeof cost.amount === "number" &&
          String(cost.currency ?? "USD").toUpperCase() === "USD"
        )
          this.cost = cost.amount;
        return;
      }
      default:
        break;
    }
    // Everything else belongs to the running turn (a loaded session replays
    // its history first; that isn't shown again).
    const turn = this.turn;
    if (!turn) return;
    switch (update.sessionUpdate) {
      case "agent_message_chunk": {
        if (turn.thinking) {
          const text = turn.text;
          turn.text = "";
          this.flush();
          turn.text = text;
        }
        turn.text += blockText(update.content);
        return;
      }
      case "agent_thought_chunk":
        if (turn.text) this.flush();
        turn.thinking += blockText(update.content);
        return;
      case "tool_call":
      case "tool_call_update":
        this.toolCall(turn, update);
        return;
      case "plan": {
        const entries = Array.isArray(update.entries)
          ? (update.entries as Message[])
          : [];
        if (!entries.length) return;
        this.flush();
        turn.handlers.onEvent({
          kind: "status",
          text: clip(
            `Plan:\n${entries
              .map(
                (entry) =>
                  `${entry.status === "completed" ? "✓" : entry.status === "in_progress" ? "›" : "○"} ${String(entry.content ?? "")}`
              )
              .join("\n")}`,
            TEXT_LIMIT
          )
        });
        return;
      }
      default:
        return;
    }
  }

  private toolCall(turn: ActiveTurn, update: Message) {
    const id = String(update.toolCallId ?? "");
    if (!id) return;
    const tool = String(update.kind ?? update.name ?? "tool");
    if (!turn.started.has(id)) {
      turn.started.add(id);
      this.flush();
      turn.handlers.onEvent({
        kind: "tool_call",
        tool,
        tool_call_id: id,
        summary: toolSummary(update)
      });
    }
    const status = update.status;
    if (
      (status === "completed" || status === "failed") &&
      !turn.finished.has(id)
    ) {
      turn.finished.add(id);
      turn.handlers.onEvent({
        kind: "tool_result",
        tool,
        tool_call_id: id,
        text: clip(toolOutput(update), TEXT_LIMIT),
        is_error: status === "failed"
      });
    }
  }

  private async agentRequest(message: Message) {
    const id = message.id;
    const method = String(message.method);
    const params = (message.params as Message | undefined) ?? {};
    if (method !== "session/request_permission") {
      this.send({
        jsonrpc: "2.0",
        id,
        error: { code: -32601, message: `Orchestrat doesn't handle ${method}` }
      });
      return;
    }
    const options = Array.isArray(params.options)
      ? (params.options as Message[])
      : [];
    const pick = (...kinds: string[]) => {
      for (const kind of kinds) {
        const found = options.find((option) => option.kind === kind);
        if (found) return String(found.optionId);
      }
      return undefined;
    };
    const turn = this.turn;
    const call = (params.toolCall as Message | undefined) ?? {};
    let outcome: Message = { outcome: "cancelled" };
    if (turn && !turn.interrupted) {
      this.flush();
      const answer = await turn.handlers
        .onApproval({
          requestId: String(call.toolCallId ?? id),
          tool: String(call.kind ?? call.name ?? "tool"),
          summary: toolSummary(call)
        })
        .catch(() => ({ decision: "deny" as const }));
      const chosen =
        answer.decision === "allow"
          ? pick("allow_once", "allow_always")
          : pick("reject_once", "reject_always");
      if (chosen && !turn.interrupted)
        outcome = { outcome: "selected", optionId: chosen };
    }
    this.send({ jsonrpc: "2.0", id, result: { outcome } });
  }
}

/** Choices of a select option, flat or grouped. */
function selectChoices(options: unknown): LiveChoice[] {
  if (!Array.isArray(options)) return [];
  const flat = (options as Message[]).flatMap((option) =>
    Array.isArray(option.options) ? (option.options as Message[]) : [option]
  );
  return flat
    .filter((option) => typeof option.value === "string")
    .map((option) => ({
      id: String(option.value),
      label: String(option.name ?? option.value),
      ...(typeof option.description === "string" && option.description
        ? { description: clip(option.description, 500) }
        : {})
    }));
}

/** The text of a content block. */
function blockText(content: unknown) {
  if (!content || typeof content !== "object") return "";
  const block = content as Message;
  if (block.type === "text") return String(block.text ?? "");
  if (block.type === "resource_link") return String(block.uri ?? "");
  return "";
}

function toolSummary(call: Message) {
  const title = typeof call.title === "string" ? call.title.trim() : "";
  if (title) return clip(title.replace(/\s+/g, " "), SUMMARY_LIMIT);
  const locations = Array.isArray(call.locations)
    ? (call.locations as Message[])
        .map((location) => String(location.path ?? ""))
        .filter(Boolean)
    : [];
  if (locations.length) return clip(locations.join(", "), SUMMARY_LIMIT);
  return summarizeToolInput(String(call.kind ?? "tool"), call.rawInput);
}

function toolOutput(call: Message) {
  const content = Array.isArray(call.content)
    ? (call.content as Message[])
    : [];
  const parts = content.map((item) => {
    if (item.type === "content") return blockText(item.content);
    if (item.type === "diff") return `Edited ${String(item.path ?? "a file")}`;
    return "";
  });
  const text = parts.filter(Boolean).join("\n");
  if (text) return text;
  if (call.rawOutput === undefined || call.rawOutput === null) return "";
  return typeof call.rawOutput === "string"
    ? call.rawOutput
    : JSON.stringify(call.rawOutput);
}

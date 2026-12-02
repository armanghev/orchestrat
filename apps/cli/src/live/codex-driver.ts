import type { ChildProcess, SpawnOptions } from "node:child_process";
import { spawn as nodeSpawn } from "node:child_process";
import { createInterface } from "node:readline";
import type { LiveChoice, LiveTurnOptions } from "@orchestrat/protocol";
import {
  clip,
  effortLabel,
  summarizeToolInput,
  SUMMARY_LIMIT,
  TEXT_LIMIT,
  type AgentDriver,
  type DriverCapabilities,
  type TurnHandlers,
  type TurnOutcome
} from "./driver.js";

type Spawn = (
  command: string,
  args: string[],
  options: SpawnOptions
) => ChildProcess;

export type CodexDriverOptions = {
  cwd: string;
  env: NodeJS.ProcessEnv;
  /** A thread id to resume. */
  resume?: string;
  /** Extra arguments for `codex`, placed before `app-server` (e.g. -c ...). */
  extraArgs?: string[];
  binary?: string;
  clientVersion?: string;
  spawn?: Spawn;
};

type Message = Record<string, unknown>;
type ActiveTurn = {
  id?: string;
  handlers: TurnHandlers;
  resolve: (outcome: TurnOutcome) => void;
  interrupted: boolean;
  lastMessage: string;
  usage?: Record<string, unknown>;
};

/**
 * Drives Codex through `codex app-server`, the JSON-RPC protocol (one JSON
 * object per line) the Codex IDE extension uses. Approvals arrive as server
 * requests and are answered from the terminal or the dashboard. The user's own
 * approval and sandbox settings apply.
 */
export class CodexDriver implements AgentDriver {
  readonly harness = "codex" as const;
  private child?: ChildProcess;
  private threadId?: string;
  private turn?: ActiveTurn;
  private nextId = 1;
  private readonly pending = new Map<
    number,
    { resolve: (value: Message) => void; reject: (error: Error) => void }
  >();
  private exitListeners: ((reason: string) => void)[] = [];
  private exited = false;
  private stderrTail = "";
  private model: string | null = null;
  private effort: string | null = null;
  private speed: string | null = null;
  private catalog?: Message[];

  constructor(private readonly options: CodexDriverOptions) {}

  externalSessionId() {
    return this.threadId;
  }

  onExit(listener: (reason: string) => void) {
    this.exitListeners.push(listener);
  }

  async start() {
    const spawn = this.options.spawn ?? nodeSpawn;
    const child = spawn(
      this.options.binary ?? "codex",
      [...(this.options.extraArgs ?? []), "app-server"],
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
    createInterface({ input: child.stdout! }).on("line", (line) =>
      this.receive(line)
    );
    const ended = (reason: string) => {
      if (this.exited) return;
      this.exited = true;
      for (const { reject } of this.pending.values()) reject(new Error(reason));
      this.pending.clear();
      this.turn?.resolve({
        status: "failed",
        result: this.turn.lastMessage,
        error: reason
      });
      this.turn = undefined;
      for (const listener of this.exitListeners) listener(reason);
    };
    child.on("error", (error) =>
      ended(
        (error as NodeJS.ErrnoException).code === "ENOENT"
          ? "Codex isn't installed or `codex` isn't on PATH."
          : error.message
      )
    );
    child.on("exit", (code, signal) =>
      ended(`Codex exited (${signal ?? code})`)
    );
    await this.request("initialize", {
      clientInfo: {
        name: "orchestrat",
        title: "Orchestrat",
        version: this.options.clientVersion ?? "0.0.0"
      },
      capabilities: null
    });
    this.send({ method: "initialized" });
    const response = this.options.resume
      ? await this.request("thread/resume", {
          threadId: this.options.resume,
          cwd: this.options.cwd
        })
      : await this.request("thread/start", { cwd: this.options.cwd });
    const thread = response.thread as Message | undefined;
    if (typeof thread?.id !== "string")
      throw new Error("Codex didn't start a thread");
    this.threadId = thread.id;
    if (typeof response.model === "string") this.model = response.model;
    if (typeof response.reasoningEffort === "string")
      this.effort = response.reasoningEffort;
    this.speed =
      typeof response.serviceTier === "string"
        ? response.serviceTier
        : "default";
  }

  async capabilities(): Promise<DriverCapabilities> {
    if (!this.catalog) {
      const listed: Message = await this.request("model/list", {}).catch(
        () => ({})
      );
      this.catalog = (
        Array.isArray(listed.data) ? (listed.data as Message[]) : []
      ).filter((model) => model && model.hidden !== true);
    }
    const catalog = this.catalog;
    const current = catalog.find(
      (model) => model.id === this.model || model.model === this.model
    );
    const source = current ?? catalog.find((model) => model.isDefault === true);
    const models: LiveChoice[] = catalog.map((model) => ({
      id: String(model.id),
      label: String(model.displayName ?? model.id),
      ...(typeof model.description === "string" && model.description
        ? { description: clip(model.description, 500) }
        : {})
    }));
    // A custom provider's model isn't in the catalog; still show it.
    if (this.model && !current)
      models.unshift({ id: this.model, label: this.model });
    const efforts = (
      Array.isArray(source?.supportedReasoningEfforts)
        ? (source.supportedReasoningEfforts as Message[])
        : []
    ).map((option) => ({
      id: String(option.reasoningEffort),
      label: effortLabel(String(option.reasoningEffort)),
      ...(typeof option.description === "string"
        ? { description: clip(option.description, 500) }
        : {})
    }));
    const tiers = Array.isArray(source?.serviceTiers)
      ? (source.serviceTiers as Message[])
      : [];
    const skills: Message = await this.request("skills/list", {
      cwds: [this.options.cwd]
    }).catch(() => ({}));
    const entries = Array.isArray(skills.data)
      ? (skills.data as Message[])
      : [];
    return {
      models,
      model: this.model,
      efforts,
      effort:
        this.effort ??
        (typeof source?.defaultReasoningEffort === "string"
          ? source.defaultReasoningEffort
          : null),
      speeds: tiers.length
        ? [
            { id: "default", label: "Standard" },
            ...tiers.map((tier) => ({
              id: String(tier.id),
              label: String(tier.name ?? tier.id),
              ...(typeof tier.description === "string"
                ? { description: clip(tier.description, 500) }
                : {})
            }))
          ]
        : [],
      speed: tiers.length ? this.speed : null,
      commands: entries
        .flatMap((entry) =>
          Array.isArray(entry.skills) ? (entry.skills as Message[]) : []
        )
        .filter(
          (skill) => skill.enabled !== false && typeof skill.name === "string"
        )
        .map((skill) => ({
          name: String(skill.name),
          description: clip(String(skill.description ?? ""), 500),
          kind: "skill" as const,
          ...(typeof skill.path === "string" ? { path: skill.path } : {})
        }))
        .slice(0, 500)
    };
  }

  /** Turn input: the prompt, then skills and file mentions as their own items. */
  private input(prompt: string, options?: LiveTurnOptions | null) {
    const text: Message = { type: "text", text: prompt, text_elements: [] };
    const items: Message[] = [text];
    for (const item of options?.attachments ?? []) {
      if (item.type === "file")
        items.push({
          type: "mention",
          name: item.name.split("/").at(-1) ?? item.name,
          path: item.path ?? item.name
        });
      else if (item.path)
        items.push({ type: "skill", name: item.name, path: item.path });
      else text.text = `${String(text.text)} ${"$"}${item.name}`;
    }
    return items;
  }

  async runTurn(
    prompt: string,
    handlers: TurnHandlers,
    options?: LiveTurnOptions | null
  ): Promise<TurnOutcome> {
    if (this.exited || !this.threadId)
      return { status: "failed", result: "", error: "Codex isn't running." };
    if (this.turn) throw new Error("A turn is already running");
    const done = new Promise<TurnOutcome>((resolve) => {
      this.turn = { handlers, resolve, interrupted: false, lastMessage: "" };
    });
    try {
      const overrides: Message = {};
      const changed: string[] = [];
      if (options?.model && options.model !== this.model) {
        overrides.model = options.model;
        changed.push(`model ${options.model}`);
      }
      if (options?.effort && options.effort !== this.effort) {
        overrides.effort = options.effort;
        changed.push(`effort ${effortLabel(options.effort).toLowerCase()}`);
      }
      if (options?.speed && options.speed !== this.speed) {
        overrides.serviceTier = options.speed;
        changed.push(
          options.speed === "default"
            ? "standard speed"
            : `speed ${options.speed}`
        );
      }
      const response = await this.request("turn/start", {
        threadId: this.threadId,
        input: this.input(prompt, options),
        ...overrides
      });
      // Codex keeps these for the turns that follow.
      if (options?.model) this.model = options.model;
      if (options?.effort) this.effort = options.effort;
      if (options?.speed) this.speed = options.speed;
      if (changed.length)
        handlers.onEvent({
          kind: "status",
          text: `Using ${changed.join(", ")}`
        });
      const started = response.turn as Message | undefined;
      const turn = this.turn as ActiveTurn | undefined;
      if (turn && typeof started?.id === "string") {
        turn.id = started.id;
        if (turn.interrupted) this.sendInterrupt();
      }
    } catch (error) {
      const turn = this.turn as ActiveTurn | undefined;
      this.turn = undefined;
      turn?.resolve({
        status: "failed",
        result: "",
        error:
          error instanceof Error ? error.message : "Codex refused the turn."
      });
    }
    return done;
  }

  interrupt() {
    if (!this.turn || this.turn.interrupted) return;
    this.turn.interrupted = true;
    if (this.turn.id) this.sendInterrupt();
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

  private sendInterrupt() {
    void this.request("turn/interrupt", {
      threadId: this.threadId,
      turnId: this.turn!.id
    }).catch(() => undefined);
  }

  private send(message: Message) {
    this.child?.stdin?.write(`${JSON.stringify(message)}\n`);
  }

  private request(method: string, params: Message): Promise<Message> {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.send({ id, method, params });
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
      void this.serverRequest(message);
      return;
    }
    if (hasId) {
      const waiter = this.pending.get(message.id as number);
      if (!waiter) return;
      this.pending.delete(message.id as number);
      const error = message.error as Message | undefined;
      if (error)
        waiter.reject(
          new Error(String(error.message ?? "Codex request failed"))
        );
      else waiter.resolve((message.result as Message) ?? {});
      return;
    }
    if (typeof message.method === "string")
      this.notification(message.method, (message.params as Message) ?? {});
  }

  private ours(params: Message) {
    const turn = this.turn;
    if (!turn) return undefined;
    if (
      typeof params.turnId === "string" &&
      turn.id &&
      params.turnId !== turn.id
    )
      return undefined;
    return turn;
  }

  private notification(method: string, params: Message) {
    const turn = this.ours(params);
    if (!turn) return;
    const item = params.item as Message | undefined;
    switch (method) {
      case "error": {
        const error = params.error as Message | undefined;
        if (error?.message)
          turn.handlers.onEvent({
            kind: params.willRetry ? "status" : "error",
            text: clip(String(error.message), SUMMARY_LIMIT)
          });
        return;
      }
      case "item/started":
        if (item) this.itemStarted(turn, item);
        return;
      case "item/completed":
        if (item) this.itemCompleted(turn, item);
        return;
      case "thread/tokenUsage/updated": {
        const usage = params.tokenUsage as Message | undefined;
        const last = (usage?.last ?? usage?.total) as Message | undefined;
        if (last)
          turn.usage = {
            input_tokens: last.inputTokens,
            output_tokens: last.outputTokens,
            cache_read_input_tokens: last.cachedInputTokens
          };
        return;
      }
      case "turn/completed": {
        const finished = params.turn as Message | undefined;
        if (turn.id && finished?.id && finished.id !== turn.id) return;
        this.turn = undefined;
        const status = String(finished?.status ?? "completed");
        const error = finished?.error as Message | null | undefined;
        turn.resolve({
          status:
            status === "interrupted" || turn.interrupted
              ? "interrupted"
              : status === "failed"
                ? "failed"
                : "completed",
          result: turn.lastMessage,
          ...(error?.message
            ? { error: clip(String(error.message), 2000) }
            : {}),
          ...(turn.usage ? { usage: turn.usage } : {})
        });
        return;
      }
      default:
        return;
    }
  }

  private itemStarted(turn: ActiveTurn, item: Message) {
    const id = String(item.id ?? "");
    switch (item.type) {
      case "commandExecution":
        turn.handlers.onEvent({
          kind: "tool_call",
          tool: "shell",
          tool_call_id: id,
          summary: clip(String(item.command ?? ""), SUMMARY_LIMIT)
        });
        return;
      case "fileChange":
        turn.handlers.onEvent({
          kind: "tool_call",
          tool: "edit",
          tool_call_id: id,
          summary: fileChangeSummary(item)
        });
        return;
      case "mcpToolCall":
      case "dynamicToolCall":
        turn.handlers.onEvent({
          kind: "tool_call",
          tool: [item.server ?? item.namespace, item.tool]
            .filter(Boolean)
            .join("."),
          tool_call_id: id,
          summary: summarizeToolInput(String(item.tool), item.arguments)
        });
        return;
      case "webSearch":
        turn.handlers.onEvent({
          kind: "tool_call",
          tool: "web_search",
          tool_call_id: id,
          summary: clip(String(item.query ?? ""), SUMMARY_LIMIT)
        });
        return;
      default:
        return;
    }
  }

  private itemCompleted(turn: ActiveTurn, item: Message) {
    const id = String(item.id ?? "");
    switch (item.type) {
      case "agentMessage": {
        const text = String(item.text ?? "");
        if (!text) return;
        turn.lastMessage = text;
        turn.handlers.onEvent({ kind: "text", text: clip(text, TEXT_LIMIT) });
        return;
      }
      case "reasoning": {
        const summary = Array.isArray(item.summary)
          ? (item.summary as unknown[]).map(String).join("\n")
          : "";
        if (summary.trim())
          turn.handlers.onEvent({
            kind: "thinking",
            text: clip(summary, TEXT_LIMIT)
          });
        return;
      }
      case "commandExecution": {
        const declined = item.status === "declined";
        turn.handlers.onEvent({
          kind: "tool_result",
          tool: "shell",
          tool_call_id: id,
          text: declined
            ? "Declined"
            : clip(String(item.aggregatedOutput ?? ""), TEXT_LIMIT),
          is_error:
            declined ||
            (typeof item.exitCode === "number"
              ? item.exitCode !== 0
              : item.status === "failed")
        });
        return;
      }
      case "fileChange":
        turn.handlers.onEvent({
          kind: "tool_result",
          tool: "edit",
          tool_call_id: id,
          text: clip(
            ((item.changes as Message[] | undefined) ?? [])
              .map((change) => String(change.diff ?? ""))
              .join("\n"),
            TEXT_LIMIT
          ),
          is_error: item.status === "failed" || item.status === "declined"
        });
        return;
      case "mcpToolCall":
      case "dynamicToolCall":
        turn.handlers.onEvent({
          kind: "tool_result",
          tool_call_id: id,
          text: clip(
            JSON.stringify(
              item.result ?? item.contentItems ?? item.error ?? ""
            ),
            TEXT_LIMIT
          ),
          is_error: Boolean(item.error) || item.success === false
        });
        return;
      default:
        return;
    }
  }

  private async serverRequest(message: Message) {
    const id = message.id;
    const method = String(message.method);
    const params = (message.params as Message | undefined) ?? {};
    const respond = (result: Message) => this.send({ id, result });
    const refuse = (text: string) =>
      this.send({ id, error: { code: -32601, message: text } });
    const approval = async (tool: string, summary: string) => {
      const turn = this.turn;
      if (!turn) return { decision: "deny" as const };
      try {
        return await turn.handlers.onApproval({
          requestId: String(params.approvalId ?? params.itemId ?? id),
          tool,
          summary: clip(summary, SUMMARY_LIMIT)
        });
      } catch {
        return { decision: "deny" as const };
      }
    };
    switch (method) {
      case "item/commandExecution/requestApproval": {
        const answer = await approval(
          "shell",
          [params.command, params.reason].filter(Boolean).join(" — ") ||
            "Run a command"
        );
        return respond({
          decision: answer.decision === "allow" ? "accept" : "decline"
        });
      }
      case "item/fileChange/requestApproval": {
        const answer = await approval(
          "edit",
          String(params.reason ?? params.grantRoot ?? "Change files")
        );
        return respond({
          decision: answer.decision === "allow" ? "accept" : "decline"
        });
      }
      // Older servers.
      case "execCommandApproval":
      case "applyPatchApproval": {
        const command = Array.isArray(params.command)
          ? (params.command as unknown[]).map(String).join(" ")
          : "";
        const answer = await approval(
          method === "execCommandApproval" ? "shell" : "edit",
          command || String(params.reason ?? "Change files")
        );
        return respond({
          decision: answer.decision === "allow" ? "approved" : "denied"
        });
      }
      default:
        return refuse(`Orchestrat doesn't handle ${method}`);
    }
  }
}

function fileChangeSummary(item: Message) {
  const changes = (item.changes as Message[] | undefined) ?? [];
  return clip(
    changes.map((change) => String(change.path ?? "")).join(", ") ||
      "file changes",
    SUMMARY_LIMIT
  );
}

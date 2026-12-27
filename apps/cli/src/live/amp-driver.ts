import type { ChildProcess, SpawnOptions } from "node:child_process";
import { spawn as nodeSpawn } from "node:child_process";
import { createInterface } from "node:readline";
import type { LiveTurnOptions } from "@orchestrat/protocol";
import {
  clip,
  promptWithMentions,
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

export type AmpDriverOptions = {
  cwd: string;
  env: NodeJS.ProcessEnv;
  /** A thread id (T-…) to continue. */
  resume?: string;
  /** Extra arguments for `amp`. */
  extraArgs?: string[];
  binary?: string;
  spawn?: Spawn;
};

type Message = Record<string, unknown>;

/**
 * Drives Amp through execute mode with streaming JSON. Each turn is one
 * `amp -x --stream-json --stream-json-input` run (`amp threads continue
 * <thread>` after the first), so the thread carries the conversation.
 * Amp has no way to ask for approval in execute mode: a tool that needs it
 * ends the turn, and Amp's own permission settings decide what runs.
 */
export class AmpDriver implements AgentDriver {
  readonly harness = "amp" as const;
  private threadId?: string;
  private child?: ChildProcess;
  private interrupted = false;
  private closed = false;
  private exitListeners: ((reason: string) => void)[] = [];

  constructor(private readonly options: AmpDriverOptions) {
    this.threadId = options.resume;
  }

  externalSessionId() {
    return this.threadId;
  }

  onExit(listener: (reason: string) => void) {
    this.exitListeners.push(listener);
  }

  /** Checks that Amp runs; the thread starts with the first turn. */
  async start() {
    const spawn = this.options.spawn ?? nodeSpawn;
    await new Promise<void>((resolve, reject) => {
      const child = spawn(this.options.binary ?? "amp", ["--version"], {
        cwd: this.options.cwd,
        env: this.options.env,
        stdio: ["ignore", "ignore", "ignore"]
      });
      child.once("error", (error) =>
        reject(
          (error as NodeJS.ErrnoException).code === "ENOENT"
            ? new Error("Amp isn't installed or `amp` isn't on PATH.")
            : error
        )
      );
      child.once("exit", () => resolve());
    });
  }

  async capabilities(): Promise<DriverCapabilities> {
    return {
      models: [],
      model: null,
      efforts: [],
      effort: null,
      speeds: [],
      speed: null,
      commands: []
    };
  }

  usage(): DriverUsage | undefined {
    return undefined;
  }

  async runTurn(
    prompt: string,
    handlers: TurnHandlers,
    options?: LiveTurnOptions | null
  ): Promise<TurnOutcome> {
    if (this.closed)
      return { status: "failed", result: "", error: "Amp isn't running." };
    if (this.child) throw new Error("A turn is already running");
    this.interrupted = false;
    const spawn = this.options.spawn ?? nodeSpawn;
    const args = [
      ...(this.threadId ? ["threads", "continue", this.threadId] : []),
      "--execute",
      "--stream-json",
      "--stream-json-input",
      ...(this.options.extraArgs ?? [])
    ];
    const child = spawn(this.options.binary ?? "amp", args, {
      cwd: this.options.cwd,
      env: this.options.env,
      stdio: ["pipe", "pipe", "pipe"]
    });
    this.child = child;
    const text = promptWithMentions(prompt, options?.attachments);
    child.stdin?.end(
      `${JSON.stringify({
        type: "user",
        message: { role: "user", content: [{ type: "text", text }] }
      })}\n`
    );
    let stderr = "";
    child.stderr?.on("data", (chunk: Buffer) => {
      stderr = (stderr + chunk.toString()).slice(-2000);
    });
    let lastMessage = "";
    let result: Message | undefined;
    const tools = new Map<string, string>();
    const totals = {
      input_tokens: 0,
      output_tokens: 0,
      cache_read_input_tokens: 0,
      cache_creation_input_tokens: 0
    };
    const count = (value: unknown) =>
      typeof value === "number" && Number.isFinite(value) && value > 0
        ? value
        : 0;
    createInterface({ input: child.stdout! }).on("line", (line) => {
      let message: Message;
      try {
        message = JSON.parse(line) as Message;
      } catch {
        return;
      }
      if (typeof message.session_id === "string" && message.session_id)
        this.threadId = message.session_id;
      // Subagent activity stays inside its tool call.
      if (message.parent_tool_use_id) return;
      const body = (message.message as Message | undefined) ?? {};
      const content = Array.isArray(body.content)
        ? (body.content as Message[])
        : [];
      if (message.type === "assistant") {
        const usage = body.usage as Message | undefined;
        if (usage) {
          totals.input_tokens += count(usage.input_tokens);
          totals.output_tokens += count(usage.output_tokens);
          totals.cache_read_input_tokens += count(
            usage.cache_read_input_tokens
          );
          totals.cache_creation_input_tokens += count(
            usage.cache_creation_input_tokens
          );
        }
        for (const block of content) {
          if (block.type === "text" && String(block.text ?? "").trim()) {
            lastMessage = String(block.text);
            handlers.onEvent({
              kind: "text",
              text: clip(lastMessage, TEXT_LIMIT)
            });
          } else if (block.type === "thinking" && block.thinking)
            handlers.onEvent({
              kind: "thinking",
              text: clip(String(block.thinking), TEXT_LIMIT)
            });
          else if (block.type === "tool_use") {
            const id = String(block.id ?? "");
            const name = String(block.name ?? "tool");
            tools.set(id, name);
            handlers.onEvent({
              kind: "tool_call",
              tool: name,
              tool_call_id: id,
              summary: summarizeToolInput(name, block.input)
            });
          }
        }
      } else if (message.type === "user") {
        for (const block of content) {
          if (block.type !== "tool_result") continue;
          const id = String(block.tool_use_id ?? "");
          handlers.onEvent({
            kind: "tool_result",
            tool: tools.get(id),
            tool_call_id: id,
            text: clip(resultText(block.content), TEXT_LIMIT),
            is_error: block.is_error === true
          });
        }
      } else if (message.type === "result") result = message;
    });
    const code = await new Promise<number | string>((resolve) => {
      child.once("error", (error) =>
        resolve(
          (error as NodeJS.ErrnoException).code === "ENOENT"
            ? "Amp isn't installed or `amp` isn't on PATH."
            : error.message
        )
      );
      child.once("close", (exitCode, signal) =>
        resolve(exitCode ?? signal ?? 0)
      );
    });
    this.child = undefined;
    const tokens =
      totals.input_tokens +
      totals.output_tokens +
      totals.cache_read_input_tokens +
      totals.cache_creation_input_tokens;
    const usage = tokens
      ? {
          ...totals,
          ...(typeof result?.duration_ms === "number"
            ? { duration_ms: result.duration_ms }
            : {})
        }
      : undefined;
    const finalText =
      typeof result?.result === "string" && result.result
        ? result.result
        : lastMessage;
    if (this.interrupted)
      return { status: "interrupted", result: finalText, usage };
    if (typeof code === "string")
      return { status: "failed", result: "", error: code };
    const denied = Array.isArray(result?.permission_denials)
      ? (result.permission_denials as unknown[]).map(String)
      : [];
    if (result && result.is_error !== true && code === 0)
      return {
        status: "completed",
        result: finalText,
        ...(denied.length
          ? {
              error: clip(
                `Amp's permissions blocked: ${denied.join(", ")}`,
                2000
              )
            }
          : {}),
        ...(usage ? { usage } : {})
      };
    const reason =
      (typeof result?.error === "string" && result.error) ||
      (code === 1
        ? "Amp stopped because a tool needs approval. Allow it in Amp's permissions settings to use it from Orchestrat."
        : "") ||
      stderr.trim().split("\n").at(-1) ||
      `Amp exited (${code})`;
    return {
      status: "failed",
      result: finalText,
      error: clip(reason, 2000),
      ...(usage ? { usage } : {})
    };
  }

  interrupt() {
    if (!this.child || this.interrupted) return;
    this.interrupted = true;
    this.child.kill("SIGINT");
    const child = this.child;
    setTimeout(() => {
      if (child.exitCode === null) child.kill("SIGTERM");
    }, 5000).unref();
  }

  async close() {
    this.closed = true;
    this.interrupt();
  }
}

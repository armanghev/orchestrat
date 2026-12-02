import { randomUUID } from "node:crypto";
import type { ChildProcess, SpawnOptions } from "node:child_process";
import { spawn as nodeSpawn } from "node:child_process";
import { createInterface } from "node:readline";
import {
  clip,
  resultText,
  summarizeToolInput,
  TEXT_LIMIT,
  type AgentDriver,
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

export class ClaudeDriver implements AgentDriver {
  readonly harness = "claude-code" as const;
  private child?: ChildProcess;
  private sessionId?: string;
  private turn?: ActiveTurn;
  private readonly pending = new Map<string, (response: Message) => void>();
  private exitListeners: ((reason: string) => void)[] = [];
  private exited = false;
  private stderrTail = "";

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
    await this.control({ subtype: "initialize" });
  }

  runTurn(prompt: string, handlers: TurnHandlers): Promise<TurnOutcome> {
    if (this.exited)
      return Promise.resolve({
        status: "failed",
        result: "",
        error: "Claude Code isn't running."
      });
    if (this.turn) throw new Error("A turn is already running");
    return new Promise((resolve) => {
      this.turn = { handlers, resolve, interrupted: false, texts: [] };
      this.write({
        type: "user",
        message: { role: "user", content: prompt },
        parent_tool_use_id: null,
        session_id: this.sessionId ?? ""
      });
    });
  }

  interrupt() {
    if (!this.turn || this.turn.interrupted) return;
    this.turn.interrupted = true;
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
        resolve(response);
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

  private result(message: Message) {
    const turn = this.turn;
    if (!turn) return;
    this.turn = undefined;
    const usage = (message.usage as Message | undefined) ?? {};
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
        input_tokens: usage.input_tokens,
        output_tokens: usage.output_tokens,
        cache_read_input_tokens: usage.cache_read_input_tokens,
        cost_usd: message.total_cost_usd,
        duration_ms: message.duration_ms,
        num_turns: message.num_turns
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

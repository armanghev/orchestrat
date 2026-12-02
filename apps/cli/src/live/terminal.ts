import { createInterface, type Interface } from "node:readline";
import type { LiveEventInput } from "@orchestrat/protocol";
import type { ApprovalRequest, TurnOutcome } from "./driver.js";

export interface LiveTerminal {
  print(text: string): void;
  heading(title: string, body?: string): void;
  event(event: LiveEventInput): void;
  approval(request: ApprovalRequest): void;
  outcome(outcome: TurnOutcome): void;
  onLine(listener: (line: string) => void): void;
  onInterrupt(listener: () => void): void;
  onClose(listener: () => void): void;
  close(): void;
}

const ESC = String.fromCharCode(27);
type Style = (text: string) => string;
const styles = (color: boolean) => {
  const wrap =
    (open: number, close: number): Style =>
    (text) =>
      color ? `${ESC}[${open}m${text}${ESC}[${close}m` : text;
  return {
    dim: wrap(2, 22),
    bold: wrap(1, 22),
    red: wrap(31, 39),
    green: wrap(32, 39),
    yellow: wrap(33, 39),
    cyan: wrap(36, 39)
  };
};

const firstLine = (text: string, limit = 160) => {
  const line = text.split("\n").find((part) => part.trim()) ?? "";
  return line.length > limit ? `${line.slice(0, limit - 1)}…` : line;
};

/** Renders a live session as a simple chat in the terminal. */
export class ReadlineTerminal implements LiveTerminal {
  private readonly rl: Interface;
  private readonly style: ReturnType<typeof styles>;
  private interruptListener?: () => void;

  constructor(
    input: NodeJS.ReadableStream = process.stdin,
    private readonly output: NodeJS.WritableStream & {
      isTTY?: boolean;
    } = process.stdout
  ) {
    this.style = styles(Boolean(output.isTTY) && !process.env.NO_COLOR);
    this.rl = createInterface({
      input,
      output,
      terminal: Boolean(output.isTTY)
    });
    this.rl.setPrompt(this.style.bold("› "));
    this.rl.on("SIGINT", () => this.interruptListener?.());
    this.rl.prompt();
  }

  print(text: string) {
    this.write(text);
  }

  heading(title: string, body?: string) {
    this.write(this.style.cyan(`── ${title}`));
    if (body) this.write(body);
  }

  event(event: LiveEventInput) {
    const { dim, red, yellow } = this.style;
    switch (event.kind) {
      case "text":
        return this.write(event.text ?? "");
      case "thinking":
        return this.write(dim(`∴ ${firstLine(event.text ?? "", 120)}`));
      case "tool_call":
        return this.write(
          dim(`  ▸ ${event.tool ?? "tool"}  ${event.summary ?? ""}`)
        );
      case "tool_result":
        if (event.is_error)
          this.write(red(`    ✗ ${firstLine(event.text ?? "failed")}`));
        return;
      case "error":
        return this.write(red(event.text ?? "error"));
      case "status":
        return this.write(yellow(event.text ?? ""));
      default:
        return;
    }
  }

  approval(request: ApprovalRequest) {
    this.write(
      this.style.yellow(
        `? Allow ${request.tool}: ${request.summary}  [y/n]  (or answer in the dashboard)`
      )
    );
  }

  outcome(outcome: TurnOutcome) {
    const { dim, red, yellow } = this.style;
    const usage = outcome.usage ?? {};
    const cost =
      typeof usage.cost_usd === "number"
        ? ` · $${usage.cost_usd.toFixed(2)}`
        : "";
    if (outcome.status === "completed") this.write(dim(`── done${cost}`));
    else if (outcome.status === "interrupted")
      this.write(yellow(`── interrupted${cost}`));
    else
      this.write(red(`── failed${outcome.error ? `: ${outcome.error}` : ""}`));
  }

  onLine(listener: (line: string) => void) {
    this.rl.on("line", (line) => {
      listener(line);
      this.rl.prompt();
    });
  }

  onInterrupt(listener: () => void) {
    this.interruptListener = listener;
  }

  onClose(listener: () => void) {
    this.rl.on("close", listener);
  }

  close() {
    this.rl.close();
  }

  // Writes above the prompt without mangling what the user is typing.
  private write(text: string) {
    const tty = Boolean(this.output.isTTY);
    if (tty) this.output.write(`\r${ESC}[K`);
    this.output.write(`${text}\n`);
    if (tty) this.rl.prompt(true);
  }
}

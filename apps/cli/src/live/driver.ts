import type { LiveEventInput, LiveHarness } from "@orchestrat/protocol";

export type ApprovalRequest = {
  /** The harness's own id for this prompt. */
  requestId: string;
  tool: string;
  summary: string;
};
export type ApprovalDecision = { decision: "allow" | "deny"; note?: string };

export type TurnHandlers = {
  onEvent(event: LiveEventInput): void;
  onApproval(request: ApprovalRequest): Promise<ApprovalDecision>;
};

export type TurnOutcome = {
  status: "completed" | "failed" | "interrupted";
  result: string;
  error?: string;
  usage?: Record<string, unknown>;
};

/**
 * One long-lived agent process driven through its programmatic protocol.
 * Turns run one at a time; the runner serializes them.
 */
export interface AgentDriver {
  readonly harness: LiveHarness;
  start(): Promise<void>;
  /** The harness's own session/thread id, once known. */
  externalSessionId(): string | undefined;
  runTurn(prompt: string, handlers: TurnHandlers): Promise<TurnOutcome>;
  interrupt(): void;
  close(): Promise<void>;
  /** Fires once if the process ends on its own. */
  onExit(listener: (reason: string) => void): void;
}

export const TEXT_LIMIT = 8000;
export const SUMMARY_LIMIT = 500;

export function clip(value: string, limit: number) {
  return value.length <= limit ? value : `${value.slice(0, limit - 1)}…`;
}

const oneLine = (value: string) => value.replace(/\s+/g, " ").trim();

/** A one-line description of a tool call for the terminal and dashboard. */
export function summarizeToolInput(tool: string, input: unknown): string {
  if (!input || typeof input !== "object")
    return clip(oneLine(String(input ?? "")), SUMMARY_LIMIT);
  const value = input as Record<string, unknown>;
  const pick = (...keys: string[]) => {
    for (const key of keys)
      if (typeof value[key] === "string" && value[key])
        return value[key] as string;
    return undefined;
  };
  const text =
    pick("command", "cmd") ??
    pick("file_path", "path", "notebook_path") ??
    pick("pattern", "query", "url", "description", "prompt") ??
    JSON.stringify(value);
  return clip(oneLine(text), SUMMARY_LIMIT);
}

/** The text of a tool result, which may be a string or content blocks. */
export function resultText(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content))
    return content
      .map((part) =>
        part && typeof part === "object" && "text" in part
          ? String((part as { text: unknown }).text)
          : ""
      )
      .filter(Boolean)
      .join("\n");
  if (content === undefined || content === null) return "";
  return JSON.stringify(content);
}

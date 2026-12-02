import type {
  LiveCapabilities,
  LiveEventInput,
  LiveHarness,
  LiveTurnOptions,
  LiveUsageSnapshot
} from "@orchestrat/protocol";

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
  /**
   * Runs one turn. Options the person picked in the dashboard (model,
   * effort, speed, attachments) apply to this turn and the ones after it.
   */
  runTurn(
    prompt: string,
    handlers: TurnHandlers,
    options?: LiveTurnOptions | null
  ): Promise<TurnOutcome>;
  /** The models, efforts, speeds and commands the agent offers right now. */
  capabilities(): Promise<DriverCapabilities>;
  /** The latest limits and context use the agent reported, if any. */
  usage(): DriverUsage | undefined;
  interrupt(): void;
  close(): Promise<void>;
  /** Fires once if the process ends on its own. */
  onExit(listener: (reason: string) => void): void;
}

/** A usage snapshot; the server stamps when it arrived. */
export type DriverUsage = Omit<LiveUsageSnapshot, "updated_at">;

/** Capabilities minus the file list, which the runner adds. */
export type DriverCapabilities = Omit<LiveCapabilities, "files">;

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

/** "xhigh" → "Extra high", "low" → "Low". */
export function effortLabel(effort: string) {
  if (effort === "xhigh") return "Extra high";
  return effort.charAt(0).toUpperCase() + effort.slice(1);
}

/**
 * Writes attachments into the prompt the way Claude Code reads typed input:
 * the first command or skill becomes a leading /command, files become
 * @path mentions and subagents @agent-name mentions.
 */
export function promptWithMentions(
  prompt: string,
  attachments: LiveTurnOptions["attachments"]
) {
  if (!attachments?.length) return prompt;
  const commands = attachments.filter(
    (item) => item.type === "command" || item.type === "skill"
  );
  const mentions = attachments
    .filter((item) => item.type === "file" || item.type === "agent")
    .map((item) =>
      item.type === "agent"
        ? `@agent-${item.name}`
        : `@${/\s/.test(item.name) ? `"${item.name}"` : item.name}`
    );
  const lead = commands[0] ? `/${commands[0].name}` : "";
  const extra = commands
    .slice(1)
    .map((item) => `Also use /${item.name}.`)
    .join(" ");
  return [lead, [prompt, mentions.join(" "), extra].filter(Boolean).join(" ")]
    .filter(Boolean)
    .join(" ")
    .trim();
}

/** "five_hour" → "5-hour limit", a window in minutes → its name. */
export function limitLabel(id: string, minutes?: number | null) {
  const known: Record<string, string> = {
    five_hour: "5-hour limit",
    seven_day: "Weekly limit",
    seven_day_opus: "Weekly Opus limit",
    seven_day_sonnet: "Weekly Sonnet limit",
    overage: "Extra usage"
  };
  if (known[id]) return known[id];
  if (minutes) {
    if (minutes % 10080 === 0)
      return minutes === 10080
        ? "Weekly limit"
        : `${minutes / 10080}-week limit`;
    if (minutes % 1440 === 0) return `${minutes / 1440}-day limit`;
    if (minutes % 60 === 0) return `${minutes / 60}-hour limit`;
    return `${minutes}-minute limit`;
  }
  const words = id.replace(/[_-]+/g, " ").trim();
  return words ? words.charAt(0).toUpperCase() + words.slice(1) : "Limit";
}

/** A Unix time in seconds (or milliseconds) as an ISO date. */
export function unixDate(value: unknown) {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0)
    return null;
  return new Date(value < 1e12 ? value * 1000 : value).toISOString();
}

/** Clamps a percentage to 0..100, or null. */
export function percent(value: unknown) {
  if (typeof value !== "number" || !Number.isFinite(value)) return null;
  return Math.min(100, Math.max(0, Math.round(value * 10) / 10));
}

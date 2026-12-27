import type {
  LiveSession,
  LiveTurn,
  LiveTurnStatus
} from "@orchestrat/protocol";

const HARNESS_LABELS: Record<LiveSession["harness"], string> = {
  "claude-code": "Claude Code",
  codex: "Codex",
  gemini: "Gemini CLI",
  cursor: "Cursor",
  copilot: "Copilot CLI",
  opencode: "OpenCode",
  qwen: "Qwen Code",
  goose: "Goose",
  kimi: "Kimi CLI",
  amp: "Amp",
  acp: "ACP agent"
};

export const harnessLabel = (harness: LiveSession["harness"]) =>
  HARNESS_LABELS[harness] ?? harness;

export const modeLabel = (mode: LiveSession["mode"]) =>
  mode === "tui"
    ? "Native terminal"
    : mode === "watch"
      ? "Desktop app"
      : "Orchestrat chat";

/** What follows "Claude Code in repo" for sessions Orchestrat doesn't draw. */
export const modeSuffix = (mode: LiveSession["mode"]) =>
  mode === "tui"
    ? " · its own terminal"
    : mode === "watch"
      ? " · desktop app"
      : "";

type BadgeVariant =
  "success" | "info" | "warning" | "secondary" | "destructive";

export function sessionStatus(session: LiveSession): {
  label: string;
  variant: BadgeVariant;
} {
  switch (session.status) {
    case "running":
      return { label: "Working", variant: "info" };
    case "idle":
      return { label: "Ready", variant: "success" };
    case "offline":
      return { label: "Offline", variant: "warning" };
    default:
      return { label: "Ended", variant: "secondary" };
  }
}

export function turnStatus(status: LiveTurnStatus): {
  label: string;
  variant: BadgeVariant;
} {
  switch (status) {
    case "queued":
      return { label: "Queued", variant: "secondary" };
    case "running":
      return { label: "Working", variant: "info" };
    case "completed":
      return { label: "Done", variant: "success" };
    case "interrupted":
      return { label: "Interrupted", variant: "warning" };
    case "cancelled":
      return { label: "Cancelled", variant: "secondary" };
    default:
      return { label: "Failed", variant: "destructive" };
  }
}

export function turnOrigin(
  turn: LiveTurn,
  agentName: (id: string) => string | undefined,
  mode?: LiveSession["mode"]
) {
  if (turn.origin.type === "local")
    return mode === "watch" ? "Typed in the app" : "Typed in the terminal";
  if (turn.origin.type === "human") return "Sent from the dashboard";
  const name = turn.origin.agent_id
    ? agentName(turn.origin.agent_id)
    : undefined;
  return `Sent by ${name ?? "another agent"}`;
}

/** "Haiku · effort low · /review · src/app.ts" for a turn's own settings. */
export function turnSettings(turn: LiveTurn, session: LiveSession) {
  const options = turn.options;
  if (!options) return undefined;
  const label = (
    choices: { id: string; label: string }[] | undefined,
    id: string
  ) => choices?.find((choice) => choice.id === id)?.label ?? id;
  const capabilities = session.capabilities;
  const parts = [
    options.model ? label(capabilities?.models, options.model) : undefined,
    options.effort
      ? `effort ${label(capabilities?.efforts, options.effort).toLowerCase()}`
      : undefined,
    options.speed ? label(capabilities?.speeds, options.speed) : undefined,
    ...(options.attachments ?? []).map((item) =>
      item.type === "file"
        ? item.name
        : item.type === "agent"
          ? `@${item.name}`
          : `/${item.name}`
    )
  ].filter(Boolean);
  return parts.length ? parts.join(" · ") : undefined;
}

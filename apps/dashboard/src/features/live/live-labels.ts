import type {
  LiveSession,
  LiveTurn,
  LiveTurnStatus
} from "@orchestrat/protocol";

export const harnessLabel = (harness: LiveSession["harness"]) =>
  harness === "claude-code" ? "Claude Code" : "Codex";

export const modeLabel = (mode: LiveSession["mode"]) =>
  mode === "tui" ? "Native terminal" : "Orchestrat chat";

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
  agentName: (id: string) => string | undefined
) {
  if (turn.origin.type === "local") return "Typed in the terminal";
  if (turn.origin.type === "human") return "Sent from the dashboard";
  const name = turn.origin.agent_id
    ? agentName(turn.origin.agent_id)
    : undefined;
  return `Sent by ${name ?? "another agent"}`;
}

export function turnCost(turn: LiveTurn) {
  const cost = turn.usage?.cost_usd;
  return typeof cost === "number" ? `$${cost.toFixed(2)}` : undefined;
}

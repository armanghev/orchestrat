import type { AgentApiClient } from "@orchestrat/sdk";
import { AgentApiError } from "@orchestrat/sdk";
import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import type { AttentionToolHost } from "./attention-tools.js";

export type LiveToolHost = {
  server: McpServer;
  call: AttentionToolHost["call"];
  client(): Partial<Pick<AgentApiClient, "live">>;
  /** The live session this agent itself runs in, when started through a wrapper. */
  liveSessionId?: string;
};

const live = (host: LiveToolHost) => {
  const api = host.client().live;
  if (!api)
    throw new AgentApiError(
      501,
      "NOT_IMPLEMENTED",
      "This Orchestrat client doesn't support live sessions."
    );
  return api;
};

// Agent-to-agent turns. A live session is a coding agent someone started with
// `orchestrat claude` or `orchestrat codex`; these tools let one agent ask
// another to do a turn of work and read the reply.
export function registerLiveTools(host: LiveToolHost) {
  host.server.registerTool(
    "list_live_sessions",
    {
      description:
        "List running live sessions in this project: coding agents started with `orchestrat claude` or `orchestrat codex` that can take turns. Shows each session's agent, harness, status (idle, running, offline), queued turns and whether it accepts turns from agents.",
      inputSchema: {}
    },
    async () =>
      host.call(async () => ({
        ...(await live(host).list()),
        ...(host.liveSessionId
          ? { your_live_session_id: host.liveSessionId }
          : {})
      }))
  );
  host.server.registerTool(
    "start_turn",
    {
      description:
        "Ask another live session (another Claude Code or Codex agent) to do a turn of work: your prompt becomes its next user message, labelled as coming from you. The session must accept agent turns. With wait:true this waits up to wait_seconds for the reply; otherwise check it later with get_turn. Write a self-contained prompt: the other agent can't see your conversation. Chains of agent-started turns are limited in depth and can't loop back to a session already in the chain.",
      inputSchema: {
        live_session_id: z.string().uuid(),
        prompt: z.string().trim().min(1).max(32_000),
        wait: z.boolean().optional(),
        wait_seconds: z.number().int().min(1).max(600).optional()
      }
    },
    async ({ live_session_id, prompt, wait, wait_seconds }) =>
      host.call(async () => {
        const api = live(host);
        const { turn } = await api.startTurn(
          live_session_id,
          prompt,
          host.liveSessionId
        );
        if (!wait) return { turn };
        return { turn: await waitForTurn(api, turn.id, wait_seconds ?? 300) };
      })
  );
  host.server.registerTool(
    "get_turn",
    {
      description:
        "Read a turn you started with start_turn: its status (queued, running, completed, failed, interrupted, cancelled) and, once it ends, the other agent's final reply in result. Pass wait_seconds to wait for it to end.",
      inputSchema: {
        turn_id: z.string().uuid(),
        wait_seconds: z.number().int().min(0).max(600).optional()
      }
    },
    async ({ turn_id, wait_seconds }) =>
      host.call(async () => ({
        turn: await waitForTurn(live(host), turn_id, wait_seconds ?? 0)
      }))
  );
}

const terminal = new Set(["completed", "failed", "interrupted", "cancelled"]);

/** The server holds each wait for at most a minute; loop until the budget. */
async function waitForTurn(
  api: NonNullable<ReturnType<LiveToolHost["client"]>["live"]>,
  turnId: string,
  seconds: number
) {
  const deadline = Date.now() + seconds * 1000;
  for (;;) {
    const remaining = deadline - Date.now();
    const { turn } = await api.getTurn(
      turnId,
      Math.max(0, Math.min(55_000, remaining))
    );
    if (terminal.has(turn.status) || deadline - Date.now() <= 0) return turn;
  }
}

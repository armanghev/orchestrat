import {
  appendLiveEventsRequestSchema,
  createLiveApprovalRequestSchema,
  finishLiveTurnRequestSchema,
  idParamsSchema,
  liveApprovalResponseSchema,
  liveCommandsResponseSchema,
  liveSessionResponseSchema,
  liveSessionsResponseSchema,
  liveTurnResponseSchema,
  openLiveSessionRequestSchema,
  resolveLiveApprovalRequestSchema,
  startLiveTurnRequestSchema,
  updateLiveSessionAgentRequestSchema
} from "@orchestrat/protocol";
import type {
  AppendLiveEventsRequest,
  CreateLiveApprovalRequest,
  FinishLiveTurnRequest,
  OpenLiveSessionRequest,
  ResolveLiveApprovalRequest,
  UpdateLiveSessionAgentRequest
} from "@orchestrat/protocol";
import type { RequestFn } from "./attention.js";

const id = (value: string) =>
  encodeURIComponent(idParamsSchema.parse({ id: value }).id);
const appendResponseSchema = {
  parse: (value: unknown) => value as { accepted: number; dropped: number }
};

/** Live sessions: the wrapper side and agent-to-agent turns. */
export class LiveApi {
  constructor(private readonly request: RequestFn) {}

  list() {
    return this.request(
      "GET",
      "/live-sessions",
      liveSessionsResponseSchema,
      undefined,
      true
    );
  }

  open(input: OpenLiveSessionRequest) {
    return this.request(
      "POST",
      "/live-sessions",
      liveSessionResponseSchema,
      openLiveSessionRequestSchema.parse(input)
    );
  }

  update(liveSessionId: string, input: UpdateLiveSessionAgentRequest) {
    return this.request(
      "PATCH",
      `/live-sessions/${id(liveSessionId)}`,
      liveSessionResponseSchema,
      updateLiveSessionAgentRequestSchema.parse(input)
    );
  }

  close(liveSessionId: string) {
    return this.request(
      "POST",
      `/live-sessions/${id(liveSessionId)}/close`,
      liveSessionResponseSchema,
      undefined,
      true
    );
  }

  commands(liveSessionId: string, timeoutMs: number, signal?: AbortSignal) {
    return this.request(
      "GET",
      `/live-sessions/${id(liveSessionId)}/commands?timeout_ms=${Math.max(0, Math.min(30_000, Math.floor(timeoutMs)))}`,
      liveCommandsResponseSchema,
      undefined,
      true,
      {},
      signal
    );
  }

  startLocalTurn(liveSessionId: string, prompt: string) {
    return this.request(
      "POST",
      `/live-sessions/${id(liveSessionId)}/local-turns`,
      liveTurnResponseSchema,
      startLiveTurnRequestSchema.parse({ prompt })
    );
  }

  /**
   * Asks another live session to take a turn. `fromLiveSessionId` is the
   * caller's own live session, when it runs inside one.
   */
  startTurn(liveSessionId: string, prompt: string, fromLiveSessionId?: string) {
    return this.request(
      "POST",
      `/live-sessions/${id(liveSessionId)}/turns`,
      liveTurnResponseSchema,
      startLiveTurnRequestSchema.parse({ prompt }),
      false,
      fromLiveSessionId
        ? {
            "x-orchestrat-live-session": idParamsSchema.parse({
              id: fromLiveSessionId
            }).id
          }
        : {}
    );
  }

  getTurn(turnId: string, waitMs = 0, signal?: AbortSignal) {
    return this.request(
      "GET",
      `/turns/${id(turnId)}?wait_ms=${Math.max(0, Math.min(60_000, Math.floor(waitMs)))}`,
      liveTurnResponseSchema,
      undefined,
      true,
      {},
      signal
    );
  }

  beginTurn(turnId: string) {
    return this.request(
      "POST",
      `/turns/${id(turnId)}/start`,
      liveTurnResponseSchema
    );
  }

  appendEvents(turnId: string, input: AppendLiveEventsRequest) {
    return this.request(
      "POST",
      `/turns/${id(turnId)}/events`,
      appendResponseSchema,
      appendLiveEventsRequestSchema.parse(input)
    );
  }

  finishTurn(turnId: string, input: FinishLiveTurnRequest) {
    return this.request(
      "POST",
      `/turns/${id(turnId)}/finish`,
      liveTurnResponseSchema,
      finishLiveTurnRequestSchema.parse(input)
    );
  }

  createApproval(turnId: string, input: CreateLiveApprovalRequest) {
    return this.request(
      "POST",
      `/turns/${id(turnId)}/approvals`,
      liveApprovalResponseSchema,
      createLiveApprovalRequestSchema.parse(input),
      true
    );
  }

  resolveApproval(approvalId: string, input: ResolveLiveApprovalRequest) {
    return this.request(
      "POST",
      `/approvals/${id(approvalId)}/resolve`,
      liveApprovalResponseSchema,
      resolveLiveApprovalRequestSchema.parse(input)
    );
  }
}

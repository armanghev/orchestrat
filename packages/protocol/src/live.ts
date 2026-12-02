import { z } from "zod";

// Live sessions: a coding agent started through `orchestrat claude` or
// `orchestrat codex` that people (dashboard) and other agents can send turns
// to. Like attention.ts, this module imports only zod and mirrors the few
// primitives it needs from index.ts.
const idSchema = z.string().uuid();
const dateSchema = z.string().datetime();

export const liveErrorCodeSchema = z.enum([
  "LIVE_SESSION_NOT_FOUND",
  "LIVE_SESSION_OFFLINE",
  "LIVE_SESSION_CLOSED",
  "LIVE_TURNS_DISABLED",
  "LIVE_TURN_NOT_FOUND",
  "LIVE_TURN_STATE",
  "LIVE_TURN_CHAIN_LIMIT",
  "LIVE_TURN_RATE_LIMITED",
  "LIVE_TURN_QUEUE_FULL",
  "LIVE_APPROVAL_NOT_FOUND",
  "LIVE_APPROVAL_RESOLVED"
]);
export type LiveErrorCode = z.infer<typeof liveErrorCodeSchema>;

/** Harnesses that can run as a live session. */
export const liveHarnessSchema = z.enum(["claude-code", "codex"]);
export type LiveHarness = z.infer<typeof liveHarnessSchema>;

/**
 * headless: Orchestrat drives the agent's programmatic mode and draws its own
 * terminal chat; turns, activity and approvals are fully remote-controllable.
 * tui: the agent's own interface; Orchestrat watches through hooks and
 * delivers queued turns when the agent's current turn ends.
 */
export const liveModeSchema = z.enum(["headless", "tui"]);
export type LiveMode = z.infer<typeof liveModeSchema>;

export const liveSessionStatusSchema = z.enum([
  "idle",
  "running",
  "offline",
  "closed"
]);
export type LiveSessionStatus = z.infer<typeof liveSessionStatusSchema>;

export const liveTurnStatusSchema = z.enum([
  "queued",
  "running",
  "completed",
  "failed",
  "interrupted",
  "cancelled"
]);
export type LiveTurnStatus = z.infer<typeof liveTurnStatusSchema>;
export const terminalLiveTurnStatuses: readonly LiveTurnStatus[] = [
  "completed",
  "failed",
  "interrupted",
  "cancelled"
];

export const liveTurnOriginSchema = z.object({
  /** human: the dashboard; agent: another agent; local: typed in the terminal. */
  type: z.enum(["human", "agent", "local"]),
  user_id: idSchema.nullable(),
  agent_id: idSchema.nullable(),
  live_session_id: idSchema.nullable()
});
export type LiveTurnOrigin = z.infer<typeof liveTurnOriginSchema>;

export const liveSessionSchema = z.object({
  id: idSchema,
  project_id: idSchema,
  agent_id: idSchema,
  agent_name: z.string(),
  agent_session_id: idSchema,
  branch_id: idSchema,
  harness: liveHarnessSchema,
  mode: liveModeSchema,
  label: z.string(),
  status: liveSessionStatusSchema,
  accepts_agent_turns: z.boolean(),
  external_session_id: z.string().nullable(),
  current_turn_id: idSchema.nullable(),
  queued_turns: z.number().int().nonnegative(),
  last_seen_at: dateSchema,
  created_at: dateSchema,
  closed_at: dateSchema.nullable()
});
export type LiveSession = z.infer<typeof liveSessionSchema>;

export const liveTurnSchema = z.object({
  id: idSchema,
  project_id: idSchema,
  live_session_id: idSchema,
  prompt: z.string(),
  origin: liveTurnOriginSchema,
  parent_turn_id: idSchema.nullable(),
  depth: z.number().int().nonnegative(),
  status: liveTurnStatusSchema,
  result: z.string().nullable(),
  error: z.string().nullable(),
  usage: z.record(z.string(), z.unknown()).nullable(),
  interrupt_requested: z.boolean(),
  created_at: dateSchema,
  started_at: dateSchema.nullable(),
  completed_at: dateSchema.nullable()
});
export type LiveTurn = z.infer<typeof liveTurnSchema>;

export const liveEventKindSchema = z.enum([
  "text",
  "thinking",
  "tool_call",
  "tool_result",
  "approval_request",
  "approval_resolved",
  "status",
  "error"
]);
export type LiveEventKind = z.infer<typeof liveEventKindSchema>;

/** A normalized activity event. Vendor stream formats never reach the server. */
export const liveEventInputSchema = z.object({
  kind: liveEventKindSchema,
  text: z.string().max(8000).optional(),
  tool: z.string().max(200).optional(),
  tool_call_id: z.string().max(200).optional(),
  summary: z.string().max(500).optional(),
  is_error: z.boolean().optional()
});
export type LiveEventInput = z.infer<typeof liveEventInputSchema>;

export const liveEventSchema = liveEventInputSchema.extend({
  turn_id: idSchema,
  seq: z.number().int().positive(),
  created_at: dateSchema
});
export type LiveEvent = z.infer<typeof liveEventSchema>;

export const liveApprovalStatusSchema = z.enum([
  "pending",
  "allowed",
  "denied",
  "expired"
]);
export const liveApprovalSchema = z.object({
  id: idSchema,
  live_session_id: idSchema,
  turn_id: idSchema,
  tool: z.string(),
  summary: z.string(),
  status: liveApprovalStatusSchema,
  /** Who answered: the dashboard (a person) or the terminal. */
  decided_by: z.enum(["human", "local"]).nullable(),
  decided_by_user_id: idSchema.nullable(),
  note: z.string().nullable(),
  request_id: z.string(),
  created_at: dateSchema,
  decided_at: dateSchema.nullable()
});
export type LiveApproval = z.infer<typeof liveApprovalSchema>;

const promptSchema = z.string().trim().min(1).max(32_000);
const labelSchema = z.string().trim().min(1).max(120);

export const openLiveSessionRequestSchema = z.object({
  agent_session_id: idSchema,
  harness: liveHarnessSchema,
  mode: liveModeSchema,
  label: labelSchema,
  accepts_agent_turns: z.boolean().default(false),
  external_session_id: z.string().trim().min(1).max(256).optional()
});
export type OpenLiveSessionRequest = z.input<
  typeof openLiveSessionRequestSchema
>;

export const updateLiveSessionAgentRequestSchema = z.object({
  external_session_id: z.string().trim().min(1).max(256).optional(),
  accepts_agent_turns: z.boolean().optional()
});
export type UpdateLiveSessionAgentRequest = z.infer<
  typeof updateLiveSessionAgentRequestSchema
>;

export const updateLiveSessionHumanRequestSchema = z.object({
  accepts_agent_turns: z.boolean()
});
export type UpdateLiveSessionHumanRequest = z.infer<
  typeof updateLiveSessionHumanRequestSchema
>;

export const startLiveTurnRequestSchema = z.object({ prompt: promptSchema });
export type StartLiveTurnRequest = z.infer<typeof startLiveTurnRequestSchema>;

export const liveCommandsQuerySchema = z.object({
  timeout_ms: z.coerce.number().int().min(0).max(30_000).default(25_000)
});
export type LiveCommandsQuery = z.input<typeof liveCommandsQuerySchema>;

export const appendLiveEventsRequestSchema = z.object({
  events: z.array(liveEventInputSchema).min(1).max(100)
});
export type AppendLiveEventsRequest = z.infer<
  typeof appendLiveEventsRequestSchema
>;

export const finishLiveTurnRequestSchema = z.object({
  status: z.enum(["completed", "failed", "interrupted"]),
  result: z.string().max(64_000).optional(),
  error: z.string().max(2000).optional(),
  usage: z.record(z.string(), z.unknown()).optional()
});
export type FinishLiveTurnRequest = z.infer<typeof finishLiveTurnRequestSchema>;

export const createLiveApprovalRequestSchema = z.object({
  request_id: z.string().trim().min(1).max(200),
  tool: z.string().trim().min(1).max(200),
  summary: z.string().max(2000)
});
export type CreateLiveApprovalRequest = z.infer<
  typeof createLiveApprovalRequestSchema
>;

export const resolveLiveApprovalRequestSchema = z.object({
  decision: z.enum(["allow", "deny"]),
  note: z.string().trim().max(1000).optional()
});
export type ResolveLiveApprovalRequest = z.infer<
  typeof resolveLiveApprovalRequestSchema
>;

export const liveTurnEventsQuerySchema = z.object({
  after: z.coerce.number().int().min(0).default(0),
  limit: z.coerce.number().int().min(1).max(500).default(200)
});
export type LiveTurnEventsQuery = z.input<typeof liveTurnEventsQuerySchema>;

export const liveTurnWaitQuerySchema = z.object({
  wait_ms: z.coerce.number().int().min(0).max(60_000).default(0)
});
export type LiveTurnWaitQuery = z.input<typeof liveTurnWaitQuerySchema>;

export const liveSessionParamsSchema = z.object({
  projectId: idSchema.optional(),
  liveSessionId: idSchema
});
export const liveTurnParamsSchema = z.object({
  projectId: idSchema.optional(),
  liveSessionId: idSchema.optional(),
  turnId: idSchema
});
export const liveApprovalParamsSchema = z.object({
  projectId: idSchema.optional(),
  liveSessionId: idSchema.optional(),
  approvalId: idSchema
});

export const liveSessionResponseSchema = z.object({
  live_session: liveSessionSchema
});
export type LiveSessionResponse = z.infer<typeof liveSessionResponseSchema>;
export const liveSessionsResponseSchema = z.object({
  live_sessions: z.array(liveSessionSchema)
});
export type LiveSessionsResponse = z.infer<typeof liveSessionsResponseSchema>;
export const liveSessionDetailResponseSchema = z.object({
  live_session: liveSessionSchema,
  turns: z.array(liveTurnSchema),
  approvals: z.array(liveApprovalSchema)
});
export type LiveSessionDetailResponse = z.infer<
  typeof liveSessionDetailResponseSchema
>;
export const liveTurnResponseSchema = z.object({ turn: liveTurnSchema });
export type LiveTurnResponse = z.infer<typeof liveTurnResponseSchema>;
export const liveTurnEventsResponseSchema = z.object({
  events: z.array(liveEventSchema),
  next_after: z.number().int().nonnegative()
});
export type LiveTurnEventsResponse = z.infer<
  typeof liveTurnEventsResponseSchema
>;
export const liveApprovalResponseSchema = z.object({
  approval: liveApprovalSchema
});
export type LiveApprovalResponse = z.infer<typeof liveApprovalResponseSchema>;

/** What a running wrapper should do next. */
export const liveCommandsResponseSchema = z.object({
  live_session: liveSessionSchema,
  /** Queued turns, oldest first. */
  turns: z.array(liveTurnSchema),
  /** Approvals answered in the dashboard that the wrapper hasn't applied. */
  approvals: z.array(liveApprovalSchema),
  /** Running turns someone asked to interrupt. */
  interrupts: z.array(idSchema)
});
export type LiveCommandsResponse = z.infer<typeof liveCommandsResponseSchema>;

/** Limits on agent-started turns. Server constants. */
export const liveTurnLimits = {
  maxDepth: 3,
  perAgentPerHour: 30,
  maxQueued: 20,
  maxEventsPerTurn: 2000
} as const;

import {
  agentSessions,
  agentTurnEvents,
  agentTurns,
  agents,
  liveApprovals,
  liveSessions,
  projects,
  type Database
} from "@orchestrat/db";
import {
  liveTurnLimits,
  terminalLiveTurnStatuses,
  type AppendLiveEventsRequest,
  type CreateLiveApprovalRequest,
  type FinishLiveTurnRequest,
  type LiveApproval,
  type LiveCapabilities,
  type LiveCommandsResponse,
  type LiveEvent,
  type LiveSession,
  type LiveTurn,
  type LiveTurnOptions,
  type LiveTurnStatus,
  type LiveTurnUsage,
  type LiveUsageResponse,
  type LiveUsageSnapshot,
  type LiveUsageTotals,
  type OpenLiveSessionRequest,
  type ResolveLiveApprovalRequest,
  type UpdateLiveSessionAgentRequest
} from "@orchestrat/protocol";
import {
  and,
  asc,
  desc,
  eq,
  gt,
  inArray,
  isNotNull,
  isNull,
  ne,
  sql
} from "drizzle-orm";
import {
  insertProjectEvent,
  type AgentPrincipal,
  type Transaction
} from "./agent-service.js";
import { ApiError } from "./api-error.js";
import { PermissionService } from "./permission-service.js";

type SessionRow = typeof liveSessions.$inferSelect;
type TurnRow = typeof agentTurns.$inferSelect;
type ApprovalRow = typeof liveApprovals.$inferSelect;
type EventRow = typeof agentTurnEvents.$inferSelect;
type Clock = () => number;

/** A wrapper that hasn't polled for this long is shown offline. */
export const liveSessionOfflineMs = 45_000;
const recheckMs = 5_000;
const turnPollMs = 1_000;
const activeTurnStatuses: LiveTurnStatus[] = ["queued", "running"];

const iso = (value: Date | null) => value?.toISOString() ?? null;

export const turnJson = (row: TurnRow): LiveTurn => ({
  id: row.id,
  project_id: row.projectId,
  live_session_id: row.liveSessionId,
  prompt: row.prompt,
  options: (row.options as LiveTurn["options"]) ?? null,
  origin: {
    type: row.originType as LiveTurn["origin"]["type"],
    user_id: row.originUserId,
    agent_id: row.originAgentId,
    live_session_id: row.originLiveSessionId
  },
  parent_turn_id: row.parentTurnId,
  depth: row.depth,
  status: row.status as LiveTurnStatus,
  result: row.result,
  error: row.error,
  usage: row.usage ?? null,
  interrupt_requested: row.interruptRequestedAt !== null,
  created_at: row.createdAt.toISOString(),
  started_at: iso(row.startedAt),
  completed_at: iso(row.completedAt)
});

const approvalJson = (row: ApprovalRow): LiveApproval => ({
  id: row.id,
  live_session_id: row.liveSessionId,
  turn_id: row.turnId,
  tool: row.tool,
  summary: row.summary,
  status: row.status as LiveApproval["status"],
  decided_by: (row.decidedBy as LiveApproval["decided_by"]) ?? null,
  decided_by_user_id: row.decidedByUserId,
  note: row.note,
  request_id: row.requestId,
  created_at: row.createdAt.toISOString(),
  decided_at: iso(row.decidedAt)
});

const eventJson = (row: EventRow): LiveEvent => ({
  ...(row.payload as Omit<LiveEvent, "turn_id" | "seq" | "created_at">),
  turn_id: row.turnId,
  seq: row.seq,
  created_at: row.createdAt.toISOString()
});

/**
 * In-memory wakeups for wrappers long-polling their commands. The server is a
 * single instance (see README), like the attention wait hub. A wrapper also
 * re-checks every few seconds, so a missed wake only delays a command.
 */
export class LiveCommandHub {
  private readonly waiters = new Map<string, Set<() => void>>();
  private closing = false;

  notify(liveSessionId: string) {
    for (const wake of this.waiters.get(liveSessionId) ?? []) wake();
  }

  close() {
    this.closing = true;
    for (const waiters of this.waiters.values())
      for (const wake of waiters) wake();
  }

  get isClosing() {
    return this.closing;
  }

  sleep(liveSessionId: string, ms: number, signal: AbortSignal) {
    return new Promise<void>((resolve) => {
      const waiters = this.waiters.get(liveSessionId) ?? new Set();
      const done = () => {
        clearTimeout(timer);
        signal.removeEventListener("abort", done);
        waiters.delete(done);
        if (waiters.size === 0) this.waiters.delete(liveSessionId);
        resolve();
      };
      const timer = setTimeout(done, ms);
      signal.addEventListener("abort", done, { once: true });
      waiters.add(done);
      this.waiters.set(liveSessionId, waiters);
      if (signal.aborted || this.closing) done();
    });
  }
}

export class LiveSessionService {
  private readonly permissions: PermissionService;
  // Agent-started turns per origin agent in the current hour window.
  private readonly agentTurnWindows = new Map<
    string,
    { start: number; count: number }
  >();

  constructor(
    private readonly db: Database,
    readonly hub: LiveCommandHub = new LiveCommandHub(),
    private readonly clock: Clock = Date.now
  ) {
    this.permissions = new PermissionService(db);
  }

  // ---------------------------------------------------------------- wrapper

  async open(principal: AgentPrincipal, input: OpenLiveSessionRequest) {
    return this.db.transaction(async (tx) => {
      await this.activeProject(tx, principal.projectId);
      const [agentSession] = await tx
        .select()
        .from(agentSessions)
        .where(
          and(
            eq(agentSessions.id, input.agent_session_id),
            eq(agentSessions.projectId, principal.projectId),
            eq(agentSessions.agentId, principal.agentId)
          )
        )
        .limit(1);
      if (!agentSession || agentSession.status === "closed")
        throw new ApiError(
          404,
          "AGENT_SESSION_NOT_FOUND",
          "Agent session not found."
        );
      const now = new Date(this.clock());
      const [row] = await tx
        .insert(liveSessions)
        .values({
          projectId: principal.projectId,
          agentId: principal.agentId,
          agentSessionId: agentSession.id,
          branchId: agentSession.branchId,
          harness: input.harness,
          mode: input.mode,
          label: input.label,
          acceptsAgentTurns:
            input.mode === "watch"
              ? false
              : (input.accepts_agent_turns ?? false),
          externalSessionId: input.external_session_id ?? null,
          lastSeenAt: now,
          createdAt: now,
          updatedAt: now
        })
        .returning();
      await insertProjectEvent(tx, {
        projectId: row.projectId,
        actorAgentId: principal.agentId,
        entityId: row.id,
        type: "live.opened",
        payload: { harness: row.harness, mode: row.mode, label: row.label }
      });
      return { live_session: await this.sessionJson(tx, row) };
    });
  }

  async updateAgent(
    principal: AgentPrincipal,
    liveSessionId: string,
    input: UpdateLiveSessionAgentRequest
  ) {
    return this.db.transaction(async (tx) => {
      const row = await this.ownedSession(tx, principal, liveSessionId);
      const [updated] = await tx
        .update(liveSessions)
        .set({
          ...(input.external_session_id === undefined
            ? {}
            : { externalSessionId: input.external_session_id }),
          ...(input.accepts_agent_turns === undefined
            ? {}
            : { acceptsAgentTurns: input.accepts_agent_turns }),
          ...(input.capabilities === undefined
            ? {}
            : { capabilities: input.capabilities }),
          ...(input.usage === undefined
            ? {}
            : {
                usage: {
                  ...input.usage,
                  updated_at: new Date(this.clock()).toISOString()
                }
              }),
          lastSeenAt: new Date(this.clock()),
          updatedAt: new Date(this.clock())
        })
        .where(eq(liveSessions.id, row.id))
        .returning();
      // Capabilities alone aren't activity anyone needs to see.
      if (
        input.external_session_id !== undefined ||
        input.accepts_agent_turns !== undefined
      )
        await insertProjectEvent(tx, {
          projectId: row.projectId,
          actorAgentId: principal.agentId,
          entityId: row.id,
          type: "live.updated"
        });
      return { live_session: await this.sessionJson(tx, updated) };
    });
  }

  async close(principal: AgentPrincipal, liveSessionId: string) {
    const result = await this.db.transaction(async (tx) => {
      const row = await this.ownedSession(tx, principal, liveSessionId, true);
      if (row.status === "closed")
        return { live_session: await this.sessionJson(tx, row) };
      const now = new Date(this.clock());
      await tx
        .update(agentTurns)
        .set({ status: "cancelled", completedAt: now })
        .where(
          and(
            eq(agentTurns.liveSessionId, row.id),
            eq(agentTurns.status, "queued")
          )
        );
      await tx
        .update(agentTurns)
        .set({
          status: "interrupted",
          error: "The live session ended.",
          completedAt: now
        })
        .where(
          and(
            eq(agentTurns.liveSessionId, row.id),
            eq(agentTurns.status, "running")
          )
        );
      await tx
        .update(liveApprovals)
        .set({ status: "expired", decidedAt: now })
        .where(
          and(
            eq(liveApprovals.liveSessionId, row.id),
            eq(liveApprovals.status, "pending")
          )
        );
      const [closed] = await tx
        .update(liveSessions)
        .set({ status: "closed", closedAt: now, updatedAt: now })
        .where(eq(liveSessions.id, row.id))
        .returning();
      await insertProjectEvent(tx, {
        projectId: row.projectId,
        actorAgentId: principal.agentId,
        entityId: row.id,
        type: "live.closed"
      });
      return { live_session: await this.sessionJson(tx, closed) };
    });
    this.hub.notify(liveSessionId);
    return result;
  }

  /**
   * Long-polls what the wrapper should do next: queued turns, approvals
   * answered in the dashboard, interrupts. Each poll also marks the wrapper as
   * seen, so a wrapper that stops polling shows offline.
   */
  async commands(
    principal: AgentPrincipal,
    liveSessionId: string,
    timeoutMs: number,
    signal: AbortSignal
  ): Promise<LiveCommandsResponse> {
    const deadline = this.clock() + timeoutMs;
    for (;;) {
      const result = await this.db.transaction(async (tx) => {
        const row = await this.ownedSession(tx, principal, liveSessionId, true);
        const now = new Date(this.clock());
        await tx
          .update(liveSessions)
          .set({ lastSeenAt: now })
          .where(eq(liveSessions.id, row.id));
        if (row.status === "closed")
          return {
            fresh: 0,
            live_session: await this.sessionJson(tx, row),
            turns: [],
            approvals: [],
            interrupts: []
          };
        const turns = await tx
          .select()
          .from(agentTurns)
          .where(
            and(
              eq(agentTurns.liveSessionId, row.id),
              eq(agentTurns.status, "queued")
            )
          )
          .orderBy(asc(agentTurns.createdAt));
        // Queued turns are always listed, but only new ones end a long poll:
        // a turn waiting behind a running one mustn't make the wrapper spin.
        const fresh = turns.filter((turn) => !turn.offeredAt);
        if (fresh.length)
          await tx
            .update(agentTurns)
            .set({ offeredAt: now })
            .where(
              inArray(
                agentTurns.id,
                fresh.map((turn) => turn.id)
              )
            );
        const approvals = await tx
          .update(liveApprovals)
          .set({ deliveredAt: now })
          .where(
            and(
              eq(liveApprovals.liveSessionId, row.id),
              eq(liveApprovals.decidedBy, "human"),
              isNull(liveApprovals.deliveredAt)
            )
          )
          .returning();
        const interrupts = await tx
          .update(agentTurns)
          .set({ interruptDeliveredAt: now })
          .where(
            and(
              eq(agentTurns.liveSessionId, row.id),
              eq(agentTurns.status, "running"),
              isNotNull(agentTurns.interruptRequestedAt),
              isNull(agentTurns.interruptDeliveredAt)
            )
          )
          .returning({ id: agentTurns.id });
        return {
          fresh: fresh.length,
          live_session: await this.sessionJson(tx, { ...row, lastSeenAt: now }),
          turns: turns.map(turnJson),
          approvals: approvals.map(approvalJson),
          interrupts: interrupts.map(({ id }) => id)
        };
      });
      const remaining = deadline - this.clock();
      const { fresh, ...response } = result;
      if (
        fresh ||
        response.approvals.length ||
        response.interrupts.length ||
        response.live_session.status === "closed" ||
        remaining <= 0 ||
        signal.aborted ||
        this.hub.isClosing
      )
        return response;
      await this.hub.sleep(
        liveSessionId,
        Math.min(remaining, recheckMs),
        signal
      );
    }
  }

  /** A turn typed in the wrapper's terminal: recorded and running at once. */
  async startLocalTurn(
    principal: AgentPrincipal,
    liveSessionId: string,
    prompt: string
  ) {
    return this.db.transaction(async (tx) => {
      const row = await this.ownedSession(tx, principal, liveSessionId);
      const now = new Date(this.clock());
      const [turn] = await tx
        .insert(agentTurns)
        .values({
          projectId: row.projectId,
          liveSessionId: row.id,
          prompt,
          originType: "local",
          depth: 0,
          status: "running",
          createdAt: now,
          startedAt: now
        })
        .returning();
      await this.turnEvent(tx, row, turn, "turn.started", {
        actorAgentId: principal.agentId
      });
      return { turn: turnJson(turn) };
    });
  }

  /** The wrapper takes a queued turn and starts running it. */
  async startTurn(principal: AgentPrincipal, turnId: string) {
    return this.db.transaction(async (tx) => {
      const { session, turn } = await this.ownedTurn(tx, principal, turnId);
      if (turn.status !== "queued")
        throw new ApiError(
          409,
          "LIVE_TURN_STATE",
          `The turn is ${turn.status}, not queued.`
        );
      const [started] = await tx
        .update(agentTurns)
        .set({ status: "running", startedAt: new Date(this.clock()) })
        .where(eq(agentTurns.id, turn.id))
        .returning();
      await this.turnEvent(tx, session, started, "turn.started", {
        actorAgentId: principal.agentId
      });
      return { turn: turnJson(started) };
    });
  }

  async appendEvents(
    principal: AgentPrincipal,
    turnId: string,
    input: AppendLiveEventsRequest
  ) {
    return this.db.transaction(async (tx) => {
      const { turn } = await this.ownedTurn(tx, principal, turnId);
      if (turn.status !== "running")
        throw new ApiError(
          409,
          "LIVE_TURN_STATE",
          `The turn is ${turn.status}, not running.`
        );
      // Past the cap, events are dropped: this is a live view, not an archive.
      const room = Math.max(
        0,
        liveTurnLimits.maxEventsPerTurn - turn.eventCount
      );
      const accepted = input.events.slice(0, room);
      if (accepted.length) {
        await tx.insert(agentTurnEvents).values(
          accepted.map((event, index) => ({
            projectId: turn.projectId,
            turnId: turn.id,
            seq: turn.eventCount + index + 1,
            kind: event.kind,
            payload: event as Record<string, unknown>
          }))
        );
        await tx
          .update(agentTurns)
          .set({ eventCount: turn.eventCount + accepted.length })
          .where(eq(agentTurns.id, turn.id));
      }
      return {
        accepted: accepted.length,
        dropped: input.events.length - accepted.length
      };
    });
  }

  async finishTurn(
    principal: AgentPrincipal,
    turnId: string,
    input: FinishLiveTurnRequest
  ) {
    return this.db.transaction(async (tx) => {
      const { session, turn } = await this.ownedTurn(tx, principal, turnId);
      if (turn.status !== "running")
        throw new ApiError(
          409,
          "LIVE_TURN_STATE",
          `The turn is ${turn.status}, not running.`
        );
      const now = new Date(this.clock());
      const [finished] = await tx
        .update(agentTurns)
        .set({
          status: input.status,
          result: input.result ?? null,
          error: input.error ?? null,
          usage: input.usage ?? null,
          completedAt: now
        })
        .where(eq(agentTurns.id, turn.id))
        .returning();
      await tx
        .update(liveApprovals)
        .set({ status: "expired", decidedAt: now })
        .where(
          and(
            eq(liveApprovals.turnId, turn.id),
            eq(liveApprovals.status, "pending")
          )
        );
      await this.turnEvent(tx, session, finished, "turn.finished", {
        actorAgentId: principal.agentId,
        payload: { status: finished.status }
      });
      return { turn: turnJson(finished) };
    });
  }

  async createApproval(
    principal: AgentPrincipal,
    turnId: string,
    input: CreateLiveApprovalRequest
  ) {
    return this.db.transaction(async (tx) => {
      const { session, turn } = await this.ownedTurn(tx, principal, turnId);
      if (turn.status !== "running")
        throw new ApiError(
          409,
          "LIVE_TURN_STATE",
          `The turn is ${turn.status}, not running.`
        );
      const [existing] = await tx
        .select()
        .from(liveApprovals)
        .where(
          and(
            eq(liveApprovals.liveSessionId, session.id),
            eq(liveApprovals.requestId, input.request_id)
          )
        )
        .limit(1);
      if (existing) return { approval: approvalJson(existing) };
      const [approval] = await tx
        .insert(liveApprovals)
        .values({
          projectId: session.projectId,
          liveSessionId: session.id,
          turnId: turn.id,
          requestId: input.request_id,
          tool: input.tool,
          summary: input.summary,
          createdAt: new Date(this.clock())
        })
        .returning();
      await this.turnEvent(tx, session, turn, "turn.approval_requested", {
        actorAgentId: principal.agentId,
        payload: { approval_id: approval.id, tool: approval.tool }
      });
      return { approval: approvalJson(approval) };
    });
  }

  /** The prompt was answered in the terminal. */
  async resolveApprovalLocally(
    principal: AgentPrincipal,
    approvalId: string,
    input: ResolveLiveApprovalRequest
  ) {
    return this.db.transaction(async (tx) => {
      const [approval] = await tx
        .select()
        .from(liveApprovals)
        .where(
          and(
            eq(liveApprovals.id, approvalId),
            eq(liveApprovals.projectId, principal.projectId)
          )
        )
        .for("update");
      if (!approval)
        throw new ApiError(
          404,
          "LIVE_APPROVAL_NOT_FOUND",
          "Approval not found."
        );
      const session = await this.ownedSession(
        tx,
        principal,
        approval.liveSessionId,
        true
      );
      return this.decide(tx, session, approval, input, {
        decidedBy: "local",
        actorAgentId: principal.agentId
      });
    });
  }

  // ------------------------------------------------------- agent to agent

  async listForAgent(principal: AgentPrincipal) {
    const rows = await this.db
      .select()
      .from(liveSessions)
      .where(
        and(
          eq(liveSessions.projectId, principal.projectId),
          ne(liveSessions.status, "closed")
        )
      )
      .orderBy(desc(liveSessions.createdAt));
    return {
      live_sessions: await this.sessionsJson(this.db, rows)
    };
  }

  /**
   * Another agent asks a live session to take a turn. The caller's own live
   * session, when it has one, comes from a header; its running turn becomes
   * the parent, so chains are bounded and can't loop.
   */
  async startAgentTurn(
    principal: AgentPrincipal,
    targetId: string,
    prompt: string,
    callerLiveSessionId: string | undefined
  ) {
    const result = await this.db.transaction(async (tx) => {
      await this.activeProject(tx, principal.projectId);
      const target = await this.projectSession(
        tx,
        principal.projectId,
        targetId,
        true
      );
      if (!target.acceptsAgentTurns)
        throw new ApiError(
          403,
          "LIVE_TURNS_DISABLED",
          "This live session doesn't accept turns from agents. Its owner can turn that on with --accept-agent-turns or from the dashboard."
        );
      this.assertReachable(target);
      let parent: TurnRow | undefined;
      const chain = new Set<string>();
      if (callerLiveSessionId) {
        const caller = await this.projectSession(
          tx,
          principal.projectId,
          callerLiveSessionId,
          false
        );
        if (caller.agentId !== principal.agentId)
          throw new ApiError(
            403,
            "PERMISSION_DENIED",
            "That live session belongs to another agent."
          );
        chain.add(caller.id);
        [parent] = await tx
          .select()
          .from(agentTurns)
          .where(
            and(
              eq(agentTurns.liveSessionId, caller.id),
              eq(agentTurns.status, "running")
            )
          )
          .orderBy(desc(agentTurns.startedAt))
          .limit(1);
        for (
          let cursor = parent, hops = 0;
          cursor && hops <= liveTurnLimits.maxDepth + 1;
          hops += 1
        ) {
          chain.add(cursor.liveSessionId);
          if (cursor.originLiveSessionId) chain.add(cursor.originLiveSessionId);
          if (!cursor.parentTurnId) break;
          [cursor] = await tx
            .select()
            .from(agentTurns)
            .where(eq(agentTurns.id, cursor.parentTurnId))
            .limit(1);
        }
      }
      const depth = (parent?.depth ?? 0) + 1;
      if (chain.has(target.id))
        throw new ApiError(
          409,
          "LIVE_TURN_CHAIN_LIMIT",
          "That live session is already part of this chain of turns; starting a turn there would loop."
        );
      if (depth > liveTurnLimits.maxDepth)
        throw new ApiError(
          409,
          "LIVE_TURN_CHAIN_LIMIT",
          `Agent-started turns can chain at most ${liveTurnLimits.maxDepth} deep.`,
          { limit: liveTurnLimits.maxDepth }
        );
      await this.assertQueueRoom(tx, target.id);
      this.takeAgentTurnBudget(principal.agentId);
      const [turn] = await tx
        .insert(agentTurns)
        .values({
          projectId: target.projectId,
          liveSessionId: target.id,
          prompt,
          originType: "agent",
          originAgentId: principal.agentId,
          originLiveSessionId: callerLiveSessionId ?? null,
          parentTurnId: parent?.id ?? null,
          depth,
          createdAt: new Date(this.clock())
        })
        .returning();
      await this.turnEvent(tx, target, turn, "turn.queued", {
        actorAgentId: principal.agentId
      });
      return { turn: turnJson(turn) };
    });
    this.hub.notify(targetId);
    return result;
  }

  /** Reads a turn in the agent's project, optionally waiting for it to end. */
  async getTurnForAgent(
    principal: AgentPrincipal,
    turnId: string,
    waitMs: number,
    signal: AbortSignal
  ) {
    const deadline = this.clock() + waitMs;
    for (;;) {
      const [turn] = await this.db
        .select()
        .from(agentTurns)
        .where(
          and(
            eq(agentTurns.id, turnId),
            eq(agentTurns.projectId, principal.projectId)
          )
        )
        .limit(1);
      if (!turn)
        throw new ApiError(404, "LIVE_TURN_NOT_FOUND", "Turn not found.");
      const remaining = deadline - this.clock();
      if (
        terminalLiveTurnStatuses.includes(turn.status as LiveTurnStatus) ||
        remaining <= 0 ||
        signal.aborted ||
        this.hub.isClosing
      )
        return { turn: turnJson(turn) };
      await new Promise<void>((resolve) => {
        const timer = setTimeout(done, Math.min(remaining, turnPollMs));
        function done() {
          clearTimeout(timer);
          signal.removeEventListener("abort", done);
          resolve();
        }
        signal.addEventListener("abort", done, { once: true });
      });
    }
  }

  // ------------------------------------------------------------- dashboard

  /** Tokens, costs and models across the project's live turns. */
  async usageForHuman(
    userId: string,
    projectId: string,
    days: number
  ): Promise<LiveUsageResponse> {
    await this.permissions.projectAccess(userId, projectId);
    const since = new Date(this.clock() - days * 24 * 60 * 60 * 1000);
    const turns = await this.db
      .select({
        usage: agentTurns.usage,
        completedAt: agentTurns.completedAt,
        harness: liveSessions.harness,
        agentId: liveSessions.agentId
      })
      .from(agentTurns)
      .innerJoin(liveSessions, eq(liveSessions.id, agentTurns.liveSessionId))
      .where(
        and(
          eq(agentTurns.projectId, projectId),
          isNotNull(agentTurns.completedAt),
          gt(agentTurns.completedAt, since)
        )
      )
      .orderBy(desc(agentTurns.completedAt))
      .limit(20_000);
    const sessions = await this.db
      .select()
      .from(liveSessions)
      .where(
        and(
          eq(liveSessions.projectId, projectId),
          isNotNull(liveSessions.usage)
        )
      )
      .orderBy(desc(liveSessions.updatedAt))
      .limit(50);
    const agentIds = [
      ...new Set([
        ...turns.map((turn) => turn.agentId),
        ...sessions.map((row) => row.agentId)
      ])
    ];
    const names = new Map(
      agentIds.length
        ? (
            await this.db
              .select({ id: agents.id, name: agents.name })
              .from(agents)
              .where(inArray(agents.id, agentIds))
          ).map((row) => [row.id, row.name])
        : []
    );

    const empty = (): LiveUsageTotals => ({
      turns: 0,
      input_tokens: 0,
      output_tokens: 0,
      cache_read_input_tokens: 0,
      cache_creation_input_tokens: 0,
      cost_usd: null
    });
    const add = (
      into: LiveUsageTotals,
      part: NonNullable<LiveTurnUsage["models"]>[string],
      turns: number
    ) => {
      const count = (value: unknown) =>
        typeof value === "number" && Number.isFinite(value) && value > 0
          ? value
          : 0;
      into.turns += turns;
      into.input_tokens += count(part.input_tokens);
      into.output_tokens += count(part.output_tokens);
      into.cache_read_input_tokens += count(part.cache_read_input_tokens);
      into.cache_creation_input_tokens += count(
        part.cache_creation_input_tokens
      );
      if (typeof part.cost_usd === "number" && part.cost_usd >= 0)
        into.cost_usd = (into.cost_usd ?? 0) + part.cost_usd;
    };
    const totals = empty();
    const byDay = new Map<string, LiveUsageTotals>();
    const byModel = new Map<
      string,
      LiveUsageTotals & { model: string; harness: LiveSession["harness"] }
    >();
    const byAgent = new Map<
      string,
      LiveUsageTotals & {
        agent_id: string;
        agent_name: string;
        harness: LiveSession["harness"];
      }
    >();
    for (const turn of turns) {
      const usage = (turn.usage ?? {}) as LiveTurnUsage;
      const harness = turn.harness as LiveSession["harness"];
      add(totals, usage, 1);
      const date = turn.completedAt!.toISOString().slice(0, 10);
      if (!byDay.has(date)) byDay.set(date, empty());
      add(byDay.get(date)!, usage, 1);
      const agentKey = turn.agentId;
      if (!byAgent.has(agentKey))
        byAgent.set(agentKey, {
          ...empty(),
          agent_id: turn.agentId,
          agent_name: names.get(turn.agentId) ?? "agent",
          harness
        });
      add(byAgent.get(agentKey)!, usage, 1);
      const models =
        usage.models && Object.keys(usage.models).length
          ? usage.models
          : { [usage.model ?? "unknown"]: usage };
      for (const [model, part] of Object.entries(models)) {
        const key = `${harness}:${model}`;
        if (!byModel.has(key)) byModel.set(key, { ...empty(), model, harness });
        add(byModel.get(key)!, part, 1);
      }
    }
    const tokens = (row: LiveUsageTotals) =>
      row.input_tokens +
      row.output_tokens +
      row.cache_read_input_tokens +
      row.cache_creation_input_tokens;
    const byCost = (a: LiveUsageTotals, b: LiveUsageTotals) =>
      (b.cost_usd ?? 0) - (a.cost_usd ?? 0) || tokens(b) - tokens(a);
    // The newest report per agent, so a closed session's limits still show.
    const seen = new Set<string>();
    const limits: LiveUsageResponse["limits"] = [];
    for (const row of sessions) {
      const usage = row.usage as LiveUsageSnapshot;
      if (!usage?.limits?.length || seen.has(row.agentId)) continue;
      seen.add(row.agentId);
      limits.push({
        live_session_id: row.id,
        agent_id: row.agentId,
        agent_name: names.get(row.agentId) ?? "agent",
        harness: row.harness as LiveSession["harness"],
        usage
      });
    }
    return {
      since: since.toISOString(),
      totals,
      days: [...byDay.entries()]
        .map(([date, row]) => ({ date, ...row }))
        .sort((a, b) => a.date.localeCompare(b.date)),
      models: [...byModel.values()].sort(byCost),
      agents: [...byAgent.values()].sort(byCost),
      limits
    };
  }

  async listForHuman(userId: string, projectId: string) {
    await this.permissions.projectAccess(userId, projectId);
    const rows = await this.db
      .select()
      .from(liveSessions)
      .where(eq(liveSessions.projectId, projectId))
      .orderBy(desc(liveSessions.createdAt))
      .limit(100);
    return { live_sessions: await this.sessionsJson(this.db, rows) };
  }

  async detailForHuman(
    userId: string,
    projectId: string,
    liveSessionId: string
  ) {
    await this.permissions.projectAccess(userId, projectId);
    const row = await this.projectSession(
      this.db,
      projectId,
      liveSessionId,
      false
    );
    const turns = await this.db
      .select()
      .from(agentTurns)
      .where(eq(agentTurns.liveSessionId, row.id))
      .orderBy(desc(agentTurns.createdAt))
      .limit(50);
    const approvals = await this.db
      .select()
      .from(liveApprovals)
      .where(
        and(
          eq(liveApprovals.liveSessionId, row.id),
          eq(liveApprovals.status, "pending")
        )
      )
      .orderBy(asc(liveApprovals.createdAt));
    const session = await this.sessionJson(this.db, row);
    return {
      live_session: {
        ...session,
        capabilities: (row.capabilities as LiveCapabilities | null) ?? null
      },
      turns: turns.reverse().map(turnJson),
      approvals: approvals.map(approvalJson)
    };
  }

  async turnEventsForHuman(
    userId: string,
    projectId: string,
    liveSessionId: string,
    turnId: string,
    after: number,
    limit: number
  ) {
    await this.permissions.projectAccess(userId, projectId);
    const [turn] = await this.db
      .select()
      .from(agentTurns)
      .where(
        and(
          eq(agentTurns.id, turnId),
          eq(agentTurns.projectId, projectId),
          eq(agentTurns.liveSessionId, liveSessionId)
        )
      )
      .limit(1);
    if (!turn)
      throw new ApiError(404, "LIVE_TURN_NOT_FOUND", "Turn not found.");
    const rows = await this.db
      .select()
      .from(agentTurnEvents)
      .where(
        and(eq(agentTurnEvents.turnId, turn.id), gt(agentTurnEvents.seq, after))
      )
      .orderBy(asc(agentTurnEvents.seq))
      .limit(limit);
    return {
      events: rows.map(eventJson),
      next_after: rows.at(-1)?.seq ?? after
    };
  }

  async startHumanTurn(
    userId: string,
    projectId: string,
    liveSessionId: string,
    prompt: string,
    options?: LiveTurnOptions
  ) {
    await this.permissions.projectEditor(userId, projectId);
    const result = await this.db.transaction(async (tx) => {
      await this.activeProject(tx, projectId);
      const row = await this.projectSession(tx, projectId, liveSessionId, true);
      this.assertReachable(row);
      await this.assertQueueRoom(tx, row.id);
      const [turn] = await tx
        .insert(agentTurns)
        .values({
          projectId,
          liveSessionId: row.id,
          prompt,
          options: options ?? null,
          originType: "human",
          originUserId: userId,
          depth: 0,
          createdAt: new Date(this.clock())
        })
        .returning();
      await this.turnEvent(tx, row, turn, "turn.queued", {
        actorUserId: userId
      });
      return { turn: turnJson(turn) };
    });
    this.hub.notify(liveSessionId);
    return result;
  }

  async interruptTurn(
    userId: string,
    projectId: string,
    liveSessionId: string,
    turnId: string
  ) {
    await this.permissions.projectEditor(userId, projectId);
    const result = await this.db.transaction(async (tx) => {
      const row = await this.projectSession(tx, projectId, liveSessionId, true);
      const [turn] = await tx
        .select()
        .from(agentTurns)
        .where(
          and(eq(agentTurns.id, turnId), eq(agentTurns.liveSessionId, row.id))
        )
        .for("update");
      if (!turn)
        throw new ApiError(404, "LIVE_TURN_NOT_FOUND", "Turn not found.");
      const now = new Date(this.clock());
      let updated: TurnRow;
      if (turn.status === "queued") {
        [updated] = await tx
          .update(agentTurns)
          .set({ status: "cancelled", completedAt: now })
          .where(eq(agentTurns.id, turn.id))
          .returning();
        await this.turnEvent(tx, row, updated, "turn.finished", {
          actorUserId: userId,
          payload: { status: "cancelled" }
        });
      } else if (turn.status === "running") {
        [updated] = await tx
          .update(agentTurns)
          .set({ interruptRequestedAt: turn.interruptRequestedAt ?? now })
          .where(eq(agentTurns.id, turn.id))
          .returning();
        await this.turnEvent(tx, row, updated, "turn.interrupt_requested", {
          actorUserId: userId
        });
      } else {
        throw new ApiError(
          409,
          "LIVE_TURN_STATE",
          `The turn already ended (${turn.status}).`
        );
      }
      return { turn: turnJson(updated) };
    });
    this.hub.notify(liveSessionId);
    return result;
  }

  async resolveApprovalHuman(
    userId: string,
    projectId: string,
    liveSessionId: string,
    approvalId: string,
    input: ResolveLiveApprovalRequest
  ) {
    await this.permissions.projectEditor(userId, projectId);
    const result = await this.db.transaction(async (tx) => {
      const row = await this.projectSession(tx, projectId, liveSessionId, true);
      const [approval] = await tx
        .select()
        .from(liveApprovals)
        .where(
          and(
            eq(liveApprovals.id, approvalId),
            eq(liveApprovals.liveSessionId, row.id)
          )
        )
        .for("update");
      if (!approval)
        throw new ApiError(
          404,
          "LIVE_APPROVAL_NOT_FOUND",
          "Approval not found."
        );
      return this.decide(tx, row, approval, input, {
        decidedBy: "human",
        userId
      });
    });
    this.hub.notify(liveSessionId);
    return result;
  }

  async updateHuman(
    userId: string,
    projectId: string,
    liveSessionId: string,
    acceptsAgentTurns: boolean
  ) {
    await this.permissions.projectEditor(userId, projectId);
    return this.db.transaction(async (tx) => {
      const row = await this.projectSession(tx, projectId, liveSessionId, true);
      if (row.mode === "watch" && acceptsAgentTurns)
        throw new ApiError(
          409,
          "LIVE_SESSION_WATCH_ONLY",
          "That session runs in a desktop app; Orchestrat can only watch it."
        );
      const [updated] = await tx
        .update(liveSessions)
        .set({
          acceptsAgentTurns,
          updatedAt: new Date(this.clock())
        })
        .where(eq(liveSessions.id, row.id))
        .returning();
      await insertProjectEvent(tx, {
        projectId,
        actorUserId: userId,
        entityId: row.id,
        type: "live.updated",
        payload: { accepts_agent_turns: acceptsAgentTurns }
      });
      return { live_session: await this.sessionJson(tx, updated) };
    });
  }

  // --------------------------------------------------------------- helpers

  private async decide(
    tx: Transaction,
    session: SessionRow,
    approval: ApprovalRow,
    input: ResolveLiveApprovalRequest,
    actor:
      | { decidedBy: "human"; userId: string }
      | { decidedBy: "local"; actorAgentId: string }
  ) {
    if (approval.status !== "pending")
      throw new ApiError(
        409,
        "LIVE_APPROVAL_RESOLVED",
        `This prompt was already answered (${approval.status}).`,
        { status: approval.status, decided_by: approval.decidedBy }
      );
    const now = new Date(this.clock());
    const [decided] = await tx
      .update(liveApprovals)
      .set({
        status: input.decision === "allow" ? "allowed" : "denied",
        decidedBy: actor.decidedBy,
        decidedByUserId: actor.decidedBy === "human" ? actor.userId : null,
        note: input.note ?? null,
        decidedAt: now,
        // A terminal answer is already applied where it was given.
        deliveredAt: actor.decidedBy === "local" ? now : null
      })
      .where(eq(liveApprovals.id, approval.id))
      .returning();
    const [turn] = await tx
      .select()
      .from(agentTurns)
      .where(eq(agentTurns.id, approval.turnId))
      .limit(1);
    await this.turnEvent(tx, session, turn, "turn.approval_resolved", {
      ...(actor.decidedBy === "human"
        ? { actorUserId: actor.userId }
        : { actorAgentId: actor.actorAgentId }),
      payload: { approval_id: decided.id, status: decided.status }
    });
    return { approval: approvalJson(decided) };
  }

  private async turnEvent(
    tx: Transaction,
    session: SessionRow,
    turn: TurnRow,
    type: string,
    actor: {
      actorAgentId?: string;
      actorUserId?: string;
      payload?: Record<string, unknown>;
    }
  ) {
    await insertProjectEvent(tx, {
      projectId: session.projectId,
      actorAgentId: actor.actorAgentId ?? null,
      actorUserId: actor.actorUserId ?? null,
      entityId: turn.id,
      type,
      payload: {
        live_session_id: session.id,
        origin_type: turn.originType,
        ...actor.payload
      }
    });
  }

  private assertReachable(row: SessionRow) {
    if (row.status === "closed")
      throw new ApiError(
        409,
        "LIVE_SESSION_CLOSED",
        "That live session has ended."
      );
    if (row.lastSeenAt.getTime() <= this.clock() - liveSessionOfflineMs)
      throw new ApiError(
        409,
        "LIVE_SESSION_OFFLINE",
        "That live session isn't connected right now."
      );
    if (row.mode === "watch")
      throw new ApiError(
        409,
        "LIVE_SESSION_WATCH_ONLY",
        "That session runs in a desktop app; Orchestrat can only watch it."
      );
  }

  private async assertQueueRoom(tx: Transaction, liveSessionId: string) {
    const [{ count }] = await tx
      .select({ count: sql<number>`count(*)::int` })
      .from(agentTurns)
      .where(
        and(
          eq(agentTurns.liveSessionId, liveSessionId),
          eq(agentTurns.status, "queued")
        )
      );
    if (Number(count) >= liveTurnLimits.maxQueued)
      throw new ApiError(
        429,
        "LIVE_TURN_QUEUE_FULL",
        `That live session already has ${liveTurnLimits.maxQueued} queued turns.`,
        { limit: liveTurnLimits.maxQueued }
      );
  }

  private takeAgentTurnBudget(agentId: string) {
    const now = this.clock();
    const window = this.agentTurnWindows.get(agentId);
    if (!window || now - window.start >= 3_600_000) {
      this.agentTurnWindows.set(agentId, { start: now, count: 1 });
      return;
    }
    if (window.count >= liveTurnLimits.perAgentPerHour)
      throw new ApiError(
        429,
        "LIVE_TURN_RATE_LIMITED",
        `An agent can start at most ${liveTurnLimits.perAgentPerHour} turns on other sessions per hour.`,
        { limit: liveTurnLimits.perAgentPerHour }
      );
    window.count += 1;
  }

  private async activeProject(tx: Transaction, projectId: string) {
    const [project] = await tx
      .select({ status: projects.status })
      .from(projects)
      .where(eq(projects.id, projectId))
      .limit(1);
    if (!project) throw new ApiError(404, "NOT_FOUND", "Project not found.");
    if (project.status === "archived")
      throw new ApiError(
        409,
        "PROJECT_ARCHIVED",
        "Archived projects are read-only."
      );
  }

  private async projectSession(
    tx: Transaction | Database,
    projectId: string,
    liveSessionId: string,
    lock: boolean
  ) {
    const query = tx
      .select()
      .from(liveSessions)
      .where(
        and(
          eq(liveSessions.id, liveSessionId),
          eq(liveSessions.projectId, projectId)
        )
      );
    const [row] = lock ? await query.for("update") : await query.limit(1);
    if (!row)
      throw new ApiError(
        404,
        "LIVE_SESSION_NOT_FOUND",
        "Live session not found."
      );
    return row;
  }

  private async ownedSession(
    tx: Transaction,
    principal: AgentPrincipal,
    liveSessionId: string,
    allowClosed = false
  ) {
    const row = await this.projectSession(
      tx,
      principal.projectId,
      liveSessionId,
      true
    );
    if (row.agentId !== principal.agentId)
      throw new ApiError(
        404,
        "LIVE_SESSION_NOT_FOUND",
        "Live session not found."
      );
    if (!allowClosed && row.status === "closed")
      throw new ApiError(
        409,
        "LIVE_SESSION_CLOSED",
        "That live session has ended."
      );
    return row;
  }

  private async ownedTurn(
    tx: Transaction,
    principal: AgentPrincipal,
    turnId: string
  ) {
    const [turn] = await tx
      .select()
      .from(agentTurns)
      .where(
        and(
          eq(agentTurns.id, turnId),
          eq(agentTurns.projectId, principal.projectId)
        )
      )
      .for("update");
    if (!turn)
      throw new ApiError(404, "LIVE_TURN_NOT_FOUND", "Turn not found.");
    const session = await this.ownedSession(
      tx,
      principal,
      turn.liveSessionId,
      true
    );
    return { session, turn };
  }

  private async sessionsJson(tx: Transaction | Database, rows: SessionRow[]) {
    if (!rows.length) return [];
    const ids = rows.map((row) => row.id);
    const agentRows = await tx
      .select({ id: agents.id, name: agents.name })
      .from(agents)
      .where(
        inArray(
          agents.id,
          rows.map((row) => row.agentId)
        )
      );
    const names = new Map(agentRows.map((row) => [row.id, row.name]));
    const active = await tx
      .select({
        id: agentTurns.id,
        liveSessionId: agentTurns.liveSessionId,
        status: agentTurns.status
      })
      .from(agentTurns)
      .where(
        and(
          inArray(agentTurns.liveSessionId, ids),
          inArray(agentTurns.status, activeTurnStatuses)
        )
      );
    return rows.map((row) =>
      this.toJson(
        row,
        names.get(row.agentId) ?? "agent",
        active.filter((turn) => turn.liveSessionId === row.id)
      )
    );
  }

  private async sessionJson(tx: Transaction | Database, row: SessionRow) {
    return (await this.sessionsJson(tx, [row]))[0]!;
  }

  private toJson(
    row: SessionRow,
    agentName: string,
    active: { id: string; status: string }[]
  ): LiveSession {
    const running = active.find((turn) => turn.status === "running");
    const offline =
      row.status !== "closed" &&
      row.lastSeenAt.getTime() <= this.clock() - liveSessionOfflineMs;
    return {
      id: row.id,
      project_id: row.projectId,
      agent_id: row.agentId,
      agent_name: agentName,
      agent_session_id: row.agentSessionId,
      branch_id: row.branchId,
      harness: row.harness as LiveSession["harness"],
      mode: row.mode as LiveSession["mode"],
      label: row.label,
      status:
        row.status === "closed"
          ? "closed"
          : offline
            ? "offline"
            : running
              ? "running"
              : "idle",
      accepts_agent_turns: row.acceptsAgentTurns,
      external_session_id: row.externalSessionId,
      current_turn_id: running?.id ?? null,
      // The file list can be long, so only the session's own page gets it.
      capabilities: row.capabilities
        ? { ...(row.capabilities as LiveCapabilities), files: [] }
        : null,
      usage: (row.usage as LiveUsageSnapshot | null) ?? null,
      queued_turns: active.filter((turn) => turn.status === "queued").length,
      last_seen_at: row.lastSeenAt.toISOString(),
      created_at: row.createdAt.toISOString(),
      closed_at: iso(row.closedAt)
    };
  }
}

import {
  appendLiveEventsRequestSchema,
  createLiveApprovalRequestSchema,
  finishLiveTurnRequestSchema,
  liveApprovalParamsSchema,
  liveCommandsQuerySchema,
  liveSessionParamsSchema,
  liveTurnEventsQuerySchema,
  liveTurnParamsSchema,
  liveTurnWaitQuerySchema,
  openLiveSessionRequestSchema,
  projectTaskParamsSchema,
  resolveLiveApprovalRequestSchema,
  liveUsageQuerySchema,
  startLiveTurnRequestSchema,
  updateLiveSessionAgentRequestSchema,
  updateLiveSessionHumanRequestSchema
} from "@orchestrat/protocol";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { ApiError } from "../services/api-error.js";
import type { LiveSessionService } from "../services/live-session-service.js";

type Options = { live: LiveSessionService };

/** The caller's own live session, sent by the MCP bridge inside a wrapper. */
const callerLiveSession = (request: FastifyRequest) => {
  const value = request.headers["x-orchestrat-live-session"];
  if (value === undefined) return undefined;
  if (
    typeof value !== "string" ||
    !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(
      value
    )
  )
    throw new ApiError(
      400,
      "VALIDATION_ERROR",
      "The x-orchestrat-live-session header must be a live session id."
    );
  return value;
};

/** Aborts when the client goes away, so long polls free their slot. */
async function withAbort<T>(
  request: FastifyRequest,
  run: (signal: AbortSignal) => Promise<T>
) {
  const controller = new AbortController();
  const abort = () => controller.abort();
  request.raw.once("close", abort);
  if (request.raw.destroyed) abort();
  try {
    return await run(controller.signal);
  } finally {
    request.raw.off("close", abort);
  }
}

const ids = <T>(
  schema: { parse: (value: unknown) => T },
  request: FastifyRequest
) => schema.parse(request.params);

export async function agentLiveSessionRoutes(
  app: FastifyInstance,
  options: Options
) {
  const { live } = options;
  app.addHook("preClose", async () => live.hub.close());

  app.get("/live-sessions", (request) =>
    live.listForAgent(request.agentPrincipal!)
  );
  app.post("/live-sessions", async (request, reply) =>
    reply
      .code(201)
      .send(
        await live.open(
          request.agentPrincipal!,
          openLiveSessionRequestSchema.parse(request.body)
        )
      )
  );
  app.patch("/live-sessions/:liveSessionId", (request) =>
    live.updateAgent(
      request.agentPrincipal!,
      ids(liveSessionParamsSchema, request).liveSessionId,
      updateLiveSessionAgentRequestSchema.parse(request.body)
    )
  );
  app.post("/live-sessions/:liveSessionId/close", (request) =>
    live.close(
      request.agentPrincipal!,
      ids(liveSessionParamsSchema, request).liveSessionId
    )
  );
  app.get("/live-sessions/:liveSessionId/commands", (request) =>
    withAbort(request, (signal) =>
      live.commands(
        request.agentPrincipal!,
        ids(liveSessionParamsSchema, request).liveSessionId,
        liveCommandsQuerySchema.parse(request.query).timeout_ms,
        signal
      )
    )
  );
  app.post(
    "/live-sessions/:liveSessionId/local-turns",
    async (request, reply) =>
      reply
        .code(201)
        .send(
          await live.startLocalTurn(
            request.agentPrincipal!,
            ids(liveSessionParamsSchema, request).liveSessionId,
            startLiveTurnRequestSchema.parse(request.body).prompt
          )
        )
  );
  // Another agent asks this live session to take a turn.
  app.post("/live-sessions/:liveSessionId/turns", async (request, reply) =>
    reply
      .code(201)
      .send(
        await live.startAgentTurn(
          request.agentPrincipal!,
          ids(liveSessionParamsSchema, request).liveSessionId,
          startLiveTurnRequestSchema.parse(request.body).prompt,
          callerLiveSession(request)
        )
      )
  );
  app.get("/turns/:turnId", (request) =>
    withAbort(request, (signal) =>
      live.getTurnForAgent(
        request.agentPrincipal!,
        ids(liveTurnParamsSchema, request).turnId,
        liveTurnWaitQuerySchema.parse(request.query).wait_ms,
        signal
      )
    )
  );
  app.post("/turns/:turnId/start", (request) =>
    live.startTurn(
      request.agentPrincipal!,
      ids(liveTurnParamsSchema, request).turnId
    )
  );
  app.post("/turns/:turnId/events", { bodyLimit: 1024 * 1024 }, (request) =>
    live.appendEvents(
      request.agentPrincipal!,
      ids(liveTurnParamsSchema, request).turnId,
      appendLiveEventsRequestSchema.parse(request.body)
    )
  );
  app.post("/turns/:turnId/finish", (request) =>
    live.finishTurn(
      request.agentPrincipal!,
      ids(liveTurnParamsSchema, request).turnId,
      finishLiveTurnRequestSchema.parse(request.body)
    )
  );
  app.post("/turns/:turnId/approvals", async (request, reply) =>
    reply
      .code(201)
      .send(
        await live.createApproval(
          request.agentPrincipal!,
          ids(liveTurnParamsSchema, request).turnId,
          createLiveApprovalRequestSchema.parse(request.body)
        )
      )
  );
  app.post("/approvals/:approvalId/resolve", (request) =>
    live.resolveApprovalLocally(
      request.agentPrincipal!,
      ids(liveApprovalParamsSchema, request).approvalId,
      resolveLiveApprovalRequestSchema.parse(request.body)
    )
  );
}

export async function humanLiveSessionRoutes(
  app: FastifyInstance,
  options: Options
) {
  const { live } = options;
  const project = (request: FastifyRequest) =>
    projectTaskParamsSchema.parse(request.params).projectId;

  app.get("/projects/:projectId/live-sessions", (request) =>
    live.listForHuman(request.userId, project(request))
  );
  app.get("/projects/:projectId/live-usage", (request) =>
    live.usageForHuman(
      request.userId,
      project(request),
      liveUsageQuerySchema.parse(request.query).days
    )
  );
  app.get("/projects/:projectId/live-sessions/:liveSessionId", (request) =>
    live.detailForHuman(
      request.userId,
      project(request),
      ids(liveSessionParamsSchema, request).liveSessionId
    )
  );
  app.patch("/projects/:projectId/live-sessions/:liveSessionId", (request) =>
    live.updateHuman(
      request.userId,
      project(request),
      ids(liveSessionParamsSchema, request).liveSessionId,
      updateLiveSessionHumanRequestSchema.parse(request.body)
        .accepts_agent_turns
    )
  );
  app.post(
    "/projects/:projectId/live-sessions/:liveSessionId/turns",
    async (request, reply) =>
      reply.code(201).send(
        await (async () => {
          const body = startLiveTurnRequestSchema.parse(request.body);
          return live.startHumanTurn(
            request.userId,
            project(request),
            ids(liveSessionParamsSchema, request).liveSessionId,
            body.prompt,
            body.options
          );
        })()
      )
  );
  app.get(
    "/projects/:projectId/live-sessions/:liveSessionId/turns/:turnId/events",
    (request) => {
      const params = ids(liveTurnParamsSchema, request);
      const query = liveTurnEventsQuerySchema.parse(request.query);
      return live.turnEventsForHuman(
        request.userId,
        project(request),
        params.liveSessionId!,
        params.turnId,
        query.after,
        query.limit
      );
    }
  );
  app.post(
    "/projects/:projectId/live-sessions/:liveSessionId/turns/:turnId/interrupt",
    (request) => {
      const params = ids(liveTurnParamsSchema, request);
      return live.interruptTurn(
        request.userId,
        project(request),
        params.liveSessionId!,
        params.turnId
      );
    }
  );
  app.post(
    "/projects/:projectId/live-sessions/:liveSessionId/approvals/:approvalId",
    (request) => {
      const params = ids(liveApprovalParamsSchema, request);
      return live.resolveApprovalHuman(
        request.userId,
        project(request),
        params.liveSessionId!,
        params.approvalId,
        resolveLiveApprovalRequestSchema.parse(request.body)
      );
    }
  );
}

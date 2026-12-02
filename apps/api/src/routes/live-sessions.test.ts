import assert from "node:assert/strict";
import test from "node:test";
import { organizationMembers, users } from "@orchestrat/db";
import { eq } from "drizzle-orm";
import { fixture } from "../test/fixture.js";

const human = (name: "alice" | "bob") => ({ authorization: `Bearer ${name}` });

async function setup() {
  const { app, db } = await fixture();
  const organization = (
    await app.inject({
      method: "POST",
      url: "/api/v1/organizations",
      headers: human("alice"),
      payload: { name: "Live" }
    })
  ).json();
  const project = (
    await app.inject({
      method: "POST",
      url: `/api/v1/organizations/${organization.id}/projects`,
      headers: human("alice"),
      payload: { name: "Live project" }
    })
  ).json() as { id: string };
  await app.inject({
    method: "GET",
    url: "/api/v1/profile",
    headers: human("bob")
  });
  const [bob] = await db
    .select()
    .from(users)
    .where(eq(users.email, "bob@example.com"));
  await db.insert(organizationMembers).values({
    organizationId: organization.id,
    userId: bob.id,
    role: "member"
  });
  const added = await app.inject({
    method: "POST",
    url: `/api/v1/projects/${project.id}/members`,
    headers: human("alice"),
    payload: { user_id: bob.id }
  });
  assert.equal(added.statusCode, 201, added.body);

  const asAgent = (
    agent: { token: string },
    method: "GET" | "POST" | "PATCH",
    url: string,
    payload?: unknown,
    headers: Record<string, string> = {}
  ) =>
    app.inject({
      method,
      url: `/api/v1/agent${url}`,
      headers: { authorization: `Bearer ${agent.token}`, ...headers },
      ...(payload === undefined ? {} : { payload: payload as object })
    });
  const asHuman = (
    name: "alice" | "bob",
    method: "GET" | "POST" | "PATCH",
    url: string,
    payload?: unknown
  ) =>
    app.inject({
      method,
      url: `/api/v1/projects/${project.id}${url}`,
      headers: human(name),
      ...(payload === undefined ? {} : { payload: payload as object })
    });

  const createAgent = async (name: string) => {
    const agent = (
      await app.inject({
        method: "POST",
        url: `/api/v1/projects/${project.id}/agents`,
        headers: human("alice"),
        payload: { name }
      })
    ).json();
    const token = (
      await app.inject({
        method: "POST",
        url: `/api/v1/projects/${project.id}/agents/${agent.id}/credentials`,
        headers: human("alice")
      })
    ).json().token as string;
    return { id: agent.id as string, token };
  };
  const openLive = async (
    agent: { token: string },
    harness: string,
    accepts = false,
    mode = "headless"
  ) => {
    const session = (
      await asAgent(agent, "POST", "/sessions", {
        runtime: "test",
        integration: harness
      })
    ).json().session;
    const response = await asAgent(agent, "POST", "/live-sessions", {
      agent_session_id: session.id,
      harness,
      mode,
      label: `${harness} in repo`,
      accepts_agent_turns: accepts
    });
    assert.equal(response.statusCode, 201, response.body);
    return response.json().live_session as { id: string; status: string };
  };
  return { app, db, project, asAgent, asHuman, createAgent, openLive };
}

test("a person drives a live session: turn, activity, approval, interrupt", async () => {
  const { app, asAgent, asHuman, createAgent, openLive } = await setup();
  try {
    const claude = await createAgent("claude-code");
    const live = await openLive(claude, "claude-code");
    assert.equal(live.status, "idle");

    const listed = await asHuman("bob", "GET", "/live-sessions");
    assert.equal(listed.statusCode, 200, listed.body);
    assert.equal(listed.json().live_sessions[0].agent_name, "claude-code");

    // Members can watch but only owners and admins can drive.
    const denied = await asHuman(
      "bob",
      "POST",
      `/live-sessions/${live.id}/turns`,
      {
        prompt: "hi"
      }
    );
    assert.equal(denied.statusCode, 403);

    const queued = await asHuman(
      "alice",
      "POST",
      `/live-sessions/${live.id}/turns`,
      {
        prompt: "Run the tests"
      }
    );
    assert.equal(queued.statusCode, 201, queued.body);
    const turnId = queued.json().turn.id as string;
    assert.equal(queued.json().turn.origin.type, "human");

    const commands = await asAgent(
      claude,
      "GET",
      `/live-sessions/${live.id}/commands?timeout_ms=0`
    );
    assert.equal(commands.statusCode, 200, commands.body);
    assert.deepEqual(
      commands.json().turns.map((turn: { id: string }) => turn.id),
      [turnId]
    );

    const started = await asAgent(claude, "POST", `/turns/${turnId}/start`);
    assert.equal(started.json().turn.status, "running");
    const again = await asAgent(claude, "POST", `/turns/${turnId}/start`);
    assert.equal(again.statusCode, 409);

    const appended = await asAgent(claude, "POST", `/turns/${turnId}/events`, {
      events: [
        { kind: "text", text: "Running them now." },
        { kind: "tool_call", tool: "Bash", summary: "pnpm test" }
      ]
    });
    assert.equal(appended.statusCode, 200, appended.body);
    const events = await asHuman(
      "bob",
      "GET",
      `/live-sessions/${live.id}/turns/${turnId}/events?after=1`
    );
    assert.equal(events.statusCode, 200, events.body);
    assert.deepEqual(
      events
        .json()
        .events.map((event: { seq: number; tool?: string }) => [
          event.seq,
          event.tool
        ]),
      [[2, "Bash"]]
    );

    const approval = (
      await asAgent(claude, "POST", `/turns/${turnId}/approvals`, {
        request_id: "req-1",
        tool: "Bash",
        summary: "pnpm test"
      })
    ).json().approval;
    const detail = (
      await asHuman("alice", "GET", `/live-sessions/${live.id}`)
    ).json();
    assert.equal(detail.live_session.status, "running");
    assert.equal(detail.approvals[0].id, approval.id);
    const allowed = await asHuman(
      "alice",
      "POST",
      `/live-sessions/${live.id}/approvals/${approval.id}`,
      { decision: "allow" }
    );
    assert.equal(allowed.json().approval.status, "allowed");
    // The terminal lost the race.
    const late = await asAgent(
      claude,
      "POST",
      `/approvals/${approval.id}/resolve`,
      {
        decision: "deny"
      }
    );
    assert.equal(late.statusCode, 409);
    assert.equal(late.json().error.code, "LIVE_APPROVAL_RESOLVED");

    await asHuman(
      "alice",
      "POST",
      `/live-sessions/${live.id}/turns/${turnId}/interrupt`
    );
    const delivered = (
      await asAgent(
        claude,
        "GET",
        `/live-sessions/${live.id}/commands?timeout_ms=0`
      )
    ).json();
    assert.deepEqual(delivered.interrupts, [turnId]);
    assert.deepEqual(
      delivered.approvals.map((item: { id: string }) => item.id),
      [approval.id]
    );
    // Delivered once.
    const empty = (
      await asAgent(
        claude,
        "GET",
        `/live-sessions/${live.id}/commands?timeout_ms=0`
      )
    ).json();
    assert.deepEqual([empty.interrupts, empty.approvals], [[], []]);

    const finished = await asAgent(claude, "POST", `/turns/${turnId}/finish`, {
      status: "interrupted",
      result: "Stopped."
    });
    assert.equal(finished.json().turn.status, "interrupted");

    const local = await asAgent(
      claude,
      "POST",
      `/live-sessions/${live.id}/local-turns`,
      {
        prompt: "typed in the terminal"
      }
    );
    assert.equal(local.json().turn.status, "running");
    assert.equal(local.json().turn.origin.type, "local");

    const closed = await asAgent(
      claude,
      "POST",
      `/live-sessions/${live.id}/close`
    );
    assert.equal(closed.json().live_session.status, "closed");
    const afterClose = await asHuman(
      "alice",
      "POST",
      `/live-sessions/${live.id}/turns`,
      {
        prompt: "anyone there?"
      }
    );
    assert.equal(afterClose.json().error.code, "LIVE_SESSION_CLOSED");
  } finally {
    await app.close();
  }
});

test("a waiting wrapper wakes when a turn is queued", async () => {
  const { app, asAgent, asHuman, createAgent, openLive } = await setup();
  try {
    const claude = await createAgent("claude-code");
    const live = await openLive(claude, "claude-code");
    const poll = asAgent(
      claude,
      "GET",
      `/live-sessions/${live.id}/commands?timeout_ms=20000`
    );
    const startedAt = Date.now();
    setTimeout(() => {
      void asHuman("alice", "POST", `/live-sessions/${live.id}/turns`, {
        prompt: "wake up"
      });
    }, 100);
    const response = await poll;
    assert.equal(response.json().turns[0].prompt, "wake up");
    assert.ok(Date.now() - startedAt < 5000);
    // A turn already handed over still waits its turn without ending polls.
    const again = Date.now();
    const second = await asAgent(
      claude,
      "GET",
      `/live-sessions/${live.id}/commands?timeout_ms=400`
    );
    assert.ok(Date.now() - again >= 350, "the poll waited");
    assert.equal(second.json().turns[0].prompt, "wake up");
  } finally {
    await app.close();
  }
});

test("agents start turns on each other only when allowed, without loops", async () => {
  const { app, asAgent, createAgent, openLive } = await setup();
  try {
    const claude = await createAgent("claude-code");
    const codex = await createAgent("codex");
    const claudeLive = await openLive(claude, "claude-code", true);
    const codexLive = await openLive(codex, "codex");
    const header = (id: string) => ({ "x-orchestrat-live-session": id });

    const listed = (await asAgent(claude, "GET", "/live-sessions")).json();
    assert.equal(listed.live_sessions.length, 2);

    const refused = await asAgent(
      claude,
      "POST",
      `/live-sessions/${codexLive.id}/turns`,
      { prompt: "review this" },
      header(claudeLive.id)
    );
    assert.equal(refused.statusCode, 403);
    assert.equal(refused.json().error.code, "LIVE_TURNS_DISABLED");

    // The codex wrapper opts in.
    await asAgent(codex, "PATCH", `/live-sessions/${codexLive.id}`, {
      accepts_agent_turns: true
    });

    // Claude, inside a running turn, asks Codex.
    const claudeTurn = (
      await asAgent(
        claude,
        "POST",
        `/live-sessions/${claudeLive.id}/local-turns`,
        {
          prompt: "get a review from codex"
        }
      )
    ).json().turn;
    const asked = await asAgent(
      claude,
      "POST",
      `/live-sessions/${codexLive.id}/turns`,
      { prompt: "review this" },
      header(claudeLive.id)
    );
    assert.equal(asked.statusCode, 201, asked.body);
    const codexTurn = asked.json().turn;
    assert.equal(codexTurn.parent_turn_id, claudeTurn.id);
    assert.equal(codexTurn.depth, 1);
    assert.equal(codexTurn.origin.agent_id, claude.id);

    // Codex, running that turn, can't bounce work back to Claude.
    await asAgent(codex, "POST", `/turns/${codexTurn.id}/start`);
    const loop = await asAgent(
      codex,
      "POST",
      `/live-sessions/${claudeLive.id}/turns`,
      { prompt: "you do it" },
      header(codexLive.id)
    );
    assert.equal(loop.statusCode, 409);
    assert.equal(loop.json().error.code, "LIVE_TURN_CHAIN_LIMIT");

    // Another agent's live session can't be borrowed as the caller.
    const borrowed = await asAgent(
      codex,
      "POST",
      `/live-sessions/${codexLive.id}/turns`,
      { prompt: "x" },
      header(claudeLive.id)
    );
    assert.equal(borrowed.statusCode, 403);

    // The caller can wait for the result.
    const waiting = asAgent(
      claude,
      "GET",
      `/turns/${codexTurn.id}?wait_ms=10000`
    );
    setTimeout(() => {
      void asAgent(codex, "POST", `/turns/${codexTurn.id}/finish`, {
        status: "completed",
        result: "Looks good."
      });
    }, 100);
    const result = (await waiting).json().turn;
    assert.equal(result.status, "completed");
    assert.equal(result.result, "Looks good.");
  } finally {
    await app.close();
  }
});

test("wrapper routes belong to the agent that opened the session", async () => {
  const { app, asAgent, createAgent, openLive } = await setup();
  try {
    const claude = await createAgent("claude-code");
    const codex = await createAgent("codex");
    const live = await openLive(claude, "claude-code");
    const response = await asAgent(
      codex,
      "GET",
      `/live-sessions/${live.id}/commands?timeout_ms=0`
    );
    assert.equal(response.statusCode, 404);
    assert.equal(response.json().error.code, "LIVE_SESSION_NOT_FOUND");
  } finally {
    await app.close();
  }
});

test("the wrapper reports what its agent supports and turns carry options", async () => {
  const { app, asAgent, asHuman, createAgent, openLive } = await setup();
  try {
    const codex = await createAgent("codex");
    const live = await openLive(codex, "codex");
    const reported = await asAgent(
      codex,
      "PATCH",
      `/live-sessions/${live.id}`,
      {
        capabilities: {
          models: [{ id: "gpt-5", label: "GPT-5" }],
          model: "gpt-5",
          efforts: [
            { id: "low", label: "Low" },
            { id: "high", label: "High" }
          ],
          effort: "high",
          commands: [{ name: "review", description: "Review", kind: "skill" }],
          files: ["src/app.ts"]
        }
      }
    );
    assert.equal(reported.statusCode, 200, reported.body);

    // The list leaves the file index out; the session's own page has it.
    const listed = (await asHuman("alice", "GET", "/live-sessions")).json();
    assert.deepEqual(listed.live_sessions[0].capabilities.files, []);
    const detail = (
      await asHuman("alice", "GET", `/live-sessions/${live.id}`)
    ).json();
    assert.equal(detail.live_session.capabilities.effort, "high");
    assert.deepEqual(detail.live_session.capabilities.files, ["src/app.ts"]);
    assert.deepEqual(detail.live_session.capabilities.speeds, []);

    const queued = await asHuman(
      "alice",
      "POST",
      `/live-sessions/${live.id}/turns`,
      {
        prompt: "Review this",
        options: {
          effort: "low",
          attachments: [{ type: "skill", name: "review" }]
        }
      }
    );
    assert.equal(queued.statusCode, 201, queued.body);
    const commands = (
      await asAgent(
        codex,
        "GET",
        `/live-sessions/${live.id}/commands?timeout_ms=0`
      )
    ).json();
    assert.deepEqual(commands.turns[0].options, {
      effort: "low",
      attachments: [{ type: "skill", name: "review" }]
    });
  } finally {
    await app.close();
  }
});

test("usage adds up by model and agent, and the latest limits show", async () => {
  const { app, asAgent, asHuman, createAgent, openLive } = await setup();
  try {
    const claude = await createAgent("claude-code");
    const live = await openLive(claude, "claude-code");
    const finishTurn = async (usage: Record<string, unknown>) => {
      const turn = (
        await asAgent(claude, "POST", `/live-sessions/${live.id}/local-turns`, {
          prompt: "hi"
        })
      ).json().turn;
      const done = await asAgent(claude, "POST", `/turns/${turn.id}/finish`, {
        status: "completed",
        result: "ok",
        usage
      });
      assert.equal(done.statusCode, 200, done.body);
    };
    await finishTurn({
      input_tokens: 10,
      output_tokens: 5,
      cost_usd: 0.5,
      models: {
        opus: { input_tokens: 8, output_tokens: 4, cost_usd: 0.4 },
        haiku: { input_tokens: 2, output_tokens: 1, cost_usd: 0.1 }
      }
    });
    await finishTurn({ model: "opus", input_tokens: 1, cost_usd: 0.25 });
    const reported = await asAgent(
      claude,
      "PATCH",
      `/live-sessions/${live.id}`,
      {
        usage: {
          limits: [
            {
              id: "five_hour",
              label: "5-hour limit",
              used_percent: 42,
              resets_at: "2026-12-02T05:00:00.000Z"
            }
          ],
          context_tokens: 30_000,
          context_window: 200_000
        }
      }
    );
    assert.equal(reported.statusCode, 200, reported.body);
    assert.equal(reported.json().live_session.usage.limits[0].status, "ok");

    const usage = await asHuman("bob", "GET", "/live-usage?days=7");
    assert.equal(usage.statusCode, 200, usage.body);
    const body = usage.json();
    assert.equal(body.totals.turns, 2);
    assert.equal(body.totals.input_tokens, 11);
    assert.equal(body.totals.cost_usd, 0.75);
    assert.deepEqual(
      body.models.map((row: { model: string; cost_usd: number }) => [
        row.model,
        row.cost_usd
      ]),
      [
        ["opus", 0.65],
        ["haiku", 0.1]
      ]
    );
    assert.equal(body.agents[0].agent_name, "claude-code");
    assert.equal(body.days.length, 1);
    assert.equal(body.limits[0].usage.limits[0].used_percent, 42);
    assert.equal(body.limits[0].usage.context_window, 200_000);
  } finally {
    await app.close();
  }
});

test("other agents and desktop app sessions: any harness, and watch sessions take no turns", async () => {
  const { app, asHuman, createAgent, openLive } = await setup();
  try {
    const agent = await createAgent("gemini");
    const gemini = await openLive(agent, "gemini");
    const sent = await asHuman(
      "alice",
      "POST",
      `/live-sessions/${gemini.id}/turns`,
      {
        prompt: "hello"
      }
    );
    assert.equal(sent.statusCode, 201, sent.body);

    const desktop = await openLive(agent, "claude-code", true, "watch");
    const detail = (
      await asHuman("alice", "GET", `/live-sessions/${desktop.id}`)
    ).json();
    assert.equal(detail.live_session.mode, "watch");
    // Asked for, but a watched session never takes agent turns.
    assert.equal(detail.live_session.accepts_agent_turns, false);
    const refused = await asHuman(
      "alice",
      "POST",
      `/live-sessions/${desktop.id}/turns`,
      {
        prompt: "hello"
      }
    );
    assert.equal(refused.statusCode, 409);
    assert.equal(refused.json().error.code, "LIVE_SESSION_WATCH_ONLY");
    const toggled = await asHuman(
      "alice",
      "PATCH",
      `/live-sessions/${desktop.id}`,
      {
        accepts_agent_turns: true
      }
    );
    assert.equal(toggled.statusCode, 409);
  } finally {
    await app.close();
  }
});

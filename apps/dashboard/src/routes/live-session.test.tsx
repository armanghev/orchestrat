import { screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { http, HttpResponse } from "msw";
import { describe, expect, it, vi } from "vitest";
import type {
  LiveApproval,
  LiveEvent,
  LiveSession,
  LiveTurn
} from "@orchestrat/protocol";
import { FakeAuthClient } from "@/test/fake-auth-client";
import { handlers } from "@/test/handlers";
import { renderDashboardRoute } from "@/test/render";

const apiUrl = "http://localhost:8801/api/v1";
const projectId = "00000000-0000-4000-8000-000000000003";
const liveId = "00000000-0000-4000-8000-000000000031";
const turnId = "00000000-0000-4000-8000-000000000032";
const approvalId = "00000000-0000-4000-8000-000000000033";
const agentId = "00000000-0000-4000-8000-000000000034";
const timestamp = "2026-12-01T00:00:00.000Z";

class Auth extends FakeAuthClient {}

function platform() {
  return {
    kind: "web" as const,
    preferences: {
      load: vi.fn(async () => null),
      save: vi.fn(async () => undefined)
    },
    openExternal: vi.fn(async () => undefined),
    onAuthCallback: vi.fn(async () => () => undefined)
  };
}

const session: LiveSession = {
  id: liveId,
  project_id: projectId,
  agent_id: agentId,
  agent_name: "claude-main",
  agent_session_id: "00000000-0000-4000-8000-000000000035",
  branch_id: "00000000-0000-4000-8000-000000000036",
  harness: "claude-code",
  mode: "headless",
  label: "orchestrat",
  status: "running",
  accepts_agent_turns: false,
  external_session_id: null,
  current_turn_id: turnId,
  capabilities: {
    models: [
      { id: "default", label: "Opus" },
      { id: "haiku", label: "Haiku" }
    ],
    model: "default",
    efforts: [
      { id: "low", label: "Low" },
      { id: "high", label: "High" }
    ],
    effort: "high",
    speeds: [],
    speed: null,
    commands: [
      { name: "review", description: "Review the diff", kind: "command" },
      { name: "explorer", description: "Explores code", kind: "agent" }
    ],
    files: ["README.md", "src/app.test.ts"]
  },
  usage: {
    limits: [
      {
        id: "five_hour",
        label: "5-hour limit",
        used_percent: 42,
        resets_at: null,
        status: "ok"
      }
    ],
    context_tokens: 50_000,
    context_window: 200_000,
    plan: "Max",
    updated_at: timestamp
  },
  queued_turns: 0,
  last_seen_at: timestamp,
  created_at: timestamp,
  closed_at: null
};

const turn: LiveTurn = {
  id: turnId,
  project_id: projectId,
  live_session_id: liveId,
  prompt: "Fix the failing test",
  options: null,
  origin: {
    type: "local",
    user_id: null,
    agent_id: null,
    live_session_id: null
  },
  parent_turn_id: null,
  depth: 0,
  status: "running",
  result: null,
  error: null,
  usage: null,
  interrupt_requested: false,
  created_at: timestamp,
  started_at: timestamp,
  completed_at: null
};

const approval: LiveApproval = {
  id: approvalId,
  live_session_id: liveId,
  turn_id: turnId,
  tool: "Bash",
  summary: "pnpm test",
  status: "pending",
  decided_by: null,
  decided_by_user_id: null,
  note: null,
  request_id: "req-1",
  created_at: timestamp,
  decided_at: null
};

const events: LiveEvent[] = [
  {
    turn_id: turnId,
    seq: 1,
    created_at: timestamp,
    kind: "text",
    text: "Looking at the test now."
  },
  {
    turn_id: turnId,
    seq: 2,
    created_at: timestamp,
    kind: "tool_call",
    tool: "Read",
    summary: "src/app.test.ts"
  }
];

describe("live session page", () => {
  it("shows a turn's activity, answers an approval and sends a message", async () => {
    const decisions: unknown[] = [];
    const prompts: unknown[] = [];
    const path = `${apiUrl}/projects/:projectId/live-sessions/:liveSessionId`;
    await renderDashboardRoute({
      path: `/projects/${projectId}/live/${liveId}`,
      auth: new Auth({ status: "signedIn", identityKey: "user" }),
      platform: platform(),
      handlers: [
        http.get(path, () =>
          HttpResponse.json({
            live_session: session,
            turns: [turn],
            approvals: decisions.length ? [] : [approval]
          })
        ),
        http.get(`${path}/turns/:turnId/events`, ({ request }) => {
          const after = Number(new URL(request.url).searchParams.get("after"));
          const page = events.filter((event) => event.seq > after);
          return HttpResponse.json({
            events: page,
            next_after: page.at(-1)?.seq ?? after
          });
        }),
        http.post(`${path}/approvals/:approvalId`, async ({ request }) => {
          decisions.push(await request.json());
          return HttpResponse.json({
            approval: { ...approval, status: "allowed", decided_by: "human" }
          });
        }),
        http.post(`${path}/turns`, async ({ request }) => {
          prompts.push(await request.json());
          return HttpResponse.json(
            {
              turn: {
                ...turn,
                id: "00000000-0000-4000-8000-000000000037",
                status: "queued",
                prompt: "Then run lint"
              }
            },
            { status: 201 }
          );
        }),
        ...handlers
      ]
    });

    expect(
      await screen.findByText("Looking at the test now.")
    ).toBeInTheDocument();
    expect(screen.getByText(/src\/app\.test\.ts/)).toBeInTheDocument();
    expect(screen.getByText("Typed in the terminal")).toBeInTheDocument();

    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: "Usage" }));
    expect(await screen.findByText("5-hour limit")).toBeInTheDocument();
    expect(screen.getByText("50k of 200k")).toBeInTheDocument();
    await user.keyboard("{Escape}");
    await user.click(await screen.findByRole("button", { name: "Allow" }));
    await waitFor(() => expect(decisions).toEqual([{ decision: "allow" }]));
    await waitFor(() =>
      expect(screen.queryByRole("button", { name: "Allow" })).toBeNull()
    );

    await user.type(
      screen.getByRole("combobox", { name: "Message claude-main" }),
      "Then run lint"
    );
    await user.click(screen.getByRole("button", { name: "Send" }));
    await waitFor(() => expect(prompts).toEqual([{ prompt: "Then run lint" }]));

    // Enter sends; Shift+Enter adds a line.
    const box = screen.getByRole("combobox", { name: "Message claude-main" });
    await waitFor(() => expect(box).toHaveValue(""));
    await user.type(box, "One{Shift>}{Enter}{/Shift}Two{Enter}");
    await waitFor(() =>
      expect(prompts).toEqual([
        { prompt: "Then run lint" },
        { prompt: "One\nTwo" }
      ])
    );

    // Pick a model, then attach a command and a file from the / and @ menus.
    await user.click(screen.getByRole("button", { name: "Model: Opus" }));
    await user.click(
      await screen.findByRole("menuitemradio", { name: /Haiku/ })
    );
    await waitFor(() => expect(box).toHaveValue(""));
    await user.type(box, "/rev");
    expect(
      await screen.findByRole("option", { name: /\/review/ })
    ).toBeInTheDocument();
    await user.keyboard("{Enter}");
    await user.type(box, "Look at @app");
    await user.click(
      await screen.findByRole("option", { name: /src\/app\.test\.ts/ })
    );
    expect(
      screen.getByRole("button", { name: "Remove /review" })
    ).toBeInTheDocument();
    await user.type(box, "{Enter}");
    await waitFor(() =>
      expect(prompts.at(-1)).toEqual({
        prompt: "Look at",
        options: {
          model: "haiku",
          attachments: [
            { type: "command", name: "review" },
            { type: "file", name: "src/app.test.ts" }
          ]
        }
      })
    );
  });

  it("adds up usage by model and shows each agent's limits", async () => {
    await renderDashboardRoute({
      path: `/projects/${projectId}/live`,
      auth: new Auth({ status: "signedIn", identityKey: "user" }),
      platform: platform(),
      handlers: [
        http.get(`${apiUrl}/projects/:projectId/live-sessions`, () =>
          HttpResponse.json({ live_sessions: [session] })
        ),
        http.get(`${apiUrl}/projects/:projectId/live-usage`, () =>
          HttpResponse.json({
            since: "2026-11-01T00:00:00.000Z",
            totals: {
              turns: 3,
              input_tokens: 1000,
              output_tokens: 500,
              cache_read_input_tokens: 10_000,
              cache_creation_input_tokens: 0,
              cost_usd: 1.25
            },
            days: [],
            models: [
              {
                model: "claude-opus",
                harness: "claude-code",
                turns: 3,
                input_tokens: 1000,
                output_tokens: 500,
                cache_read_input_tokens: 10_000,
                cache_creation_input_tokens: 0,
                cost_usd: 1.25
              }
            ],
            agents: [],
            limits: [
              {
                live_session_id: liveId,
                agent_id: agentId,
                agent_name: "claude-main",
                harness: "claude-code",
                usage: session.usage
              }
            ]
          })
        ),
        ...handlers
      ]
    });
    const user = userEvent.setup();
    await user.click(await screen.findByRole("tab", { name: "Usage" }));
    expect((await screen.findAllByText("$1.25")).length).toBe(2);
    expect(screen.getAllByText("12k").length).toBeGreaterThan(0);
    expect(screen.getByText("claude-opus")).toBeInTheDocument();
    expect(screen.getByText("5-hour limit")).toBeInTheDocument();
  });
});

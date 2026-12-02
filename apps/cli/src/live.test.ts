import assert from "node:assert/strict";
import type { ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { createInterface } from "node:readline";
import { PassThrough } from "node:stream";
import test from "node:test";
import type {
  LiveEventInput,
  LiveSession,
  LiveTurn
} from "@orchestrat/protocol";
import { AgentApiError } from "@orchestrat/sdk";
import { claudeArgs, ClaudeDriver } from "./live/claude-driver.js";
import { CodexDriver } from "./live/codex-driver.js";
import { codexConfigArgs, parseLiveArgs, walkFiles } from "./live/command.js";
import {
  promptWithMentions,
  type AgentDriver,
  type ApprovalRequest,
  type TurnHandlers,
  type TurnOutcome
} from "./live/driver.js";
import { agentTurnPrompt, LiveRunner } from "./live/runner.js";
import type { LiveTerminal } from "./live/terminal.js";
import {
  codexTrustArgs,
  nativeArgs,
  NativeSession,
  runLiveHook
} from "./live/tui.js";

type Json = Record<string, any>;

// A fake agent process: `script` sees each JSON line written to stdin and
// writes JSON lines back.
function fakeProcess(
  script: (message: Json, reply: (out: Json) => void) => void
) {
  const child = new EventEmitter() as ChildProcess & EventEmitter;
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  Object.assign(child, {
    stdin,
    stdout,
    stderr,
    kill: () => {
      child.emit("exit", null, "SIGTERM");
      return true;
    }
  });
  const reply = (out: Json) => stdout.write(`${JSON.stringify(out)}\n`);
  createInterface({ input: stdin }).on("line", (line) =>
    script(JSON.parse(line) as Json, reply)
  );
  stdin.on("finish", () => child.emit("exit", 0, null));
  return child;
}

const collect = (
  approve: "allow" | "deny" = "allow"
): TurnHandlers & {
  events: LiveEventInput[];
  approvals: ApprovalRequest[];
} => {
  const events: LiveEventInput[] = [];
  const approvals: ApprovalRequest[] = [];
  return {
    events,
    approvals,
    onEvent: (event) => events.push(event),
    onApproval: async (request) => {
      approvals.push(request);
      return { decision: approve };
    }
  };
};

test("parseLiveArgs reads the wrapper's own flags and passes the rest through", () => {
  assert.deepEqual(
    parseLiveArgs([
      "claude",
      "--tui",
      "--resume",
      "abc-1",
      "--",
      "--model",
      "x"
    ]),
    {
      harness: "claude-code",
      tui: true,
      acceptAgentTurns: false,
      resume: "abc-1",
      extraArgs: ["--model", "x"]
    }
  );
  assert.equal(
    parseLiveArgs(["codex", "--accept-agent-turns"]).acceptAgentTurns,
    true
  );
  assert.throws(() => parseLiveArgs(["claude", "--resume", "--evil"]));
  assert.throws(() => parseLiveArgs(["cursor"]));
});

test("claude runs headless with stream-json and never bypasses permissions", () => {
  const args = claudeArgs({ resume: "s1", extraArgs: [] });
  assert.ok(args.includes("stream-json"));
  assert.deepEqual(
    args.slice(
      args.indexOf("--permission-prompt-tool"),
      args.indexOf("--permission-prompt-tool") + 2
    ),
    ["--permission-prompt-tool", "stdio"]
  );
  assert.ok(!args.some((arg) => /dangerously|bypass/i.test(arg)));
});

test("the Claude driver turns stream-json into events, approvals and an outcome", async () => {
  const seen: Json[] = [];
  const child = fakeProcess((message, reply) => {
    seen.push(message);
    if (
      message.type === "control_request" &&
      ["initialize", "get_settings"].includes(message.request.subtype)
    )
      reply({
        type: "control_response",
        response: {
          subtype: "success",
          request_id: message.request_id,
          response: {}
        }
      });
    if (message.type === "user") {
      reply({ type: "system", subtype: "init", session_id: "sess-1" });
      reply({
        type: "assistant",
        session_id: "sess-1",
        parent_tool_use_id: null,
        message: {
          content: [
            { type: "text", text: "Running tests." },
            {
              type: "tool_use",
              id: "t1",
              name: "Bash",
              input: { command: "pnpm test" }
            }
          ]
        }
      });
      reply({
        type: "control_request",
        request_id: "perm-1",
        request: {
          subtype: "can_use_tool",
          tool_name: "Bash",
          input: { command: "pnpm test" },
          tool_use_id: "t1"
        }
      });
    }
    if (
      message.type === "control_response" &&
      message.response.request_id === "perm-1"
    ) {
      reply({
        type: "user",
        parent_tool_use_id: null,
        message: {
          content: [
            {
              type: "tool_result",
              tool_use_id: "t1",
              content: "1 failing",
              is_error: true
            }
          ]
        }
      });
      reply({
        type: "result",
        subtype: "success",
        result: "One test fails.",
        total_cost_usd: 0.01,
        usage: { input_tokens: 3, output_tokens: 4 }
      });
    }
  });
  const driver = new ClaudeDriver({ cwd: "/tmp", env: {}, spawn: () => child });
  await driver.start();
  const handlers = collect();
  const outcome = await driver.runTurn("run the tests", handlers);
  assert.equal(outcome.status, "completed");
  assert.equal(outcome.result, "One test fails.");
  assert.equal(outcome.usage?.cost_usd, 0.01);
  assert.equal(driver.externalSessionId(), "sess-1");
  assert.deepEqual(
    handlers.events.map((event) => [event.kind, event.tool ?? event.text]),
    [
      ["text", "Running tests."],
      ["tool_call", "Bash"],
      ["tool_result", "1 failing"]
    ]
  );
  assert.deepEqual(handlers.approvals, [
    { requestId: "t1", tool: "Bash", summary: "pnpm test" }
  ]);
  const answer = seen.find((message) => message.type === "control_response");
  assert.equal(answer?.response.response.behavior, "allow");
  assert.deepEqual(answer?.response.response.updatedInput, {
    command: "pnpm test"
  });
});

test("the Claude driver reports an interrupted turn", async () => {
  const child = fakeProcess((message, reply) => {
    if (
      message.type === "control_request" &&
      ["initialize", "get_settings"].includes(message.request.subtype)
    )
      reply({
        type: "control_response",
        response: {
          subtype: "success",
          request_id: message.request_id,
          response: {}
        }
      });
    if (
      message.type === "control_request" &&
      message.request.subtype === "interrupt"
    ) {
      reply({
        type: "control_response",
        response: {
          subtype: "success",
          request_id: message.request_id,
          response: {}
        }
      });
      reply({ type: "result", subtype: "error_during_execution", usage: {} });
    }
  });
  const driver = new ClaudeDriver({ cwd: "/tmp", env: {}, spawn: () => child });
  await driver.start();
  const running = driver.runTurn("long task", collect());
  driver.interrupt();
  assert.equal((await running).status, "interrupted");
});

test("the Codex driver speaks app-server JSON-RPC and answers approvals", async () => {
  const responses: Json[] = [];
  const child = fakeProcess((message, reply) => {
    if (message.method === "initialize") reply({ id: message.id, result: {} });
    if (message.method === "thread/start")
      reply({ id: message.id, result: { thread: { id: "thread-1" } } });
    if (message.method === "turn/start") {
      assert.deepEqual(message.params.input, [
        { type: "text", text: "fix it", text_elements: [] }
      ]);
      reply({
        id: message.id,
        result: { turn: { id: "turn-1", status: "inProgress" } }
      });
      reply({
        method: "item/started",
        params: {
          turnId: "turn-1",
          item: { type: "commandExecution", id: "c1", command: "npm test" }
        }
      });
      reply({
        id: 99,
        method: "item/commandExecution/requestApproval",
        params: { turnId: "turn-1", itemId: "c1", command: "npm test" }
      });
    }
    if (message.id === 99) {
      responses.push(message);
      reply({
        method: "item/completed",
        params: {
          turnId: "turn-1",
          item: {
            type: "commandExecution",
            id: "c1",
            status: "declined",
            aggregatedOutput: null,
            exitCode: null
          }
        }
      });
      reply({
        method: "item/completed",
        params: {
          turnId: "turn-1",
          item: { type: "agentMessage", id: "m1", text: "Fixed." }
        }
      });
      reply({
        method: "turn/completed",
        params: {
          threadId: "thread-1",
          turn: { id: "turn-1", status: "completed", error: null }
        }
      });
    }
  });
  const driver = new CodexDriver({ cwd: "/tmp", env: {}, spawn: () => child });
  await driver.start();
  assert.equal(driver.externalSessionId(), "thread-1");
  const handlers = collect("deny");
  const outcome = await driver.runTurn("fix it", handlers);
  assert.deepEqual(outcome, { status: "completed", result: "Fixed." });
  assert.deepEqual(responses[0]?.result, { decision: "decline" });
  assert.deepEqual(
    handlers.events.map((event) => [event.kind, event.summary ?? event.text]),
    [
      ["tool_call", "npm test"],
      ["tool_result", "Declined"],
      ["text", "Fixed."]
    ]
  );
  assert.equal(handlers.events[1]?.is_error, true);
});

test("outside git, @ mentions come from a walk that skips hidden and dependency folders", async () => {
  const { mkdtemp, mkdir, writeFile } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const root = await mkdtemp(`${tmpdir()}/walk-`);
  await mkdir(`${root}/src`);
  await mkdir(`${root}/node_modules/x`, { recursive: true });
  await mkdir(`${root}/.git`);
  await writeFile(`${root}/README.md`, "");
  await writeFile(`${root}/src/app.ts`, "");
  await writeFile(`${root}/node_modules/x/index.js`, "");
  await writeFile(`${root}/.git/HEAD`, "");
  assert.deepEqual((await walkFiles(root)).sort(), ["README.md", "src/app.ts"]);
});

test("attachments become the mentions Claude Code reads", () => {
  assert.equal(promptWithMentions("hi", undefined), "hi");
  assert.equal(
    promptWithMentions("check this", [
      { type: "skill", name: "review" },
      { type: "file", name: "src/app.ts" },
      { type: "agent", name: "explorer" },
      { type: "command", name: "simplify" }
    ]),
    "/review check this @src/app.ts @agent-explorer Also use /simplify."
  );
});

test("the Claude driver reports its models and switches model and effort", async () => {
  const controls: Json[] = [];
  let content = "";
  const child = fakeProcess((message, reply) => {
    const answer = (response: Json) =>
      reply({
        type: "control_response",
        response: {
          subtype: "success",
          request_id: message.request_id,
          response
        }
      });
    if (message.type === "control_request") {
      controls.push(message.request);
      if (message.request.subtype === "initialize")
        return answer({
          models: [
            {
              value: "default",
              displayName: "Default",
              supportedEffortLevels: ["low", "high", "xhigh"]
            },
            { value: "haiku", displayName: "Haiku" }
          ],
          commands: [{ name: "review", description: "Review a PR" }],
          agents: [{ name: "explorer", description: "Explores" }]
        });
      if (message.request.subtype === "get_settings")
        return answer({ applied: { model: "default", effort: "high" } });
      return answer({});
    }
    if (message.type === "user") {
      content = message.message.content;
      reply({
        type: "result",
        subtype: "success",
        result: "ok",
        session_id: "s"
      });
    }
  });
  const driver = new ClaudeDriver({ cwd: "/tmp", env: {}, spawn: () => child });
  await driver.start();
  const capabilities = await driver.capabilities();
  assert.equal(capabilities.model, "default");
  assert.equal(capabilities.effort, "high");
  assert.deepEqual(
    capabilities.efforts.map((effort) => effort.label),
    ["Low", "High", "Extra high"]
  );
  assert.deepEqual(
    capabilities.commands.map((command) => [command.kind, command.name]),
    [
      ["command", "review"],
      ["agent", "explorer"]
    ]
  );
  const handlers = collect();
  await driver.runTurn("go", handlers, {
    model: "haiku",
    effort: "low",
    attachments: [{ type: "command", name: "review" }]
  });
  assert.deepEqual(controls.slice(2), [
    { subtype: "set_model", model: "haiku" },
    { subtype: "apply_flag_settings", settings: { effortLevel: "low" } }
  ]);
  assert.equal(content, "/review go");
  assert.equal(handlers.events[0]?.text, "Using model Haiku, effort low");
  assert.equal((await driver.capabilities()).model, "haiku");
  // The same settings again change nothing.
  await driver.runTurn("again", collect(), { model: "haiku", effort: "low" });
  assert.equal(controls.length, 4);
});

test("the Claude driver reports limits, context and usage by model", async () => {
  const child = fakeProcess((message, reply) => {
    if (message.type === "control_request")
      return reply({
        type: "control_response",
        response: {
          subtype: "success",
          request_id: message.request_id,
          response:
            message.request.subtype === "initialize"
              ? { account: { subscriptionType: "Max" } }
              : {}
        }
      });
    if (message.type === "user") {
      reply({
        type: "rate_limit_event",
        rate_limit_info: {
          status: "allowed",
          unifiedWindows: {
            five_hour: {
              utilization: 0.85,
              resetsAt: 1796763600,
              status: "allowed"
            },
            seven_day: { utilization: 0.02, status: "allowed" }
          }
        }
      });
      reply({
        type: "result",
        subtype: "success",
        result: "ok",
        total_cost_usd: 0.3,
        usage: {
          input_tokens: 5,
          output_tokens: 7,
          cache_read_input_tokens: 100,
          cache_creation_input_tokens: 20,
          iterations: [
            {
              input_tokens: 5,
              output_tokens: 7,
              cache_read_input_tokens: 100,
              cache_creation_input_tokens: 20
            }
          ]
        },
        modelUsage: {
          "claude-opus": {
            inputTokens: 4,
            outputTokens: 6,
            costUSD: 0.25,
            contextWindow: 200000
          },
          "claude-haiku": { inputTokens: 1, outputTokens: 1, costUSD: 0.05 }
        }
      });
    }
  });
  const driver = new ClaudeDriver({ cwd: "/tmp", env: {}, spawn: () => child });
  await driver.start();
  assert.equal(driver.usage(), undefined);
  const outcome = await driver.runTurn("go", collect());
  assert.equal(outcome.usage?.model, "claude-opus");
  assert.equal(outcome.usage?.cache_creation_input_tokens, 20);
  assert.deepEqual(Object.keys(outcome.usage?.models as Json), [
    "claude-opus",
    "claude-haiku"
  ]);
  assert.deepEqual(driver.usage(), {
    limits: [
      {
        id: "five_hour",
        label: "5-hour limit",
        used_percent: 85,
        resets_at: new Date(1796763600 * 1000).toISOString(),
        status: "warning"
      },
      {
        id: "seven_day",
        label: "Weekly limit",
        used_percent: 2,
        resets_at: null,
        status: "ok"
      }
    ],
    context_tokens: 132,
    context_window: 200000,
    plan: "Max"
  });
});

test("the Codex driver counts each turn's own tokens and reads plan limits", async () => {
  let turns = 0;
  const child = fakeProcess((message, reply) => {
    if (message.method === "initialize") reply({ id: message.id, result: {} });
    if (message.method === "thread/start")
      reply({
        id: message.id,
        result: { thread: { id: "thread-1" }, model: "gpt-a" }
      });
    if (message.method === "account/rateLimits/read")
      reply({
        id: message.id,
        result: {
          rateLimits: {
            limitId: "codex",
            planType: "pro",
            primary: { usedPercent: 30, windowDurationMins: 300 },
            secondary: { usedPercent: 90, windowDurationMins: 10080 }
          }
        }
      });
    if (message.method === "turn/start") {
      turns += 1;
      const id = `t${turns}`;
      reply({ id: message.id, result: { turn: { id } } });
      const total = turns === 1 ? 100 : 160;
      reply({
        method: "thread/tokenUsage/updated",
        params: {
          threadId: "thread-1",
          turnId: id,
          tokenUsage: {
            total: {
              inputTokens: total,
              cachedInputTokens: total / 2,
              outputTokens: 10 * turns,
              reasoningOutputTokens: 0,
              totalTokens: total + 10 * turns
            },
            last: { inputTokens: total, outputTokens: 10, totalTokens: 0 },
            modelContextWindow: 1000
          }
        }
      });
      reply({
        method: "turn/completed",
        params: { turn: { id, status: "completed", error: null } }
      });
    }
  });
  const driver = new CodexDriver({ cwd: "/tmp", env: {}, spawn: () => child });
  await driver.start();
  await new Promise((resolve) => setTimeout(resolve, 10));
  const first = await driver.runTurn("one", collect());
  assert.equal(first.usage?.input_tokens, 50);
  assert.equal(first.usage?.cache_read_input_tokens, 50);
  const second = await driver.runTurn("two", collect());
  assert.equal(second.usage?.input_tokens, 30);
  assert.equal(second.usage?.output_tokens, 10);
  assert.deepEqual(Object.keys(second.usage?.models as Json), ["gpt-a"]);
  const usage = driver.usage()!;
  assert.deepEqual(
    usage.limits.map((limit) => [
      limit.label,
      limit.used_percent,
      limit.status
    ]),
    [
      ["5-hour limit", 30, "ok"],
      ["Weekly limit", 90, "warning"]
    ]
  );
  assert.equal(usage.plan, "pro");
  assert.equal(usage.context_tokens, 170);
  assert.equal(usage.context_window, 1000);
});

test("the Codex driver lists models and skills and sends turn overrides", async () => {
  let started: Json | undefined;
  const child = fakeProcess((message, reply) => {
    if (message.method === "initialize") reply({ id: message.id, result: {} });
    if (message.method === "thread/start")
      reply({
        id: message.id,
        result: {
          thread: { id: "thread-1" },
          model: "gpt-a",
          reasoningEffort: null,
          serviceTier: null
        }
      });
    if (message.method === "model/list")
      reply({
        id: message.id,
        result: {
          data: [
            {
              id: "gpt-a",
              displayName: "GPT A",
              supportedReasoningEfforts: [
                { reasoningEffort: "low", description: "Quick" },
                { reasoningEffort: "high", description: "Deep" }
              ],
              defaultReasoningEffort: "low",
              serviceTiers: [{ id: "priority", name: "Fast" }]
            },
            { id: "gpt-hidden", hidden: true }
          ]
        }
      });
    if (message.method === "skills/list")
      reply({
        id: message.id,
        result: {
          data: [
            {
              cwd: "/tmp",
              skills: [
                { name: "lint", description: "Lint", path: "/s/lint/SKILL.md" },
                { name: "off", path: "/s/off/SKILL.md", enabled: false }
              ]
            }
          ]
        }
      });
    if (message.method === "turn/start") {
      started = message.params;
      reply({ id: message.id, result: { turn: { id: "t1" } } });
      reply({
        method: "turn/completed",
        params: { turn: { id: "t1", status: "completed", error: null } }
      });
    }
  });
  const driver = new CodexDriver({ cwd: "/tmp", env: {}, spawn: () => child });
  await driver.start();
  const capabilities = await driver.capabilities();
  assert.deepEqual(capabilities.models, [{ id: "gpt-a", label: "GPT A" }]);
  assert.equal(capabilities.effort, "low");
  assert.deepEqual(
    capabilities.speeds.map((speed) => speed.id),
    ["default", "priority"]
  );
  assert.equal(capabilities.speed, "default");
  assert.deepEqual(capabilities.commands, [
    {
      name: "lint",
      description: "Lint",
      kind: "skill",
      path: "/s/lint/SKILL.md"
    }
  ]);
  await driver.runTurn("go", collect(), {
    effort: "high",
    speed: "priority",
    attachments: [
      { type: "skill", name: "lint", path: "/s/lint/SKILL.md" },
      { type: "file", name: "src/app.ts" }
    ]
  });
  assert.deepEqual(started, {
    threadId: "thread-1",
    input: [
      { type: "text", text: "go", text_elements: [] },
      { type: "skill", name: "lint", path: "/s/lint/SKILL.md" },
      { type: "mention", name: "app.ts", path: "src/app.ts" }
    ],
    effort: "high",
    serviceTier: "priority"
  });
  const after = await driver.capabilities();
  assert.equal(after.effort, "high");
  assert.equal(after.speed, "priority");
});

// ---------------------------------------------------------------- runner

const liveSession = (overrides: Partial<LiveSession> = {}): LiveSession => ({
  id: randomUUID(),
  project_id: randomUUID(),
  agent_id: randomUUID(),
  agent_name: "claude-code",
  agent_session_id: randomUUID(),
  branch_id: randomUUID(),
  harness: "claude-code",
  mode: "headless",
  label: "repo",
  status: "idle",
  accepts_agent_turns: false,
  external_session_id: null,
  current_turn_id: null,
  capabilities: null,
  usage: null,
  queued_turns: 0,
  last_seen_at: new Date().toISOString(),
  created_at: new Date().toISOString(),
  closed_at: null,
  ...overrides
});
const turn = (overrides: Partial<LiveTurn> = {}): LiveTurn => ({
  id: randomUUID(),
  project_id: randomUUID(),
  live_session_id: randomUUID(),
  prompt: "hello",
  options: null,
  origin: {
    type: "human",
    user_id: randomUUID(),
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
  created_at: new Date().toISOString(),
  started_at: null,
  completed_at: null,
  ...overrides
});

class FakeTerminal implements LiveTerminal {
  lines: string[] = [];
  private line?: (line: string) => void;
  private closeListener?: () => void;
  print(text: string) {
    this.lines.push(text);
  }
  heading(title: string) {
    this.lines.push(`# ${title}`);
  }
  event(event: LiveEventInput) {
    this.lines.push(`${event.kind}:${event.text ?? event.tool ?? ""}`);
  }
  approval(request: ApprovalRequest) {
    this.lines.push(`? ${request.tool}`);
  }
  outcome(outcome: TurnOutcome) {
    this.lines.push(`= ${outcome.status}`);
  }
  onLine(listener: (line: string) => void) {
    this.line = listener;
  }
  onInterrupt() {}
  onClose(listener: () => void) {
    this.closeListener = listener;
  }
  close() {}
  type(text: string) {
    this.line?.(text);
  }
  end() {
    this.closeListener?.();
  }
}

class FakeDriver implements AgentDriver {
  readonly harness = "claude-code" as const;
  prompts: string[] = [];
  options: unknown[] = [];
  interrupted = 0;
  constructor(
    private readonly behaviour: (
      prompt: string,
      handlers: TurnHandlers
    ) => Promise<TurnOutcome>
  ) {}
  start() {
    return Promise.resolve();
  }
  capabilities() {
    return Promise.resolve({
      models: [{ id: "opus", label: "Opus" }],
      model: "opus",
      efforts: [],
      effort: null,
      speeds: [],
      speed: null,
      commands: []
    });
  }
  usage() {
    return {
      limits: [
        {
          id: "five_hour",
          label: "5-hour limit",
          used_percent: 10,
          resets_at: null,
          status: "ok" as const
        }
      ],
      context_tokens: 1000,
      context_window: 200_000,
      plan: null
    };
  }
  externalSessionId() {
    return "ext-1";
  }
  runTurn(prompt: string, handlers: TurnHandlers, options?: unknown) {
    this.prompts.push(prompt);
    this.options.push(options);
    return this.behaviour(prompt, handlers);
  }
  interrupt() {
    this.interrupted += 1;
  }
  close() {
    return Promise.resolve();
  }
  onExit() {}
}

const waitFor = async (check: () => boolean, ms = 2000) => {
  const deadline = Date.now() + ms;
  while (!check()) {
    if (Date.now() > deadline) throw new Error("timed out");
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
};

function fakeApi(session: LiveSession) {
  const calls: [string, ...unknown[]][] = [];
  const commandQueue: Json[] = [];
  const known = new Map<string, LiveTurn>();
  let release: (() => void) | undefined;
  const api = {
    calls,
    remember(item: LiveTurn) {
      known.set(item.id, item);
    },
    push(commands: Json) {
      for (const item of (commands.turns ?? []) as LiveTurn[])
        known.set(item.id, item);
      commandQueue.push(commands);
      release?.();
    },
    async commands(_id: string, _timeout: number, signal?: AbortSignal) {
      if (!commandQueue.length)
        await new Promise<void>((resolve) => {
          release = resolve;
          signal?.addEventListener("abort", () => resolve(), { once: true });
        });
      const next = commandQueue.shift();
      return {
        live_session: session,
        turns: [],
        approvals: [],
        interrupts: [],
        ...next
      } as any;
    },
    async startLocalTurn(_id: string, prompt: string) {
      calls.push(["startLocalTurn", prompt]);
      return {
        turn: turn({
          prompt,
          origin: {
            type: "local",
            user_id: null,
            agent_id: null,
            live_session_id: null
          }
        })
      };
    },
    async beginTurn(id: string) {
      calls.push(["beginTurn", id]);
      return {
        turn: { ...(known.get(id) ?? turn({ id })), status: "running" as const }
      };
    },
    async appendEvents(id: string, input: { events: LiveEventInput[] }) {
      calls.push(["appendEvents", id, input.events.map((event) => event.kind)]);
      return { accepted: input.events.length, dropped: 0 };
    },
    async finishTurn(id: string, input: Json) {
      calls.push(["finishTurn", id, input.status, input.result]);
      return { turn: turn({ id }) };
    },
    async createApproval(_turnId: string, input: Json) {
      calls.push(["createApproval", input.request_id]);
      return {
        approval: { id: "approval-1", request_id: input.request_id } as any
      };
    },
    async resolveApproval(id: string, input: Json): Promise<any> {
      calls.push(["resolveApproval", id, input.decision]);
      throw new AgentApiError(409, "LIVE_APPROVAL_RESOLVED", "answered", {
        status: "denied"
      });
    },
    async update(_id: string, input: Json) {
      calls.push(["update", input]);
      return { live_session: { ...session, ...input } };
    },
    async close() {
      calls.push(["close"]);
      return { live_session: { ...session, status: "closed" as const } };
    }
  };
  return api;
}

test("the runner records local turns with their activity and result", async () => {
  const session = liveSession();
  const api = fakeApi(session);
  const terminal = new FakeTerminal();
  const driver = new FakeDriver(async (_prompt, handlers) => {
    handlers.onEvent({ kind: "text", text: "hi there" });
    return { status: "completed", result: "hi there" };
  });
  const runner = new LiveRunner({
    api: api as any,
    liveSession: session,
    driver,
    terminal,
    flushMs: 1
  });
  const finished = runner.run();
  terminal.type("say hi");
  await waitFor(() => api.calls.some(([name]) => name === "finishTurn"));
  terminal.end();
  assert.equal(await finished, "Bye.");
  const names = api.calls.map(([name]) => name);
  assert.deepEqual(names.filter((name) => name !== "update").slice(0, 3), [
    "startLocalTurn",
    "appendEvents",
    "finishTurn"
  ]);
  assert.ok(
    api.calls.some(
      ([name, input]) =>
        name === "update" && (input as Json).external_session_id === "ext-1"
    ),
    "records the agent's own session id"
  );
  assert.ok(names.includes("close"));
  assert.ok(terminal.lines.includes("text:hi there"));
});

test("the runner runs dashboard and agent turns, labelling agent prompts", async () => {
  const session = liveSession();
  const api = fakeApi(session);
  const terminal = new FakeTerminal();
  const driver = new FakeDriver(async () => ({
    status: "completed",
    result: "done"
  }));
  const runner = new LiveRunner({
    api: api as any,
    liveSession: session,
    driver,
    terminal,
    agentName: async () => "codex"
  });
  const finished = runner.run();
  const fromAgent = turn({
    status: "queued",
    prompt: "review the diff",
    origin: {
      type: "agent",
      user_id: null,
      agent_id: randomUUID(),
      live_session_id: null
    }
  });
  api.push({ turns: [fromAgent] });
  await waitFor(() => driver.prompts.length === 1);
  assert.match(driver.prompts[0]!, /comes from another agent, codex/);
  assert.match(driver.prompts[0]!, /review the diff$/);
  // The same queued turn seen again isn't run twice.
  api.push({ turns: [fromAgent] });
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(driver.prompts.length, 1);
  runner.stop("done");
  await finished;
});

test("the runner reports capabilities and hands turn options to the agent", async () => {
  const session = liveSession();
  const api = fakeApi(session);
  const driver = new FakeDriver(async () => ({
    status: "completed",
    result: "done"
  }));
  const runner = new LiveRunner({
    api: api as any,
    liveSession: session,
    driver,
    terminal: new FakeTerminal(),
    files: async () => ["README.md", "src/app.ts"]
  });
  const finished = runner.run();
  await waitFor(() => api.calls.some(([name]) => name === "update"));
  const reported = api.calls.find(([name]) => name === "update")![1] as Json;
  assert.equal(reported.capabilities.model, "opus");
  assert.deepEqual(reported.capabilities.files, ["README.md", "src/app.ts"]);
  await waitFor(() =>
    api.calls.some(
      ([name, input]) => name === "update" && Boolean((input as Json).usage)
    )
  );
  const options = { model: "opus", effort: "low" };
  api.push({ turns: [turn({ status: "queued", options })] });
  await waitFor(() => driver.prompts.length === 1);
  assert.deepEqual(driver.options[0], options);
  // A settings change is reported again so the pickers stay current.
  await waitFor(
    () => api.calls.filter(([name]) => name === "update").length >= 2
  );
  runner.stop("done");
  await finished;
});

test("a permission prompt answered in the dashboard first wins", async () => {
  const session = liveSession();
  const api = fakeApi(session);
  const terminal = new FakeTerminal();
  let decision: string | undefined;
  const driver = new FakeDriver(async (_prompt, handlers) => {
    decision = (
      await handlers.onApproval({
        requestId: "req-1",
        tool: "Bash",
        summary: "rm -rf build"
      })
    ).decision;
    return { status: "completed", result: "" };
  });
  const runner = new LiveRunner({
    api: api as any,
    liveSession: session,
    driver,
    terminal
  });
  const finished = runner.run();
  terminal.type("clean up");
  await waitFor(() => api.calls.some(([name]) => name === "createApproval"));
  // The terminal answers after the dashboard did: the dashboard's deny holds.
  terminal.type("y");
  await waitFor(() => decision !== undefined);
  assert.equal(decision, "deny");
  runner.stop("done");
  await finished;
});

test("an interrupt from the dashboard reaches the running turn", async () => {
  const session = liveSession();
  const api = fakeApi(session);
  const terminal = new FakeTerminal();
  let finish!: () => void;
  const driver = new FakeDriver(
    () =>
      new Promise((resolve) => {
        finish = () => resolve({ status: "interrupted", result: "" });
      })
  );
  const runner = new LiveRunner({
    api: api as any,
    liveSession: session,
    driver,
    terminal
  });
  const finished = runner.run();
  const queued = turn({ status: "queued" });
  api.push({ turns: [queued] });
  await waitFor(() => driver.prompts.length === 1);
  api.push({ interrupts: [queued.id] });
  await waitFor(() => driver.interrupted === 1);
  finish();
  await waitFor(() =>
    api.calls.some(
      ([name, , status]) => name === "finishTurn" && status === "interrupted"
    )
  );
  runner.stop("done");
  await finished;
});

test("agent turn prompts say where they come from", () => {
  const prompt = agentTurnPrompt(
    turn({
      prompt: "do x",
      origin: {
        type: "agent",
        user_id: null,
        agent_id: randomUUID(),
        live_session_id: "ls-1"
      }
    }),
    "codex"
  );
  assert.match(
    prompt,
    /^\[Orchestrat: this turn comes from another agent, codex \(live session ls-1\)/
  );
});

// ------------------------------------------------------------ native mode

test("native mode adds hooks for this run only", () => {
  const claude = nativeArgs("claude-code", "hook-cmd", {
    resume: "s1",
    extraArgs: ["--model", "x"]
  });
  assert.equal(claude[0], "--settings");
  const settings = JSON.parse(claude[1]!);
  assert.deepEqual(Object.keys(settings.hooks), [
    "UserPromptSubmit",
    "PostToolUse",
    "Stop"
  ]);
  assert.equal(settings.hooks.Stop[0].hooks[0].command, "hook-cmd");
  assert.deepEqual(claude.slice(2), ["--resume", "s1", "--model", "x"]);
  const codex = nativeArgs("codex", 'say "hi"', {});
  assert.equal(codex.filter((arg) => arg === "-c").length, 3);
  assert.ok(
    codex.includes(
      'hooks.Stop=[{hooks=[{type="command",command="say \\"hi\\"",timeout=30}]}]'
    )
  );
});

test("codex trusts only the hooks Orchestrat added for this run", () => {
  const hook = (key: string, extra: Record<string, unknown> = {}) => ({
    key,
    command: "hook-cmd",
    source: "sessionFlags",
    currentHash: `sha256:${key.length}`,
    trustStatus: "untrusted",
    ...extra
  });
  const args = codexTrustArgs(
    [
      hook("/<session-flags>/config.toml:stop:0:0"),
      hook("/repo/.codex/hooks.json:stop:0:0", { source: "project" }),
      hook("/<session-flags>/config.toml:stop:1:0", { command: "other" }),
      hook("/<session-flags>/config.toml:post_tool_use:0:0", {
        trustStatus: "trusted"
      })
    ],
    "hook-cmd"
  );
  assert.deepEqual(args, [
    "-c",
    'hooks.state={"/<session-flags>/config.toml:stop:0:0"={trusted_hash="sha256:37"}}'
  ]);
  assert.deepEqual(codexTrustArgs([], "hook-cmd"), []);
  assert.deepEqual(
    codexConfigArgs(["-c", "a=1", "--model", "x", "--profile=p", "prompt"]),
    ["-c", "a=1", "--profile=p"]
  );
});

test("native mode turns hooks into turns and delivers queued turns at Stop", async () => {
  const session = liveSession();
  const api = fakeApi(session);
  const native = new NativeSession(api as any, session.id);
  await native.handle("UserPromptSubmit", {
    session_id: "ext",
    prompt: "add a test"
  });
  await native.handle("PostToolUse", {
    tool_name: "Edit",
    tool_input: { file_path: "a.ts" },
    tool_response: { success: true }
  });
  const queued = turn({ status: "queued", prompt: "also update the docs" });
  api.remember(queued);
  native.enqueue([queued]);
  const reply = await native.handle("Stop", {
    last_assistant_message: "Added it."
  });
  assert.match(reply.block ?? "", /also update the docs$/);
  const next = await native.handle("Stop", {
    last_assistant_message: "Docs updated."
  });
  assert.deepEqual(next, {});
  const finished = api.calls.filter(([name]) => name === "finishTurn");
  assert.deepEqual(
    finished.map(([, id, status, result]) => [
      id === queued.id,
      status,
      result
    ]),
    [
      [false, "completed", "Added it."],
      [true, "completed", "Docs updated."]
    ]
  );
  assert.deepEqual(api.calls[0], ["update", { external_session_id: "ext" }]);
});

test("the live hook fails open and only blocks Stop", async () => {
  const env = {
    ORCHESTRAT_LIVE_HOOK_URL: "http://127.0.0.1:4000/hook",
    ORCHESTRAT_LIVE_HOOK_TOKEN: "t"
  };
  const replying = (body: Json) =>
    (async () => new Response(JSON.stringify(body))) as unknown as typeof fetch;
  assert.deepEqual(
    await runLiveHook(
      { hook_event_name: "Stop" },
      {},
      replying({ block: "x" })
    ),
    { exitCode: 0 }
  );
  assert.deepEqual(
    await runLiveHook(
      { hook_event_name: "Stop" },
      env,
      replying({ block: "next turn" })
    ),
    { exitCode: 2, stderr: "next turn\n" }
  );
  assert.deepEqual(
    await runLiveHook(
      { hook_event_name: "UserPromptSubmit" },
      env,
      replying({ block: "x" })
    ),
    { exitCode: 0 }
  );
  const failing = (async () => {
    throw new Error("down");
  }) as unknown as typeof fetch;
  assert.deepEqual(
    await runLiveHook({ hook_event_name: "Stop" }, env, failing),
    { exitCode: 0 }
  );
  assert.deepEqual(
    await runLiveHook(
      { hook_event_name: "Stop" },
      { ...env, ORCHESTRAT_LIVE_HOOK_URL: "http://evil.example/hook" },
      replying({ block: "x" })
    ),
    { exitCode: 0 }
  );
});

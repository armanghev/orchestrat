import assert from "node:assert/strict";
import type { ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import { createInterface } from "node:readline";
import { PassThrough } from "node:stream";
import test from "node:test";
import type { LiveEventInput } from "@orchestrat/protocol";
import { AcpDriver } from "./live/acp-driver.js";
import { AmpDriver } from "./live/amp-driver.js";
import {
  createDriver,
  credentialIntegration,
  parseLiveArgs
} from "./live/command.js";
import type { ApprovalRequest, TurnHandlers } from "./live/driver.js";
import { liveHarness, LIVE_HARNESSES } from "./live/registry.js";

type Json = Record<string, any>;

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
    exitCode: null,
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

/** A process that fails the way a missing binary or bad flag does. */
function failing(code: "ENOENT" | "exit") {
  const child = fakeProcess(() => undefined);
  setImmediate(() =>
    code === "ENOENT"
      ? child.emit(
          "error",
          Object.assign(new Error("spawn ENOENT"), { code: "ENOENT" })
        )
      : child.emit("exit", 1, null)
  );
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

const update = (sessionUpdate: string, rest: Json) => ({
  jsonrpc: "2.0",
  method: "session/update",
  params: { sessionId: "s-1", update: { sessionUpdate, ...rest } }
});

const configOptions = (model: string, effort: string) => [
  {
    id: "model",
    name: "Model",
    category: "model",
    type: "select",
    currentValue: model,
    options: [
      { value: "pro", name: "Gemini Pro", description: "Best" },
      { value: "flash", name: "Gemini Flash" }
    ]
  },
  {
    id: "thinking",
    name: "Thinking",
    category: "thought_level",
    type: "select",
    currentValue: effort,
    options: [
      {
        group: "levels",
        name: "Levels",
        options: [
          { value: "low", name: "Low" },
          { value: "high", name: "High" }
        ]
      }
    ]
  }
];

test("every harness name parses, and only Claude Code and Codex have --tui", () => {
  for (const info of LIVE_HARNESSES) {
    if (info.id === "acp") continue;
    assert.equal(parseLiveArgs([info.names[0]!]).harness, info.id);
    assert.ok(info.id === "amp" || info.tui || info.acp, info.id);
  }
  assert.equal(parseLiveArgs(["cursor-agent"]).harness, "cursor");
  assert.throws(() => parseLiveArgs(["gemini", "--tui"]), /runs headless/);
  assert.throws(() => parseLiveArgs(["acp"]), /Name the agent/);
  assert.deepEqual(parseLiveArgs(["acp", "--", "my-agent", "--acp"]), {
    harness: "acp",
    tui: false,
    acceptAgentTurns: false,
    extraArgs: ["my-agent", "--acp"]
  });
  assert.equal(parseLiveArgs(["gemini", "--as", "codex"]).as, "codex");
  assert.throws(() => parseLiveArgs(["gemini", "--as", "gemini"]));
});

test("agents without their own setup act as --as or the first agent set up", () => {
  assert.equal(
    credentialIntegration({ harness: "codex" }, ["claude-code"]),
    "codex"
  );
  assert.equal(
    credentialIntegration({ harness: "gemini" }, ["cursor", "codex"]),
    "codex"
  );
  assert.equal(
    credentialIntegration({ harness: "gemini", as: "cursor" }, ["codex"]),
    "cursor"
  );
  // Cursor has its own agent once setup configured it.
  assert.equal(
    credentialIntegration({ harness: "cursor" }, ["cursor"]),
    "cursor"
  );
  assert.equal(
    credentialIntegration({ harness: "cursor" }, ["claude-code"]),
    "claude-code"
  );
  assert.throws(() => credentialIntegration({ harness: "goose" }, []));
});

test("the ACP driver runs a turn: options, chunks, tools, approvals and usage", async () => {
  const sent: Json[] = [];
  const child = fakeProcess((message, reply) => {
    sent.push(message);
    switch (message.method) {
      case "initialize":
        assert.equal(message.params.protocolVersion, 1);
        assert.equal(message.params.clientCapabilities.terminal, false);
        reply({
          jsonrpc: "2.0",
          id: message.id,
          result: { protocolVersion: 1, agentCapabilities: {} }
        });
        return;
      case "session/new":
        assert.deepEqual(message.params, { cwd: "/work", mcpServers: [] });
        reply({
          jsonrpc: "2.0",
          id: message.id,
          result: {
            sessionId: "s-1",
            configOptions: configOptions("pro", "low")
          }
        });
        reply(
          update("available_commands_update", {
            availableCommands: [
              { name: "compress", description: "Shrink the context" }
            ]
          })
        );
        return;
      case "session/set_config_option":
        reply({
          jsonrpc: "2.0",
          id: message.id,
          result: { configOptions: configOptions(message.params.value, "low") }
        });
        return;
      case "session/prompt":
        reply(
          update("agent_thought_chunk", {
            content: { type: "text", text: "Hmm, " }
          })
        );
        reply(
          update("agent_thought_chunk", {
            content: { type: "text", text: "tests." }
          })
        );
        reply(
          update("agent_message_chunk", {
            content: { type: "text", text: "Running " }
          })
        );
        reply(
          update("agent_message_chunk", {
            content: { type: "text", text: "them." }
          })
        );
        reply(
          update("tool_call", {
            toolCallId: "t1",
            title: "npm test",
            kind: "execute",
            status: "pending"
          })
        );
        reply({
          jsonrpc: "2.0",
          id: "perm-1",
          method: "session/request_permission",
          params: {
            sessionId: "s-1",
            toolCall: { toolCallId: "t1", title: "npm test", kind: "execute" },
            options: [
              { optionId: "always", name: "Always", kind: "allow_always" },
              { optionId: "once", name: "Allow", kind: "allow_once" },
              { optionId: "no", name: "Reject", kind: "reject_once" }
            ]
          }
        });
        return;
      default:
        break;
    }
    if (message.id === "perm-1") {
      reply(
        update("tool_call_update", {
          toolCallId: "t1",
          status: "completed",
          content: [
            { type: "content", content: { type: "text", text: "3 passed" } }
          ]
        })
      );
      reply(
        update("agent_message_chunk", {
          content: { type: "text", text: "All green." }
        })
      );
      reply(
        update("usage_update", {
          used: 12000,
          size: 1000000,
          cost: { amount: 0.02, currency: "USD" }
        })
      );
      const prompt = sent.find((item) => item.method === "session/prompt")!;
      reply({
        jsonrpc: "2.0",
        id: prompt.id,
        result: {
          stopReason: "end_turn",
          usage: {
            totalTokens: 150,
            inputTokens: 100,
            outputTokens: 50,
            cachedReadTokens: 40
          }
        }
      });
    }
  });
  const driver = new AcpDriver({
    harness: "gemini",
    label: "Gemini CLI",
    launch: liveHarness("gemini").acp!,
    cwd: "/work",
    env: {},
    spawn: () => child
  });
  await driver.start();
  assert.equal(driver.externalSessionId(), "s-1");
  const capabilities = await driver.capabilities();
  assert.deepEqual(capabilities.models, [
    { id: "pro", label: "Gemini Pro", description: "Best" },
    { id: "flash", label: "Gemini Flash" }
  ]);
  assert.equal(capabilities.model, "pro");
  assert.deepEqual(
    capabilities.efforts.map((effort) => effort.id),
    ["low", "high"]
  );
  assert.deepEqual(capabilities.commands, [
    { name: "compress", description: "Shrink the context", kind: "command" }
  ]);

  const handlers = collect("allow");
  const outcome = await driver.runTurn("run the tests", handlers, {
    model: "flash",
    attachments: [
      { type: "command", name: "compress" },
      { type: "file", name: "src/a.ts" }
    ]
  });
  const set = sent.find((item) => item.method === "session/set_config_option")!;
  assert.deepEqual(set.params, {
    sessionId: "s-1",
    configId: "model",
    value: "flash"
  });
  const prompt = sent.find((item) => item.method === "session/prompt")!;
  assert.deepEqual(prompt.params.prompt, [
    { type: "text", text: "/compress run the tests" },
    { type: "resource_link", name: "src/a.ts", uri: "file:///work/src/a.ts" }
  ]);
  const answer = sent.find((item) => item.id === "perm-1")!;
  assert.deepEqual(answer.result, {
    outcome: { outcome: "selected", optionId: "once" }
  });
  assert.deepEqual(handlers.approvals, [
    { requestId: "t1", tool: "execute", summary: "npm test" }
  ]);
  assert.deepEqual(
    handlers.events.map((event) => [event.kind, event.summary ?? event.text]),
    [
      ["status", "Using model Gemini Flash"],
      ["thinking", "Hmm, tests."],
      ["text", "Running them."],
      ["tool_call", "npm test"],
      ["tool_result", "3 passed"],
      ["text", "All green."]
    ]
  );
  assert.equal(outcome.status, "completed");
  assert.equal(outcome.result, "All green.");
  assert.deepEqual(outcome.usage, {
    model: "Gemini Flash",
    input_tokens: 100,
    output_tokens: 50,
    cache_read_input_tokens: 40,
    cache_creation_input_tokens: 0,
    cost_usd: 0.02,
    reasoning_tokens: 0,
    models: {
      "Gemini Flash": {
        input_tokens: 100,
        output_tokens: 50,
        cache_read_input_tokens: 40,
        cache_creation_input_tokens: 0,
        cost_usd: 0.02
      }
    }
  });
  assert.deepEqual(driver.usage(), {
    limits: [],
    context_tokens: 12000,
    context_window: 1000000,
    plan: null
  });
});

test("the ACP driver falls back to older flags and other binaries", async () => {
  const tried: string[] = [];
  const working = () =>
    fakeProcess((message, reply) => {
      if (message.method === "initialize")
        reply({
          jsonrpc: "2.0",
          id: message.id,
          result: { protocolVersion: 1 }
        });
      if (message.method === "session/new")
        reply({ jsonrpc: "2.0", id: message.id, result: { sessionId: "s-1" } });
    });
  const driver = new AcpDriver({
    harness: "gemini",
    label: "Gemini CLI",
    launch: {
      binaries: ["missing", "gemini"],
      args: [["--acp"], ["--experimental-acp"]]
    },
    cwd: "/work",
    env: {},
    extraArgs: ["--yolo-free"],
    spawn: (command, args) => {
      tried.push(`${command} ${args.join(" ")}`);
      if (command === "missing") return failing("ENOENT");
      return args[0] === "--acp" ? failing("exit") : working();
    }
  });
  await driver.start();
  assert.deepEqual(tried, [
    "missing --acp --yolo-free",
    "gemini --acp --yolo-free",
    "gemini --experimental-acp --yolo-free"
  ]);
  assert.equal(driver.externalSessionId(), "s-1");
});

test("the ACP driver cancels a turn and turns down open permission prompts", async () => {
  const sent: Json[] = [];
  let release: () => void = () => undefined;
  const child = fakeProcess((message, reply) => {
    sent.push(message);
    if (message.method === "initialize")
      reply({ jsonrpc: "2.0", id: message.id, result: { protocolVersion: 1 } });
    if (message.method === "session/new")
      reply({
        jsonrpc: "2.0",
        id: message.id,
        result: {
          sessionId: "s-1",
          models: {
            currentModelId: "a",
            availableModels: [
              { modelId: "a", name: "A" },
              { modelId: "b", name: "B" }
            ]
          }
        }
      });
    if (message.method === "session/set_model")
      reply({ jsonrpc: "2.0", id: message.id, result: {} });
    if (message.method === "session/prompt") {
      reply(
        update("agent_message_chunk", {
          content: { type: "text", text: "Starting." }
        })
      );
      release = () =>
        reply({
          jsonrpc: "2.0",
          id: message.id,
          result: { stopReason: "cancelled" }
        });
    }
    if (message.method === "session/cancel") release();
  });
  const driver = new AcpDriver({
    harness: "opencode",
    label: "OpenCode",
    launch: liveHarness("opencode").acp!,
    cwd: "/work",
    env: {},
    spawn: () => child
  });
  await driver.start();
  assert.deepEqual(
    (await driver.capabilities()).models.map((model) => model.id),
    ["a", "b"]
  );
  const handlers = collect();
  const running = driver.runTurn("go", handlers, { model: "b" });
  await new Promise((resolve) => setTimeout(resolve, 20));
  driver.interrupt();
  const outcome = await running;
  assert.equal(outcome.status, "interrupted");
  assert.equal(outcome.result, "Starting.");
  assert.deepEqual(
    sent.find((item) => item.method === "session/set_model")?.params,
    { sessionId: "s-1", modelId: "b" }
  );
  assert.ok(sent.some((item) => item.method === "session/cancel"));
  assert.equal((await driver.capabilities()).model, "b");
});

test("orchestrat acp runs the named command", () => {
  const driver = createDriver(liveHarness("acp"), {
    cwd: "/work",
    env: {},
    extraArgs: ["my-agent", "--acp"],
    version: "1.0.0"
  });
  assert.ok(driver instanceof AcpDriver);
  assert.equal(driver.harness, "acp");
});

/** A fake `amp` run: reads the prompt line, prints `lines`, exits. */
function ampRun(lines: Json[], code = 0, seen?: (prompt: Json) => void) {
  const child = new EventEmitter() as ChildProcess & EventEmitter;
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  Object.assign(child, {
    stdin,
    stdout,
    stderr: new PassThrough(),
    exitCode: null,
    kill: () => true
  });
  let input = "";
  stdin.on("data", (chunk: Buffer) => (input += chunk.toString()));
  stdin.on("finish", () => {
    seen?.(JSON.parse(input.trim()) as Json);
    for (const line of lines) stdout.write(`${JSON.stringify(line)}\n`);
    stdout.end();
    setImmediate(() => child.emit("close", code, null));
  });
  return child;
}

test("the Amp driver runs each turn on the same thread", async () => {
  const calls: string[][] = [];
  const prompts: Json[] = [];
  const first = [
    {
      type: "system",
      subtype: "init",
      session_id: "T-1",
      cwd: "/work",
      tools: []
    },
    {
      type: "assistant",
      session_id: "T-1",
      parent_tool_use_id: null,
      message: {
        role: "assistant",
        content: [
          { type: "text", text: "Checking." },
          { type: "tool_use", id: "u1", name: "Bash", input: { cmd: "ls" } }
        ],
        usage: {
          input_tokens: 10,
          output_tokens: 5,
          cache_read_input_tokens: 3
        }
      }
    },
    {
      type: "user",
      session_id: "T-1",
      parent_tool_use_id: null,
      message: {
        role: "user",
        content: [
          {
            type: "tool_result",
            tool_use_id: "u1",
            content: "a.ts",
            is_error: false
          }
        ]
      }
    },
    {
      type: "result",
      subtype: "success",
      session_id: "T-1",
      is_error: false,
      num_turns: 1,
      duration_ms: 900,
      result: "One file."
    }
  ];
  const driver = new AmpDriver({
    cwd: "/work",
    env: {},
    spawn: (_command, args) => {
      calls.push(args);
      if (args[0] === "--version") {
        const child = new EventEmitter() as ChildProcess & EventEmitter;
        setImmediate(() => child.emit("exit", 0, null));
        return child;
      }
      return calls.length === 2
        ? ampRun(first, 0, (prompt) => prompts.push(prompt))
        : ampRun([], 1);
    }
  });
  await driver.start();
  const handlers = collect();
  const outcome = await driver.runTurn("list files", handlers);
  assert.equal(driver.externalSessionId(), "T-1");
  assert.deepEqual(prompts[0], {
    type: "user",
    message: { role: "user", content: [{ type: "text", text: "list files" }] }
  });
  assert.deepEqual(outcome, {
    status: "completed",
    result: "One file.",
    usage: {
      input_tokens: 10,
      output_tokens: 5,
      cache_read_input_tokens: 3,
      cache_creation_input_tokens: 0,
      duration_ms: 900
    }
  });
  assert.deepEqual(
    handlers.events.map((event) => [event.kind, event.summary ?? event.text]),
    [
      ["text", "Checking."],
      ["tool_call", "ls"],
      ["tool_result", "a.ts"]
    ]
  );
  const second = await driver.runTurn("again", collect());
  assert.deepEqual(calls[2]!.slice(0, 3), ["threads", "continue", "T-1"]);
  assert.equal(second.status, "failed");
  assert.match(second.error!, /needs approval/);
});

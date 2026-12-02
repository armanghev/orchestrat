import assert from "node:assert/strict";
import { mkdtemp, readFile, writeFile, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  configureWatch,
  forwardWatchHook,
  hasWatchHooks,
  mergeWatchHooks,
  removeWatchHooks,
  watchHookCommand,
  watchStatePath
} from "./live/watch.js";

const command = watchHookCommand(
  "/home/me/.local/bin/orchestrat",
  "claude-code"
);

test("watch hooks are added next to the user's own and removed cleanly", () => {
  const own = {
    model: "opus",
    hooks: {
      Stop: [{ hooks: [{ type: "command", command: "say done" }] }],
      SessionStart: [
        {
          matcher: "startup|resume",
          hooks: [{ type: "command", command: "x" }]
        }
      ]
    }
  };
  const merged = mergeWatchHooks(JSON.stringify(own), command);
  const value = JSON.parse(merged);
  assert.equal(value.model, "opus");
  assert.deepEqual(value.hooks.SessionStart, own.hooks.SessionStart);
  assert.equal(value.hooks.Stop.length, 2);
  assert.equal(value.hooks.PostToolUse[0].matcher, "*");
  assert.ok(hasWatchHooks(merged));
  // Adding again (or from another path) keeps one copy.
  const again = JSON.parse(
    mergeWatchHooks(
      merged,
      watchHookCommand("/opt/orchestrat/dist/main.js", "claude-code")
    )
  );
  assert.equal(again.hooks.Stop.length, 2);
  assert.match(again.hooks.Stop[1].hooks[0].command, /\/opt\/orchestrat/);
  const removed = JSON.parse(removeWatchHooks(merged)!);
  assert.deepEqual(removed, own);
  assert.equal(hasWatchHooks(JSON.stringify(own)), false);
  assert.deepEqual(
    JSON.parse(removeWatchHooks(mergeWatchHooks(undefined, command))!),
    {}
  );
  assert.throws(() => mergeWatchHooks("[]", command));
});

test("watch enable writes the hook files of installed harnesses only", async () => {
  const home = await mkdtemp(join(tmpdir(), "watch-"));
  await mkdir(join(home, ".claude"));
  await writeFile(join(home, ".claude", "settings.json"), '{"theme":"dark"}');
  const lines: string[] = [];
  await configureWatch("enable", home, (text) => lines.push(text));
  const settings = JSON.parse(
    await readFile(join(home, ".claude", "settings.json"), "utf8")
  );
  assert.equal(settings.theme, "dark");
  assert.ok(hasWatchHooks(JSON.stringify(settings)));
  // Codex isn't installed: its folder is left alone.
  await assert.rejects(readFile(join(home, ".codex", "hooks.json"), "utf8"));
  lines.length = 0;
  await configureWatch("status", home, (text) => lines.push(text));
  assert.match(lines.join(""), /Claude Code: on/);
  assert.match(lines.join(""), /Codex: off/);
  await configureWatch("disable", home, () => undefined);
  assert.deepEqual(
    JSON.parse(await readFile(join(home, ".claude", "settings.json"), "utf8")),
    { theme: "dark" }
  );
});

test("a watch hook reaches the watcher, unless Orchestrat started the agent", async () => {
  const home = await mkdtemp(join(tmpdir(), "watch-"));
  const calls: { url: string; body: any; token: string }[] = [];
  const fetchImpl = (async (url: string, init: RequestInit) => {
    calls.push({
      url,
      body: JSON.parse(String(init.body)),
      token: (init.headers as Record<string, string>)["x-orchestrat-token"]!
    });
    return new Response("{}");
  }) as unknown as typeof fetch;
  const payload = { hook_event_name: "Stop", session_id: "s1", cwd: "/r" };
  // No watcher yet: nothing happens, nothing throws.
  await forwardWatchHook("codex", payload, { home, env: {}, fetchImpl });
  assert.equal(calls.length, 0);
  await mkdir(join(home, ".orchestrat"));
  await writeFile(
    watchStatePath(home),
    JSON.stringify({ url: "http://127.0.0.1:4321/hook", token: "t0k" })
  );
  await forwardWatchHook("codex", payload, {
    home,
    env: { ORCHESTRAT_LIVE_SESSION_ID: "live-1" },
    fetchImpl
  });
  assert.equal(calls.length, 0);
  await forwardWatchHook("codex", payload, { home, env: {}, fetchImpl });
  assert.deepEqual(calls, [
    {
      url: "http://127.0.0.1:4321/hook",
      token: "t0k",
      body: { payload: { ...payload, orchestrat_harness: "codex" } }
    }
  ]);
  // A state file pointing anywhere but loopback is ignored.
  await writeFile(
    watchStatePath(home),
    JSON.stringify({ url: "http://evil.example/hook", token: "t0k" })
  );
  await forwardWatchHook("codex", payload, { home, env: {}, fetchImpl });
  assert.equal(calls.length, 1);
});

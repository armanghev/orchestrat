import { existsSync } from "node:fs";
import { readFile, rm } from "node:fs/promises";
import { basename, join } from "node:path";
import type { LiveHarness } from "@orchestrat/protocol";
import { AgentApiClient } from "@orchestrat/sdk";
import { readConfig, resolveServerUrl, findProject } from "../config.js";
import type { CredentialReader } from "../keychain.js";
import { resolveInvocation } from "../resolve.js";
import {
  atomicWrite,
  readPrivateState,
  writePrivateState
} from "../safe-files.js";
import { NativeSession, startHookServer, type HookPayload } from "./tui.js";

// Watch mode (`orchestrat watch`): sessions that start outside Orchestrat,
// such as Claude Code in the Claude desktop app or the Codex app, show up on
// the Live page as they run. Hooks added to the user's Claude Code and Codex
// settings (`orchestrat watch enable`) forward each prompt, tool call and
// turn end to the running watcher. Nothing is sent back: the dashboard
// watches these sessions and can't steer them.

export const WATCH_HARNESSES = ["claude-code", "codex"] as const;
export type WatchHarness = (typeof WATCH_HARNESSES)[number];
export const WATCH_EVENTS = [
  "UserPromptSubmit",
  "PostToolUse",
  "Stop",
  "SessionEnd"
];
const IDLE_MS = 2 * 60 * 60 * 1000;

const shellQuote = (value: string) => `'${value.replace(/'/g, `'\\''`)}'`;

export function watchStatePath(home: string) {
  return join(home, ".orchestrat", "watch.json");
}

/** The user-level hook file each harness reads. */
export function watchHookPath(home: string, harness: WatchHarness) {
  return harness === "claude-code"
    ? join(home, ".claude", "settings.json")
    : join(home, ".codex", "hooks.json");
}

/** The hook command: the CLI (a path, or node and a script) and its args. */
export function watchHookCommand(
  cli: string | string[],
  harness: WatchHarness
) {
  const parts = Array.isArray(cli) ? cli : [cli];
  return `${parts.map(shellQuote).join(" ")} live-hook ${harness} --watch`;
}

const OURS = /['"]?\s+live-hook\s+(claude-code|codex)\s+--watch$/;

type HookGroup = { matcher?: unknown; hooks?: unknown };
type Handler = { type?: unknown; command?: unknown };

function parseHooks(text: string | undefined) {
  const value = text === undefined || !text.trim() ? {} : JSON.parse(text);
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new Error("Hook configuration must be a JSON object");
  const root = value as Record<string, unknown>;
  if (
    root.hooks !== undefined &&
    (!root.hooks || typeof root.hooks !== "object" || Array.isArray(root.hooks))
  )
    throw new Error("Hook configuration's hooks must be an object");
  const hooks = (root.hooks as Record<string, unknown> | undefined) ?? {};
  return { root, hooks };
}

const isOurs = (handler: Handler) =>
  handler?.type === "command" &&
  typeof handler.command === "string" &&
  OURS.test(handler.command);

/** Adds the watch hooks; leaves everything else as it is. */
export function mergeWatchHooks(text: string | undefined, command: string) {
  const { root, hooks } = parseHooks(text);
  for (const event of WATCH_EVENTS) {
    const groups = Array.isArray(hooks[event])
      ? (hooks[event] as HookGroup[])
      : [];
    // Drop an older copy (another CLI path), then add the current one.
    const kept = withoutOurs(groups);
    kept.push({
      ...(event === "PostToolUse" ? { matcher: "*" } : {}),
      hooks: [{ type: "command", command, timeout: 10 }]
    });
    hooks[event] = kept;
  }
  root.hooks = hooks;
  return `${JSON.stringify(root, null, 2)}\n`;
}

/** Removes only the watch hooks. */
export function removeWatchHooks(text: string | undefined) {
  if (text === undefined) return text;
  const { root, hooks } = parseHooks(text);
  for (const event of WATCH_EVENTS) {
    if (!Array.isArray(hooks[event])) continue;
    const kept = withoutOurs(hooks[event] as HookGroup[]);
    if (kept.length) hooks[event] = kept;
    else delete hooks[event];
  }
  if (Object.keys(hooks).length) root.hooks = hooks;
  else delete root.hooks;
  return `${JSON.stringify(root, null, 2)}\n`;
}

export function hasWatchHooks(text: string | undefined) {
  if (text === undefined) return false;
  try {
    const { hooks } = parseHooks(text);
    return WATCH_EVENTS.every(
      (event) =>
        Array.isArray(hooks[event]) &&
        (hooks[event] as HookGroup[]).some(
          (group) =>
            Array.isArray(group?.hooks) &&
            (group.hooks as Handler[]).some(isOurs)
        )
    );
  } catch {
    return false;
  }
}

function withoutOurs(groups: HookGroup[]) {
  return groups.flatMap((group) => {
    if (!group || typeof group !== "object" || !Array.isArray(group.hooks))
      return [group];
    const handlers = (group.hooks as Handler[]).filter(
      (handler) => !isOurs(handler)
    );
    if (handlers.length === (group.hooks as Handler[]).length) return [group];
    return handlers.length ? [{ ...group, hooks: handlers }] : [];
  });
}

const readText = (path: string) =>
  readFile(path, "utf8").catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return undefined;
    throw error;
  });

/** The launcher setup installs, or node running this CLI. */
export function watchCli(home: string): string[] {
  const launcher = join(home, ".local", "bin", "orchestrat");
  if (existsSync(launcher)) return [launcher];
  return [process.execPath, process.argv[1] ?? "orchestrat"];
}

/** `orchestrat watch enable|disable|status`. */
export async function configureWatch(
  action: "enable" | "disable" | "status",
  home: string,
  write: (text: string) => void
) {
  const cli = watchCli(home);
  for (const harness of WATCH_HARNESSES) {
    const path = watchHookPath(home, harness);
    const text = await readText(path);
    const label = harness === "claude-code" ? "Claude Code" : "Codex";
    if (action === "status") {
      write(`${label}: ${hasWatchHooks(text) ? "on" : "off"} (${path})\n`);
      continue;
    }
    if (action === "enable") {
      // Only for harnesses that are installed (their folder exists).
      if (text === undefined && !existsSync(join(path, ".."))) continue;
      await atomicWrite(
        path,
        mergeWatchHooks(text, watchHookCommand(cli, harness)),
        true
      );
      write(`${label}: watch hooks added to ${path}\n`);
    } else if (text !== undefined && hasWatchHooks(text)) {
      await atomicWrite(path, removeWatchHooks(text)!, true);
      write(`${label}: watch hooks removed from ${path}\n`);
    }
  }
  if (action === "enable")
    write(
      "Run `orchestrat watch` and keep it open; desktop app sessions then show up on the Live page.\n" +
        "Codex runs hooks you've trusted: approve them in Codex the first time it asks.\n"
    );
}

/** Forwards a watch hook to the running watcher. Never blocks the agent. */
export async function forwardWatchHook(
  harness: string,
  payload: HookPayload,
  input: {
    home: string;
    env: NodeJS.ProcessEnv;
    fetchImpl?: typeof fetch;
  }
) {
  // Sessions started through Orchestrat already report themselves.
  if (input.env.ORCHESTRAT_LIVE_SESSION_ID) return;
  try {
    const text = await readPrivateState(watchStatePath(input.home), 4096);
    if (!text) return;
    const state = JSON.parse(text) as { url?: string; token?: string };
    if (
      !state.url ||
      !state.token ||
      !/^http:\/\/127\.0\.0\.1:\d+\/hook$/.test(state.url)
    )
      return;
    await (input.fetchImpl ?? fetch)(state.url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-orchestrat-token": state.token
      },
      body: JSON.stringify({
        payload: { ...payload, orchestrat_harness: harness }
      }),
      signal: AbortSignal.timeout(3000)
    });
  } catch {
    // No watcher running, or it didn't answer: carry on.
  }
}

type Watched = {
  live: { id: string; agent_session_id: string };
  client: AgentApiClient;
  native: NativeSession;
  lastSeen: number;
};

/** `orchestrat watch`: shows desktop app sessions until stopped. */
export async function runWatch(input: {
  home: string;
  credentials: CredentialReader;
  write: (text: string) => void;
  signal?: AbortSignal;
  clock?: () => number;
}) {
  const clock = input.clock ?? Date.now;
  const sessions = new Map<string, Promise<Watched | undefined>>();
  const skipped = new Set<string>();
  const open = async (
    harness: LiveHarness,
    externalId: string,
    cwd: string
  ): Promise<Watched | undefined> => {
    const config = await readConfig(input.home);
    const resolved = await resolveInvocation({
      api: resolveServerUrl({
        env: process.env.ORCHESTRAT_API_URL,
        projectApiUrl: findProject(config, cwd)?.apiUrl
      }),
      home: input.home,
      cwd,
      integration: harness as WatchHarness,
      read: readConfig,
      credentials: input.credentials
    });
    const base = new AgentApiClient({
      baseUrl: resolved.api!,
      token: resolved.credential!
    });
    const { session } = await base.openSession({
      runtime: harness === "claude-code" ? "claude" : harness,
      integration: harness
    });
    const client = base.withSession(session.id);
    const { live_session } = await client.live.open({
      agent_session_id: session.id,
      harness,
      mode: "watch",
      label: basename(cwd) || cwd,
      accepts_agent_turns: false,
      external_session_id: externalId
    });
    input.write(
      `Watching ${harness === "claude-code" ? "Claude Code" : "Codex"} in ${live_session.label}\n`
    );
    return {
      live: live_session,
      client,
      native: new NativeSession(client.live, live_session.id),
      lastSeen: clock()
    };
  };
  const close = async (key: string) => {
    const watched = await sessions.get(key)?.catch(() => undefined);
    sessions.delete(key);
    if (!watched) return;
    await watched.native.end().catch(() => undefined);
    await watched.client.live.close(watched.live.id).catch(() => undefined);
    await watched.client
      .closeSession(watched.live.agent_session_id)
      .catch(() => undefined);
  };
  const hooks = await startHookServer(async (event, payload) => {
    const harness = String(payload.orchestrat_harness ?? "");
    const externalId =
      typeof payload.session_id === "string" ? payload.session_id : "";
    const cwd = typeof payload.cwd === "string" ? payload.cwd : "";
    if (
      !(WATCH_HARNESSES as readonly string[]).includes(harness) ||
      !externalId ||
      !cwd
    )
      return {};
    const key = `${harness}:${externalId}`;
    if (event === "SessionEnd") {
      await close(key);
      return {};
    }
    if (skipped.has(`${harness}:${cwd}`)) return {};
    if (!sessions.has(key))
      sessions.set(
        key,
        open(harness as LiveHarness, externalId, cwd).catch((error: Error) => {
          // Not an Orchestrat folder (or no credential): leave it alone.
          skipped.add(`${harness}:${cwd}`);
          input.write(`Not watching ${cwd}: ${error.message}\n`);
          return undefined;
        })
      );
    const watched = await sessions.get(key);
    if (!watched) {
      sessions.delete(key);
      return {};
    }
    watched.lastSeen = clock();
    // Watch only: nothing is ever delivered back at Stop.
    await watched.native.handle(event, payload);
    return {};
  });
  const statePath = watchStatePath(input.home);
  await writePrivateState(
    statePath,
    `${JSON.stringify({ url: hooks.url, token: hooks.token, pid: process.pid })}\n`
  );
  input.write(
    "Watching desktop app sessions. Keep this running; Ctrl-C stops it.\n"
  );
  const timer = setInterval(() => {
    for (const [key, pending] of sessions)
      void pending.then((watched) => {
        if (!watched) return;
        if (clock() - watched.lastSeen > IDLE_MS) void close(key);
        else
          void watched.client
            .heartbeat(watched.live.agent_session_id)
            .catch(() => undefined);
      });
  }, 20_000);
  await new Promise<void>((resolve) => {
    if (input.signal?.aborted) return resolve();
    input.signal?.addEventListener("abort", () => resolve(), { once: true });
  });
  clearInterval(timer);
  hooks.server.close();
  await Promise.all([...sessions.keys()].map(close));
  await rm(statePath, { force: true });
}

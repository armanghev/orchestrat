import { spawn } from "node:child_process";
import { readdir } from "node:fs/promises";
import { basename, join } from "node:path";
import type { LiveHarness, LiveSession } from "@orchestrat/protocol";
import { AgentApiClient } from "@orchestrat/sdk";
import { clientForCheckout } from "../branches.js";
import { findProject, readConfig, resolveServerUrl } from "../config.js";
import type { CredentialReader } from "../keychain.js";
import { resolveInvocation } from "../resolve.js";
import { ClaudeDriver } from "./claude-driver.js";
import { CodexDriver } from "./codex-driver.js";
import type { AgentDriver } from "./driver.js";
import { FILE_LIMIT, LiveRunner } from "./runner.js";
import { ReadlineTerminal } from "./terminal.js";
import {
  codexHookArgs,
  codexTrustArgs,
  listCodexHooks,
  liveHookCommand,
  nativeArgs,
  NativeSession,
  startHookServer
} from "./tui.js";

export type LiveArgs = {
  harness: LiveHarness;
  tui: boolean;
  acceptAgentTurns: boolean;
  resume?: string;
  extraArgs: string[];
};

export const LIVE_USAGE =
  "Usage: orchestrat <claude|codex> [--tui] [--accept-agent-turns] [--resume <id>] [-- <arguments for the agent>]";

const SESSION_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/;

export function parseLiveArgs(argv: string[]): LiveArgs {
  const [name, ...rest] = argv;
  const harness: LiveHarness | undefined =
    name === "claude" || name === "claude-code"
      ? "claude-code"
      : name === "codex"
        ? "codex"
        : undefined;
  if (!harness) throw new Error(LIVE_USAGE);
  const args: LiveArgs = {
    harness,
    tui: false,
    acceptAgentTurns: false,
    extraArgs: []
  };
  for (let index = 0; index < rest.length; index += 1) {
    const arg = rest[index]!;
    if (arg === "--") {
      args.extraArgs = rest.slice(index + 1);
      break;
    }
    if (arg === "--tui") args.tui = true;
    else if (arg === "--accept-agent-turns") args.acceptAgentTurns = true;
    else if (arg === "--resume") {
      const id = rest[++index];
      // Ids go into the agent's argv, so they must not look like flags.
      if (!id || !SESSION_ID_PATTERN.test(id))
        throw new Error("--resume needs a session id");
      args.resume = id;
    } else throw new Error(`Unknown option ${arg}\n${LIVE_USAGE}`);
  }
  return args;
}

const write = (text: string) => process.stderr.write(text);

/** `orchestrat claude` / `orchestrat codex`. */
export async function runLiveCommand(input: {
  argv: string[];
  home: string;
  credentials: CredentialReader;
  version: string;
}) {
  const args = parseLiveArgs(input.argv);
  const cwd = process.cwd();
  const config = await readConfig(input.home);
  const api = resolveServerUrl({
    env: process.env.ORCHESTRAT_API_URL,
    projectApiUrl: findProject(config, cwd)?.apiUrl
  });
  const resolved = await resolveInvocation({
    api,
    home: input.home,
    cwd,
    integration: args.harness,
    read: readConfig,
    credentials: input.credentials
  });
  const base = new AgentApiClient({
    baseUrl: resolved.api!,
    token: resolved.credential!
  });
  // The session follows the checkout's branch, like the MCP bridge.
  const scoped = await clientForCheckout(base, cwd, input.home)
    .then(({ client }) => client)
    .catch(() => base);
  const { session } = await scoped.openSession({
    runtime: args.harness === "claude-code" ? "claude" : "codex",
    integration: args.harness
  });
  const client = scoped.withSession(session.id);
  let live: LiveSession;
  try {
    live = (
      await client.live.open({
        agent_session_id: session.id,
        harness: args.harness,
        mode: args.tui ? "tui" : "headless",
        label: basename(cwd) || cwd,
        accepts_agent_turns: args.acceptAgentTurns,
        ...(args.resume ? { external_session_id: args.resume } : {})
      })
    ).live_session;
  } catch (error) {
    await client.closeSession(session.id).catch(() => undefined);
    throw error;
  }
  const names = new Map<string, string>();
  const agentName = async (id: string) => {
    // Live sessions carry their agent's name.
    if (!names.has(id))
      await client.live
        .list()
        .then(({ live_sessions }) => {
          for (const item of live_sessions)
            names.set(item.agent_id, item.agent_name);
        })
        .catch(() => undefined);
    return names.get(id);
  };
  // The dashboard is served on the server's origin unless ORCHESTRAT_WEB_URL
  // points elsewhere (split development setups).
  const web = (process.env.ORCHESTRAT_WEB_URL?.trim() || resolved.api!).replace(
    /\/+$/,
    ""
  );
  const dashboard = `${web}/projects/${live.project_id}/live/${live.id}`;
  const env = {
    ...process.env,
    ORCHESTRAT_LIVE_SESSION_ID: live.id
  };
  const cleanup = async () => {
    await client.live.close(live.id).catch(() => undefined);
    await client.closeSession(session.id).catch(() => undefined);
  };

  if (args.tui) {
    await runNative({ args, cwd, env, client, live, agentName, dashboard });
    await cleanup();
    return;
  }

  const driver: AgentDriver =
    args.harness === "claude-code"
      ? new ClaudeDriver({
          cwd,
          env,
          resume: args.resume,
          extraArgs: args.extraArgs
        })
      : new CodexDriver({
          cwd,
          env,
          resume: args.resume,
          extraArgs: args.extraArgs,
          clientVersion: input.version
        });
  try {
    await driver.start();
  } catch (error) {
    await driver.close().catch(() => undefined);
    await cleanup();
    throw error;
  }
  write(
    `Orchestrat live session: ${args.harness === "claude-code" ? "Claude Code" : "Codex"} in ${live.label}\n` +
      `Dashboard: ${dashboard}\n` +
      `Other agents ${live.accepts_agent_turns ? "can" : "can't"} send it turns (/agents on|off). /help for more.\n\n`
  );
  const terminal = new ReadlineTerminal();
  const runner = new LiveRunner({
    api: client.live,
    liveSession: live,
    driver,
    terminal,
    agentName,
    files: () => repositoryFiles(cwd),
    heartbeat: () => client.heartbeat(session.id)
  });
  process.once("SIGTERM", () => runner.stop("Stopped."));
  const reason = await runner.run();
  terminal.close();
  await client.closeSession(session.id).catch(() => undefined);
  write(`${reason}\n`);
  if (driver.externalSessionId())
    write(
      `Resume with: orchestrat ${args.harness === "claude-code" ? "claude" : "codex"} --resume ${driver.externalSessionId()}\n`
    );
}

/** The config flags among the user's Codex arguments, which can add hooks. */
export function codexConfigArgs(argv: string[]) {
  const flags = new Set(["-c", "--config", "-p", "--profile"]);
  const kept: string[] = [];
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]!;
    if (flags.has(arg) && index + 1 < argv.length)
      kept.push(arg, argv[++index]!);
    else if (/^(--config|--profile)=/.test(arg)) kept.push(arg);
  }
  return kept;
}

async function runNative(input: {
  args: LiveArgs;
  cwd: string;
  env: NodeJS.ProcessEnv;
  client: AgentApiClient;
  live: LiveSession;
  agentName: (id: string) => Promise<string | undefined>;
  dashboard: string;
}) {
  const { args, client, live } = input;
  const native = new NativeSession(client.live, live.id, input.agentName);
  const hooks = await startHookServer((event, payload) =>
    native.handle(event, payload)
  );
  const controller = new AbortController();
  // Keep the session online and collect queued turns for the next Stop.
  void (async () => {
    while (!controller.signal.aborted) {
      try {
        const commands = await client.live.commands(
          live.id,
          25_000,
          controller.signal
        );
        native.enqueue(commands.turns);
      } catch {
        await new Promise((resolve) => setTimeout(resolve, 5000));
      }
    }
  })();
  const heartbeat = setInterval(
    () => void client.heartbeat(live.agent_session_id).catch(() => undefined),
    20_000
  );
  write(
    `Orchestrat is watching this session: ${input.dashboard}\n` +
      "Messages sent from the dashboard are delivered when the agent finishes its current turn.\n\n"
  );
  const binary = args.harness === "claude-code" ? "claude" : "codex";
  const command = liveHookCommand(args.harness);
  const childEnv = {
    ...input.env,
    ORCHESTRAT_LIVE_HOOK_URL: hooks.url,
    ORCHESTRAT_LIVE_HOOK_TOKEN: hooks.token
  };
  // Codex runs only trusted hooks, so trust the ones added for this run.
  let trustArgs: string[] = [];
  if (args.harness === "codex")
    trustArgs = await listCodexHooks(
      [...codexHookArgs(command), ...codexConfigArgs(args.extraArgs)],
      input.cwd,
      childEnv
    )
      .then((list) => codexTrustArgs(list, command))
      .catch((error: Error) => {
        write(
          `Couldn't set up Codex hooks (${error.message}); the dashboard won't see this session's activity.\n`
        );
        return [];
      });
  const child = spawn(
    binary,
    nativeArgs(args.harness, command, {
      resume: args.resume,
      extraArgs: args.extraArgs,
      trustArgs
    }),
    { cwd: input.cwd, stdio: "inherit", env: childEnv }
  );
  // The agent owns the terminal; Ctrl-C goes to it, not to us.
  const ignore = () => undefined;
  process.on("SIGINT", ignore);
  const code = await new Promise<number>((resolve) => {
    child.once("error", (error) => {
      write(
        (error as NodeJS.ErrnoException).code === "ENOENT"
          ? `\`${binary}\` isn't installed or isn't on PATH.\n`
          : `${error.message}\n`
      );
      resolve(1);
    });
    child.once("exit", (exitCode) => resolve(exitCode ?? 0));
  });
  process.off("SIGINT", ignore);
  controller.abort();
  clearInterval(heartbeat);
  await native.end();
  hooks.server.close();
  if (code) process.exitCode = code;
}

/** Tracked and untracked (not ignored) files, for @ mentions. */
export function repositoryFiles(cwd: string): Promise<string[]> {
  return new Promise((resolve) => {
    const child = spawn(
      "git",
      ["ls-files", "--cached", "--others", "--exclude-standard", "-z"],
      { cwd, stdio: ["ignore", "pipe", "ignore"] }
    );
    let output = "";
    child.stdout.on("data", (chunk: Buffer) => {
      if (output.length < 2_000_000) output += chunk.toString();
    });
    // Not a git checkout: walk the folder instead.
    child.on("error", () => resolve(walkFiles(cwd)));
    child.on("close", (code) =>
      resolve(
        code === 0
          ? [...new Set(output.split("\0").filter(Boolean))]
              .filter((file) => file.length <= 500)
              .slice(0, FILE_LIMIT)
          : walkFiles(cwd)
      )
    );
  });
}

const SKIPPED = new Set(["node_modules", "dist", "build", "target", "vendor"]);

/** Files under a folder, skipping hidden and dependency folders. */
export async function walkFiles(root: string): Promise<string[]> {
  const files: string[] = [];
  const queue = [""];
  while (queue.length && files.length < FILE_LIMIT) {
    const folder = queue.shift()!;
    const entries = await readdir(join(root, folder), {
      withFileTypes: true
    }).catch(() => []);
    for (const entry of entries) {
      if (entry.name.startsWith(".")) continue;
      const path = folder ? `${folder}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        if (!SKIPPED.has(entry.name)) queue.push(path);
      } else if (entry.isFile() && path.length <= 500) files.push(path);
      if (files.length >= FILE_LIMIT) break;
    }
  }
  return files;
}

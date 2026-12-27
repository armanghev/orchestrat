import type { LiveHarness } from "@orchestrat/protocol";
import type { AcpLaunch } from "./acp-driver.js";

export type LiveHarnessInfo = {
  id: LiveHarness;
  label: string;
  /** Names that start it: `orchestrat <name>`. */
  names: string[];
  /** The binary `--tui` runs, for harnesses Orchestrat can watch. */
  tui?: string;
  /** How to start it in ACP mode, for ACP agents. */
  acp?: AcpLaunch;
};

/**
 * The agents `orchestrat <name>` can run. Claude Code, Codex and Amp have
 * their own drivers; the rest speak the Agent Client Protocol.
 */
export const LIVE_HARNESSES: readonly LiveHarnessInfo[] = [
  {
    id: "claude-code",
    label: "Claude Code",
    names: ["claude", "claude-code"],
    tui: "claude"
  },
  { id: "codex", label: "Codex", names: ["codex"], tui: "codex" },
  {
    id: "gemini",
    label: "Gemini CLI",
    names: ["gemini"],
    acp: { binaries: ["gemini"], args: [["--acp"], ["--experimental-acp"]] }
  },
  {
    id: "cursor",
    label: "Cursor",
    names: ["cursor", "cursor-agent"],
    acp: { binaries: ["cursor-agent", "agent"], args: [["acp"]] }
  },
  {
    id: "copilot",
    label: "Copilot CLI",
    names: ["copilot"],
    acp: { binaries: ["copilot"], args: [["--acp", "--stdio"], ["--acp"]] }
  },
  {
    id: "opencode",
    label: "OpenCode",
    names: ["opencode"],
    acp: { binaries: ["opencode"], args: [["acp"]] }
  },
  {
    id: "qwen",
    label: "Qwen Code",
    names: ["qwen"],
    acp: { binaries: ["qwen"], args: [["--acp"], ["--experimental-acp"]] }
  },
  {
    id: "goose",
    label: "Goose",
    names: ["goose"],
    acp: { binaries: ["goose"], args: [["acp"]] }
  },
  {
    id: "kimi",
    label: "Kimi CLI",
    names: ["kimi"],
    acp: { binaries: ["kimi"], args: [["acp"]] }
  },
  { id: "amp", label: "Amp", names: ["amp"] },
  // Any other ACP agent: `orchestrat acp -- <command> [args]`.
  { id: "acp", label: "ACP agent", names: ["acp"] }
];

export function liveHarness(id: LiveHarness) {
  return LIVE_HARNESSES.find((item) => item.id === id)!;
}

export function liveHarnessByName(name: string | undefined) {
  return name
    ? LIVE_HARNESSES.find((item) => item.names.includes(name))
    : undefined;
}

/** All names, for usage text and the CLI's command list. */
export const LIVE_NAMES = LIVE_HARNESSES.flatMap((item) => item.names);

import type { LiveSession } from "@orchestrat/protocol";
import { Bot } from "lucide-react";
import { cn } from "@/lib/cn";

const LOGOS: Record<Exclude<LiveSession["harness"], "acp">, string> = {
  "claude-code": "/logos/claudecode-color.svg",
  codex: "/logos/codex-color.svg",
  gemini: "/logos/geminicli-color.svg",
  cursor: "/logos/cursor.svg",
  copilot: "/logos/githubcopilot.svg",
  opencode: "/logos/opencode.svg",
  qwen: "/logos/qwen-color.svg",
  goose: "/logos/goose.svg",
  kimi: "/logos/kimi-color.svg",
  amp: "/logos/amp-color.svg"
};

/** One-color marks drawn in black; flip them on dark backgrounds. */
const MONO = new Set<LiveSession["harness"]>([
  "cursor",
  "copilot",
  "opencode",
  "goose"
]);

/** The agent's own mark. */
export function AgentLogo({
  harness,
  className
}: {
  harness: LiveSession["harness"];
  className?: string;
}) {
  if (harness === "acp" || !(harness in LOGOS))
    return (
      <Bot
        aria-hidden="true"
        className={cn("size-5 shrink-0 text-muted-foreground", className)}
      />
    );
  return (
    <img
      src={LOGOS[harness]}
      alt=""
      aria-hidden="true"
      draggable={false}
      className={cn(
        "size-5 shrink-0 select-none",
        // Codex's mark is a white tile; give it an edge on light backgrounds.
        harness === "codex" && "rounded-[22%] ring-1 ring-border",
        MONO.has(harness) && "dark:invert",
        className
      )}
    />
  );
}

/** A small colored dot for the session's state. */
export function StatusDot({ status }: { status: LiveSession["status"] }) {
  return (
    <span
      aria-hidden="true"
      className={cn(
        "relative inline-flex size-2 shrink-0 rounded-full",
        status === "running" && "bg-sky-500",
        status === "idle" && "bg-emerald-500",
        status === "offline" && "bg-amber-500",
        status === "closed" && "bg-muted-foreground/40"
      )}
    >
      {status === "running" ? (
        <span className="absolute inset-0 animate-ping rounded-full bg-sky-500/60" />
      ) : null}
    </span>
  );
}

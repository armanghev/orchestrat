import type { LiveSession } from "@orchestrat/protocol";
import { cn } from "@/lib/cn";

const LOGOS: Record<LiveSession["harness"], string> = {
  "claude-code": "/logos/claudecode-color.svg",
  codex: "/logos/codex-color.svg"
};

/** The agent's own mark: Claude Code's or Codex's. */
export function AgentLogo({
  harness,
  className
}: {
  harness: LiveSession["harness"];
  className?: string;
}) {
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

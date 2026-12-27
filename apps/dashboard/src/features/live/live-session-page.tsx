import { useEffect, useRef, useState } from "react";
import { Link } from "@tanstack/react-router";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  ArrowLeft,
  Brain,
  ChevronRight,
  FilePen,
  FileText,
  Globe,
  MoreHorizontal,
  Search,
  ShieldAlert,
  SquareTerminal,
  Wrench
} from "lucide-react";
import type {
  LiveApproval,
  LiveEvent,
  LiveSession,
  LiveTurn
} from "@orchestrat/protocol";
import { PageState } from "@/components/dashboard/page";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuLabel,
  DropdownMenuTrigger
} from "@/components/ui/dropdown-menu";
import { MarkdownContent } from "@/features/coordination/markdown-content";
import { agentsQueryOptions } from "@/features/coordination/query-options";
import { DashboardApiError, type ApiClient } from "@/lib/api/client";
import { cn } from "@/lib/cn";
import { AgentLogo, StatusDot } from "./agent-logo";
import { Composer } from "./live-composer";
import { SessionUsage, turnUsageLine } from "./live-usage";
import {
  harnessLabel,
  modeSuffix,
  sessionStatus,
  turnOrigin,
  turnSettings
} from "./live-labels";
import {
  liveKeys,
  liveSessionQueryOptions,
  liveTurnEventsQueryOptions
} from "./query-options";

type Props = {
  api: ApiClient;
  projectId: string;
  liveSessionId: string;
  /** Owners and admins can send turns and answer approvals. */
  canControl: boolean;
};

const errorText = (error: unknown) =>
  error instanceof DashboardApiError || error instanceof Error
    ? error.message
    : "Something went wrong. Try again.";

const time = (value: string) =>
  new Date(value).toLocaleTimeString([], {
    hour: "numeric",
    minute: "2-digit"
  });

export function LiveSessionPage({
  api,
  projectId,
  liveSessionId,
  canControl
}: Props) {
  const queryClient = useQueryClient();
  const [busy, setBusy] = useState(false);
  const detail = useQuery(
    liveSessionQueryOptions(api, projectId, liveSessionId, busy)
  );
  const agents = useQuery(agentsQueryOptions(api, projectId));
  const data = detail.data;
  const nowBusy = Boolean(
    data &&
    (data.live_session.status === "running" ||
      data.approvals.length > 0 ||
      data.turns.some(
        (turn) => turn.status === "running" || turn.status === "queued"
      ))
  );
  useEffect(() => setBusy(nowBusy), [nowBusy]);
  const refresh = () =>
    queryClient.invalidateQueries({
      queryKey: liveKeys.session(projectId, liveSessionId)
    });
  const toggle = useMutation({
    mutationFn: (accepts: boolean) =>
      api.updateLiveSession(projectId, liveSessionId, {
        accepts_agent_turns: accepts
      }),
    onSettled: refresh
  });

  if (detail.isPending)
    return <PageState title="Live session" message="Loading the session…" />;
  if (detail.isError)
    return (
      <PageState
        error
        title="Live session unavailable"
        message={
          detail.error instanceof DashboardApiError &&
          detail.error.status === 404
            ? "This live session doesn’t exist or isn’t in this project."
            : "We couldn’t load this live session. Check your connection and try again."
        }
        onRetry={() => detail.refetch()}
      />
    );

  const { live_session: session, turns, approvals } = detail.data;
  const status = sessionStatus(session);
  const names = new Map(
    (agents.data?.agents ?? []).map((agent) => [agent.id, agent.name])
  );
  const agentName = (id: string) => names.get(id);
  const closed = session.status === "closed";
  const running = turns.find((turn) => turn.status === "running");

  return (
    <section className="mx-auto flex min-h-full w-full max-w-3xl flex-col px-4 sm:px-6">
      <header className="sticky top-0 z-10 -mx-4 flex items-center gap-3 bg-background/85 px-4 py-3 backdrop-blur sm:-mx-6 sm:px-6">
        <Button variant="ghost" size="icon-sm" asChild>
          <Link
            to="/projects/$projectId/live"
            params={{ projectId }}
            aria-label="Live sessions"
          >
            <ArrowLeft />
          </Link>
        </Button>
        <AgentLogo harness={session.harness} className="size-6" />
        <div className="min-w-0 flex-1">
          <h1 tabIndex={-1} className="truncate text-sm font-semibold">
            {session.agent_name}
          </h1>
          <p className="flex items-center gap-1.5 truncate text-xs text-muted-foreground">
            <StatusDot status={session.status} />
            <span>{status.label}</span>
            <span aria-hidden="true">·</span>
            <span className="truncate">
              {harnessLabel(session.harness)} in {session.label}
              {modeSuffix(session.mode)}
            </span>
          </p>
        </div>
        <SessionUsage session={session} turns={turns} />
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button
              variant="ghost"
              size="icon-sm"
              aria-label="Session settings"
            >
              <MoreHorizontal />
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end" className="w-64">
            <DropdownMenuLabel>Session</DropdownMenuLabel>
            <DropdownMenuCheckboxItem
              checked={session.accepts_agent_turns}
              disabled={
                !canControl ||
                closed ||
                session.mode === "watch" ||
                toggle.isPending
              }
              onCheckedChange={(value) => toggle.mutate(value === true)}
            >
              Other agents can send turns
            </DropdownMenuCheckboxItem>
          </DropdownMenuContent>
        </DropdownMenu>
      </header>
      {toggle.isError ? (
        <p className="text-sm text-destructive">{errorText(toggle.error)}</p>
      ) : null}

      <ol className="flex flex-1 flex-col gap-8 pt-4 pb-6" aria-label="Turns">
        {turns.length === 0 ? (
          <li className="flex flex-col items-center gap-3 py-24 text-center">
            <AgentLogo harness={session.harness} className="size-10" />
            <p className="text-sm text-muted-foreground">
              Send a message below, or type in the terminal.
            </p>
          </li>
        ) : null}
        {turns.map((turn) => (
          <TurnItem
            key={turn.id}
            api={api}
            projectId={projectId}
            session={session}
            turn={turn}
            approvals={approvals.filter(
              (approval) => approval.turn_id === turn.id
            )}
            agentName={agentName}
            canControl={canControl}
            onChange={refresh}
          />
        ))}
      </ol>

      {closed ? (
        <p className="pb-6 text-center text-sm text-muted-foreground">
          This session has ended. Run the agent again with orchestrat to start a
          new one.
        </p>
      ) : session.mode === "watch" ? (
        <p className="pb-6 text-center text-sm text-muted-foreground">
          This session runs in a desktop app. Orchestrat shows its activity but
          can’t send it messages.
        </p>
      ) : canControl ? (
        <Composer
          api={api}
          projectId={projectId}
          session={session}
          runningTurn={running}
          onSent={refresh}
          errorText={errorText}
        />
      ) : (
        <p className="pb-6 text-center text-sm text-muted-foreground">
          Only project owners and admins can send turns to this session.
        </p>
      )}
    </section>
  );
}

function TurnItem({
  api,
  projectId,
  session,
  turn,
  approvals,
  agentName,
  canControl,
  onChange
}: {
  api: ApiClient;
  projectId: string;
  session: LiveSession;
  turn: LiveTurn;
  approvals: LiveApproval[];
  agentName: (id: string) => string | undefined;
  canControl: boolean;
  onChange: () => unknown;
}) {
  const queryClient = useQueryClient();
  const running = turn.status === "running";
  const events = useQuery({
    ...liveTurnEventsQueryOptions(
      api,
      queryClient,
      projectId,
      session.id,
      turn.id,
      running
    ),
    enabled: turn.status !== "queued" && turn.status !== "cancelled"
  });
  const usageLine = turnUsageLine(turn);
  const settings = turnSettings(turn, session);
  const end = useRef<HTMLDivElement>(null);
  const count = events.data?.events.length ?? 0;
  useEffect(() => {
    if (running && count) end.current?.scrollIntoView?.({ block: "nearest" });
  }, [running, count]);
  const blocks = groupEvents(events.data?.events ?? []);
  const footer = [
    turn.status === "interrupted" ? "Interrupted" : undefined,
    turn.status === "cancelled" ? "Cancelled" : undefined,
    turn.completed_at ? time(turn.completed_at) : undefined,
    usageLine || undefined
  ].filter(Boolean);

  return (
    <li className="flex flex-col gap-4">
      <div className="flex flex-col items-end gap-1">
        <p className="max-w-[85%] rounded-2xl bg-muted px-4 py-2.5 text-sm leading-6 whitespace-pre-wrap">
          {turn.prompt}
        </p>
        <p className="px-1 text-xs text-muted-foreground">
          {turnOrigin(turn, agentName, session.mode)}
          {settings ? <span className="font-mono"> · {settings}</span> : null}
        </p>
      </div>

      {turn.status === "queued" ? (
        <p className="text-sm text-muted-foreground">
          Queued. It runs after the turns ahead of it.
        </p>
      ) : (
        <div className="flex gap-3">
          <AgentLogo harness={session.harness} className="mt-0.5" />
          <div className="flex min-w-0 flex-1 flex-col gap-3 text-sm">
            {blocks.map((block, index) =>
              block.kind === "steps" ? (
                <Steps
                  key={block.key}
                  events={block.events}
                  defaultOpen={running && index === blocks.length - 1}
                />
              ) : (
                <EventBlock key={block.key} event={block.event} />
              )
            )}
            {events.isError ? (
              <p className="text-destructive">
                We couldn’t load this turn’s activity.
              </p>
            ) : null}
            {approvals.map((approval) => (
              <ApprovalPrompt
                key={approval.id}
                api={api}
                projectId={projectId}
                session={session}
                approval={approval}
                canControl={canControl}
                onChange={onChange}
              />
            ))}
            {turn.status === "failed" && turn.error ? (
              <p className="text-destructive">{turn.error}</p>
            ) : null}
            {running ? (
              <p className="animate-pulse text-muted-foreground">
                {turn.interrupt_requested ? "Stopping…" : "Working…"}
              </p>
            ) : footer.length ? (
              <p className="text-xs text-muted-foreground">
                {footer.join(" · ")}
              </p>
            ) : null}
          </div>
        </div>
      )}
      <div ref={end} />
    </li>
  );
}

type Block =
  | { kind: "event"; key: string; event: LiveEvent }
  | { kind: "steps"; key: string; events: LiveEvent[] };

/** Text stays as it is; runs of tool activity fold into one "steps" row. */
function groupEvents(events: LiveEvent[]): Block[] {
  const blocks: Block[] = [];
  for (const event of events) {
    // "Using model …" repeats the settings shown under the message.
    if (event.kind === "status" && event.text?.startsWith("Using ")) continue;
    const step =
      event.kind === "tool_call" ||
      event.kind === "tool_result" ||
      event.kind === "approval_request" ||
      event.kind === "approval_resolved" ||
      event.kind === "status";
    const last = blocks.at(-1);
    if (step && last?.kind === "steps") last.events.push(event);
    else if (step)
      blocks.push({ kind: "steps", key: `s${event.seq}`, events: [event] });
    else blocks.push({ kind: "event", key: `e${event.seq}`, event });
  }
  return blocks;
}

function EventBlock({ event }: { event: LiveEvent }) {
  if (event.kind === "text")
    return <MarkdownContent content={event.text} empty="" />;
  if (event.kind === "thinking")
    return (
      <details className="group text-muted-foreground">
        <summary className="flex cursor-pointer list-none items-center gap-1.5 text-xs select-none hover:text-foreground">
          <Brain className="size-3.5" />
          Thought process
          <ChevronRight className="size-3.5 transition-transform group-open:rotate-90" />
        </summary>
        <p className="mt-2 border-l-2 pl-3 text-xs leading-5 whitespace-pre-wrap">
          {event.text}
        </p>
      </details>
    );
  if (event.kind === "error")
    return <p className="text-destructive">{event.text}</p>;
  return null;
}

function toolIcon(tool: string | undefined) {
  const name = (tool ?? "").toLowerCase();
  if (/bash|command|shell|exec/.test(name)) return SquareTerminal;
  if (/edit|write|patch|notebook/.test(name)) return FilePen;
  if (/read|view/.test(name)) return FileText;
  if (/grep|glob|search|find|ls/.test(name)) return Search;
  if (/web|fetch|url/.test(name)) return Globe;
  return Wrench;
}

function stepsTitle(calls: LiveEvent[]) {
  const tools = [...new Set(calls.map((call) => call.tool ?? "tool"))];
  const named = tools.slice(0, 3).join(", ");
  return `${calls.length === 1 ? "1 step" : `${calls.length} steps`} · ${named}${tools.length > 3 ? `, +${tools.length - 3}` : ""}`;
}

/** Consecutive tool calls, folded into one row like Claude's steps. */
function Steps({
  events,
  defaultOpen
}: {
  events: LiveEvent[];
  defaultOpen: boolean;
}) {
  const [open, setOpen] = useState(defaultOpen);
  useEffect(() => {
    if (defaultOpen) setOpen(true);
  }, [defaultOpen]);
  const calls = events.filter((event) => event.kind === "tool_call");
  const failures = new Map(
    events
      .filter((event) => event.kind === "tool_result" && event.is_error)
      .map((event) => [event.tool_call_id ?? "", event])
  );
  const notes = events.filter((event) => event.kind === "status" && event.text);
  // A settings change on its own reads as a plain line.
  if (!calls.length)
    return notes.length ? (
      <p className="text-xs text-muted-foreground">
        {notes.map((note) => note.text).join(" · ")}
      </p>
    ) : null;
  return (
    <div className="text-muted-foreground">
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen((value) => !value)}
        className="flex items-center gap-1.5 rounded-md text-xs select-none hover:text-foreground"
      >
        <Wrench className="size-3.5" />
        {stepsTitle(calls)}
        <ChevronRight
          className={cn("size-3.5 transition-transform", open && "rotate-90")}
        />
      </button>
      {open ? (
        <ul className="mt-2 flex flex-col gap-1.5 border-l-2 pl-3">
          {events.map((event) => {
            if (event.kind === "tool_call") {
              const Icon = toolIcon(event.tool);
              const failed = event.tool_call_id
                ? failures.get(event.tool_call_id)
                : undefined;
              return (
                <li key={event.seq} className="flex min-w-0 flex-col">
                  <span className="flex min-w-0 items-center gap-2 text-xs">
                    <Icon className="size-3.5 shrink-0" />
                    <span className="shrink-0 font-medium text-foreground/80">
                      {event.tool ?? "Tool"}
                    </span>
                    {event.summary ? (
                      <span className="truncate font-mono">
                        {event.summary}
                      </span>
                    ) : null}
                  </span>
                  {failed ? (
                    <span className="truncate pl-5.5 font-mono text-xs text-destructive">
                      {(failed.text ?? "Failed").split("\n")[0]}
                    </span>
                  ) : null}
                </li>
              );
            }
            if (event.kind === "status" && event.text)
              return (
                <li key={event.seq} className="text-xs">
                  {event.text}
                </li>
              );
            if (event.kind === "approval_resolved")
              return (
                <li key={event.seq} className="text-xs">
                  {event.tool ?? "Action"} {event.summary ?? "answered"}
                </li>
              );
            return null;
          })}
        </ul>
      ) : null}
    </div>
  );
}

function ApprovalPrompt({
  api,
  projectId,
  session,
  approval,
  canControl,
  onChange
}: {
  api: ApiClient;
  projectId: string;
  session: LiveSession;
  approval: LiveApproval;
  canControl: boolean;
  onChange: () => unknown;
}) {
  const resolve = useMutation({
    mutationFn: (decision: "allow" | "deny") =>
      api.resolveLiveApproval(
        projectId,
        approval.live_session_id,
        approval.id,
        decision
      ),
    onSettled: onChange
  });
  return (
    <div
      role="group"
      aria-label={`Allow ${approval.tool}?`}
      className="flex flex-col gap-3 rounded-2xl border bg-card p-4 shadow-sm"
    >
      <p className="flex items-center gap-2 font-medium">
        <ShieldAlert className="size-4 text-amber-600" />
        {harnessLabel(session.harness)} wants to use {approval.tool}
      </p>
      <pre className="overflow-x-auto rounded-lg bg-muted px-3 py-2 font-mono text-xs break-all whitespace-pre-wrap">
        {approval.summary}
      </pre>
      {canControl ? (
        <div className="flex justify-end gap-2">
          <Button
            size="sm"
            variant="ghost"
            disabled={resolve.isPending}
            onClick={() => resolve.mutate("deny")}
          >
            Deny
          </Button>
          <Button
            size="sm"
            disabled={resolve.isPending}
            onClick={() => resolve.mutate("allow")}
          >
            Allow
          </Button>
        </div>
      ) : (
        <p className="text-xs text-muted-foreground">
          Waiting for an owner or admin to answer.
        </p>
      )}
      {resolve.isError ? (
        <p className="text-xs text-destructive">{errorText(resolve.error)}</p>
      ) : null}
    </div>
  );
}

import { useEffect, useRef, useState } from "react";
import { Link } from "@tanstack/react-router";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { AlertTriangle, ArrowLeft, ArrowUp, Square } from "lucide-react";
import type {
  LiveApproval,
  LiveEvent,
  LiveSession,
  LiveTurn
} from "@orchestrat/protocol";
import { PageHeader, PageState } from "@/components/dashboard/page";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Label } from "@/components/ui/label";
import { MarkdownContent } from "@/features/coordination/markdown-content";
import { agentsQueryOptions } from "@/features/coordination/query-options";
import { DashboardApiError, type ApiClient } from "@/lib/api/client";
import {
  liveKeys,
  liveSessionQueryOptions,
  liveTurnEventsQueryOptions
} from "./query-options";
import {
  harnessLabel,
  modeLabel,
  sessionStatus,
  turnCost,
  turnOrigin,
  turnStatus
} from "./live-labels";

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

  return (
    <section className="dashboard-page">
      <Link
        to="/projects/$projectId/live"
        params={{ projectId }}
        className="inline-flex items-center gap-1.5 self-start text-sm text-muted-foreground hover:text-foreground"
      >
        <ArrowLeft className="size-4" /> Live sessions
      </Link>
      <PageHeader
        title={session.agent_name}
        description={`${harnessLabel(session.harness)} · ${modeLabel(session.mode)} · ${session.label}`}
        actions={<Badge variant={status.variant}>{status.label}</Badge>}
      />
      <div className="flex items-center gap-2">
        <Checkbox
          id="accept-agent-turns"
          checked={session.accepts_agent_turns}
          disabled={!canControl || closed || toggle.isPending}
          onCheckedChange={(value) => toggle.mutate(value === true)}
        />
        <Label htmlFor="accept-agent-turns" className="font-normal">
          Other agents can send this session turns
        </Label>
      </div>
      {toggle.isError ? (
        <p className="text-sm text-destructive">{errorText(toggle.error)}</p>
      ) : null}

      <ol className="flex flex-col gap-4" aria-label="Turns">
        {turns.length === 0 ? (
          <li className="text-sm text-muted-foreground">
            No turns yet. Send a message below, or type in the terminal.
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
        <p className="text-sm text-muted-foreground">
          This session has ended. Run the agent again with orchestrat to start a
          new one.
        </p>
      ) : canControl ? (
        <Composer
          api={api}
          projectId={projectId}
          session={session}
          onSent={refresh}
        />
      ) : (
        <p className="text-sm text-muted-foreground">
          Only project owners and admins can send turns to this session.
        </p>
      )}
    </section>
  );
}

function Composer({
  api,
  projectId,
  session,
  onSent
}: {
  api: ApiClient;
  projectId: string;
  session: LiveSession;
  onSent: () => unknown;
}) {
  const [prompt, setPrompt] = useState("");
  const input = useRef<HTMLTextAreaElement>(null);
  // Grow with the text, up to the max height, like a chat box.
  useEffect(() => {
    const element = input.current;
    if (!element) return;
    element.style.height = "auto";
    element.style.height = `${element.scrollHeight}px`;
  }, [prompt]);
  const send = useMutation({
    mutationFn: (text: string) =>
      api.startLiveTurn(projectId, session.id, text),
    onSuccess: () => {
      setPrompt("");
      void onSent();
    }
  });
  const submit = () => {
    const text = prompt.trim();
    if (text && !send.isPending) send.mutate(text);
  };
  const hint =
    session.mode === "tui"
      ? "The agent runs in its own terminal, so your message is delivered when it finishes its current turn."
      : session.status === "running" || session.queued_turns > 0
        ? "The agent is busy. Your message runs after the turns ahead of it."
        : session.status === "offline"
          ? "The terminal isn’t responding. Your message waits until it reconnects."
          : "Enter to send, Shift + Enter for a new line";
  const canSend = Boolean(prompt.trim()) && !send.isPending;
  return (
    <form
      className="sticky bottom-0 z-10 -mx-1 bg-gradient-to-t from-background from-70% to-transparent px-1 pt-6 pb-4"
      onSubmit={(event) => {
        event.preventDefault();
        submit();
      }}
    >
      <div className="rounded-2xl border bg-card shadow-sm transition-shadow focus-within:border-ring focus-within:shadow-md focus-within:ring-3 focus-within:ring-ring/20">
        <Label htmlFor="live-prompt" className="sr-only">
          Message {session.agent_name}
        </Label>
        <textarea
          id="live-prompt"
          data-slot="live-composer-input"
          ref={input}
          value={prompt}
          maxLength={32_000}
          rows={1}
          placeholder={`Reply to ${session.agent_name}…`}
          className="block max-h-60 min-h-12 w-full resize-none bg-transparent px-4 pt-3.5 pb-1 text-sm leading-6 outline-none placeholder:text-muted-foreground"
          onChange={(event) => setPrompt(event.target.value)}
          onKeyDown={(event) => {
            // Enter sends; Shift+Enter adds a line. Not while composing (IME).
            if (
              event.key === "Enter" &&
              !event.shiftKey &&
              !event.nativeEvent.isComposing
            ) {
              event.preventDefault();
              submit();
            }
          }}
        />
        <div className="flex items-center justify-between gap-3 px-3 pb-2.5">
          <p className="min-w-0 truncate pl-1 text-xs text-muted-foreground">
            {send.isError ? (
              <span className="text-destructive">{errorText(send.error)}</span>
            ) : (
              hint
            )}
          </p>
          <Button
            type="submit"
            size="icon"
            aria-label="Send"
            disabled={!canSend}
            className="size-8 shrink-0 rounded-full"
          >
            <ArrowUp className="size-4" />
          </Button>
        </div>
      </div>
    </form>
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
  const interrupt = useMutation({
    mutationFn: () => api.interruptLiveTurn(projectId, session.id, turn.id),
    onSettled: onChange
  });
  const status = turnStatus(turn.status);
  const cost = turnCost(turn);
  const end = useRef<HTMLDivElement>(null);
  const count = events.data?.events.length ?? 0;
  useEffect(() => {
    if (running && count) end.current?.scrollIntoView?.({ block: "nearest" });
  }, [running, count]);

  return (
    <li className="flex flex-col gap-3 rounded-xl border p-4">
      <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
        <span>{turnOrigin(turn, agentName)}</span>
        <span aria-hidden="true">·</span>
        <time dateTime={turn.created_at}>
          {new Date(turn.created_at).toLocaleTimeString([], {
            hour: "numeric",
            minute: "2-digit"
          })}
        </time>
        <Badge variant={status.variant}>{status.label}</Badge>
        {turn.interrupt_requested && running ? <span>Stopping…</span> : null}
        {cost ? <span className="ml-auto">{cost}</span> : null}
      </div>
      <p className="rounded-lg bg-muted px-3 py-2 text-sm whitespace-pre-wrap">
        {turn.prompt}
      </p>
      {events.data ? <EventList events={events.data.events} /> : null}
      {events.isError ? (
        <p className="text-sm text-destructive">
          We couldn’t load this turn’s activity.
        </p>
      ) : null}
      {approvals.map((approval) => (
        <ApprovalCard
          key={approval.id}
          api={api}
          projectId={projectId}
          approval={approval}
          canControl={canControl}
          onChange={onChange}
        />
      ))}
      {turn.status === "failed" && turn.error ? (
        <p className="text-sm text-destructive">{turn.error}</p>
      ) : null}
      {running && canControl ? (
        <Button
          variant="outline"
          size="sm"
          className="self-start"
          disabled={turn.interrupt_requested || interrupt.isPending}
          onClick={() => interrupt.mutate()}
        >
          <Square /> Interrupt
        </Button>
      ) : null}
      <div ref={end} />
    </li>
  );
}

function EventList({ events }: { events: LiveEvent[] }) {
  if (!events.length) return null;
  return (
    <div className="flex flex-col gap-2">
      {events.map((event) => (
        <EventRow key={event.seq} event={event} />
      ))}
    </div>
  );
}

function EventRow({ event }: { event: LiveEvent }) {
  switch (event.kind) {
    case "text":
      return <MarkdownContent content={event.text} empty="" />;
    case "thinking":
      return (
        <details className="text-xs text-muted-foreground">
          <summary className="cursor-pointer">Thinking</summary>
          <p className="mt-1 whitespace-pre-wrap">{event.text}</p>
        </details>
      );
    case "tool_call":
      return (
        <p className="truncate font-mono text-xs text-muted-foreground">
          ▸ {event.tool ?? "tool"}
          {event.summary ? `  ${event.summary}` : ""}
        </p>
      );
    case "tool_result":
      return event.is_error ? (
        <p className="truncate pl-4 font-mono text-xs text-destructive">
          ✗ {(event.text ?? "failed").split("\n")[0]}
        </p>
      ) : null;
    case "approval_request":
    case "approval_resolved":
    case "status":
      return event.text ? (
        <p className="text-xs text-muted-foreground">{event.text}</p>
      ) : null;
    case "error":
      return <p className="text-sm text-destructive">{event.text}</p>;
    default:
      return null;
  }
}

function ApprovalCard({
  api,
  projectId,
  approval,
  canControl,
  onChange
}: {
  api: ApiClient;
  projectId: string;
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
    <Alert>
      <AlertTriangle />
      <AlertTitle>Allow {approval.tool}?</AlertTitle>
      <AlertDescription>
        <p className="font-mono text-xs break-all">{approval.summary}</p>
        {canControl ? (
          <div className="mt-2 flex gap-2">
            <Button
              size="sm"
              disabled={resolve.isPending}
              onClick={() => resolve.mutate("allow")}
            >
              Allow
            </Button>
            <Button
              size="sm"
              variant="outline"
              disabled={resolve.isPending}
              onClick={() => resolve.mutate("deny")}
            >
              Deny
            </Button>
          </div>
        ) : (
          <p className="mt-1">Waiting for an owner or admin to answer.</p>
        )}
        {resolve.isError ? (
          <p className="mt-1 text-destructive">{errorText(resolve.error)}</p>
        ) : null}
      </AlertDescription>
    </Alert>
  );
}

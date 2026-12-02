import { Link } from "@tanstack/react-router";
import { useQuery } from "@tanstack/react-query";
import { SquareTerminal } from "lucide-react";
import { PageHeader, PageState } from "@/components/dashboard/page";
import {
  Empty,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle
} from "@/components/ui/empty";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import type { ApiClient } from "@/lib/api/client";
import { cn } from "@/lib/cn";
import { AgentLogo, StatusDot } from "./agent-logo";
import { liveSessionsQueryOptions } from "./query-options";
import { UsageView } from "./live-usage";
import { harnessLabel, sessionStatus } from "./live-labels";

const DESCRIPTION =
  "Coding agents started through Orchestrat, such as orchestrat claude, codex or gemini. Open one to chat with it, watch its work and answer its approvals.";

export function LiveSessionsPage({
  api,
  projectId
}: {
  api: ApiClient;
  projectId: string;
}) {
  const sessions = useQuery(liveSessionsQueryOptions(api, projectId));
  if (sessions.isPending)
    return <PageState title="Live" message="Loading live sessions…" />;
  if (sessions.isError)
    return (
      <PageState
        error
        title="Live sessions unavailable"
        message="We couldn’t load live sessions. Check your connection and try again."
        onRetry={() => sessions.refetch()}
      />
    );
  // Running sessions first; only the most recent ended ones.
  const active = sessions.data.live_sessions.filter(
    (session) => session.status !== "closed"
  );
  const ended = sessions.data.live_sessions
    .filter((session) => session.status === "closed")
    .slice(0, 6);
  const items = [...active, ...ended];
  return (
    <section className="mx-auto flex w-full max-w-3xl flex-col gap-6 p-4 sm:p-6 lg:p-8">
      <PageHeader title="Live" description={DESCRIPTION} />
      <Tabs defaultValue="sessions" className="gap-6">
        <TabsList variant="line" aria-label="Live views">
          <TabsTrigger value="sessions">Sessions</TabsTrigger>
          <TabsTrigger value="usage">Usage</TabsTrigger>
        </TabsList>
        <TabsContent value="sessions">
          {items.length === 0 ? (
            <Empty className="border">
              <EmptyHeader>
                <EmptyMedia variant="icon">
                  <SquareTerminal />
                </EmptyMedia>
                <EmptyTitle>No live sessions</EmptyTitle>
                <EmptyDescription>
                  Run <code>orchestrat claude</code>,{" "}
                  <code>orchestrat codex</code> or another agent, like{" "}
                  <code>orchestrat gemini</code>, in a connected checkout. The
                  session shows up here while it runs.
                </EmptyDescription>
              </EmptyHeader>
            </Empty>
          ) : (
            <ul className="-mx-2 flex flex-col">
              {items.map((session) => {
                const status = sessionStatus(session);
                return (
                  <li key={session.id}>
                    <Link
                      to="/projects/$projectId/live/$liveSessionId"
                      params={{ projectId, liveSessionId: session.id }}
                      className={cn(
                        "flex items-center gap-3 rounded-xl px-2 py-3 outline-none transition-colors hover:bg-muted/60 focus-visible:ring-3 focus-visible:ring-ring/50",
                        session.status === "closed" && "opacity-60"
                      )}
                    >
                      <AgentLogo harness={session.harness} className="size-8" />
                      <span className="flex min-w-0 flex-1 flex-col">
                        <span className="truncate text-sm font-medium">
                          {session.agent_name}
                        </span>
                        <span className="truncate text-xs text-muted-foreground">
                          {harnessLabel(session.harness)} in {session.label}
                          {session.mode === "tui" ? " · its own terminal" : ""}
                          {session.queued_turns
                            ? ` · ${session.queued_turns} queued`
                            : ""}
                        </span>
                      </span>
                      <span className="flex shrink-0 items-center gap-1.5 text-xs text-muted-foreground">
                        <StatusDot status={session.status} />
                        {status.label}
                      </span>
                    </Link>
                  </li>
                );
              })}
            </ul>
          )}
        </TabsContent>
        <TabsContent value="usage">
          <UsageView api={api} projectId={projectId} />
        </TabsContent>
      </Tabs>
    </section>
  );
}

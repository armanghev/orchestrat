import { Link } from "@tanstack/react-router";
import { useQuery } from "@tanstack/react-query";
import { SquareTerminal } from "lucide-react";
import { PageHeader, PageState } from "@/components/dashboard/page";
import { Badge } from "@/components/ui/badge";
import {
  Card,
  CardDescription,
  CardHeader,
  CardTitle
} from "@/components/ui/card";
import {
  Empty,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle
} from "@/components/ui/empty";
import type { ApiClient } from "@/lib/api/client";
import { liveSessionsQueryOptions } from "./query-options";
import { harnessLabel, modeLabel, sessionStatus } from "./live-labels";

const DESCRIPTION =
  "Coding agents started with orchestrat claude or orchestrat codex. Open one to chat with it, watch its work and answer its approvals.";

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
    <section className="dashboard-page">
      <PageHeader title="Live" description={DESCRIPTION} />
      {items.length === 0 ? (
        <Empty className="border">
          <EmptyHeader>
            <EmptyMedia variant="icon">
              <SquareTerminal />
            </EmptyMedia>
            <EmptyTitle>No live sessions</EmptyTitle>
            <EmptyDescription>
              Run <code>orchestrat claude</code> or{" "}
              <code>orchestrat codex</code> in a connected checkout. The session
              shows up here while it runs.
            </EmptyDescription>
          </EmptyHeader>
        </Empty>
      ) : (
        <div className="grid gap-3 sm:grid-cols-2">
          {items.map((session) => {
            const status = sessionStatus(session);
            return (
              <Link
                key={session.id}
                to="/projects/$projectId/live/$liveSessionId"
                params={{ projectId, liveSessionId: session.id }}
                className="rounded-xl outline-none focus-visible:ring-3 focus-visible:ring-ring/50"
              >
                <Card className="h-full transition-colors hover:bg-muted/40">
                  <CardHeader>
                    <CardTitle className="flex items-center gap-2">
                      {session.agent_name}
                      <Badge variant={status.variant}>{status.label}</Badge>
                    </CardTitle>
                    <CardDescription>
                      {harnessLabel(session.harness)} ·{" "}
                      {modeLabel(session.mode)} · {session.label}
                      {session.queued_turns
                        ? ` · ${session.queued_turns} queued`
                        : ""}
                    </CardDescription>
                  </CardHeader>
                </Card>
              </Link>
            );
          })}
        </div>
      )}
    </section>
  );
}

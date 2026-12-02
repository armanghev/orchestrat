import { useState } from "react";
import { Bot, Search, HeartPulse } from "lucide-react";
import { PageState, StatusBadge } from "@/components/dashboard/page";
import { TopToolbarActions } from "@/components/app-shell/app-shell";
import {
  Table,
  TableHeader,
  TableBody,
  TableRow,
  TableHead,
  TableCell
} from "@/components/ui/table";
import { relativeTime } from "@/features/attention/attention-copy";
import {
  activityTaskId,
  activityVerb
} from "@/features/coordination/activity-copy";
import { Badge } from "@/components/ui/badge";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import {
  Empty,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
  EmptyDescription
} from "@/components/ui/empty";
import {
  InputGroup,
  InputGroupInput,
  InputGroupAddon
} from "@/components/ui/input-group";
import { useQuery } from "@tanstack/react-query";
import { createFileRoute } from "@tanstack/react-router";
import {
  agentPresenceQueryOptions,
  agentsQueryOptions,
  allBranchEventsQueryOptions,
  tasksQueryOptions
} from "@/features/coordination/query-options";
import { useBranch } from "@/features/branches/branch-context";
import { derivePresence } from "@/features/agents/presence";
import { agentAttentionQueryOptions } from "@/features/attention/query-options";
import { AgentAttentionLine } from "@/features/attention/agent-attention-line";
import { PingDialog } from "@/features/attention/ping-dialog";
import { DashboardApiError } from "@/lib/api/client";

export const Route = createFileRoute(
  "/_authenticated/projects/$projectId/agents"
)({ component: AgentsRoute });

function AgentsRoute() {
  const { projectId } = Route.useParams();
  const [search, setSearch] = useState("");
  const { api } = Route.useRouteContext();
  const { branchId, branchName, readOnly } = useBranch();
  // Every project agent is listed whichever branch it works on.
  const agents = useQuery(agentsQueryOptions(api, projectId));
  const attention = useQuery(agentAttentionQueryOptions(api, projectId));
  const presence = useQuery(agentPresenceQueryOptions(api, projectId));
  const tasks = useQuery(tasksQueryOptions(api, projectId, branchId));
  const events = useQuery(allBranchEventsQueryOptions(api, projectId));
  if (agents.isPending || presence.isPending)
    return <PageState title="Agents" message="Loading agents…" />;
  if (agents.isError || presence.isError)
    return (
      <PageState
        error
        title="Agents unavailable"
        message={
          agents.error instanceof DashboardApiError &&
          agents.error.kind === "PERMISSION_DENIED"
            ? "You don’t have permission to view agents."
            : "We couldn’t load agents. Check your connection and try again."
        }
      />
    );
  const byAgent = new Map(
    presence.data.agents.map((item) => [item.agent_id, item])
  );
  const recent = [...(events.data?.events ?? [])]
    .filter(
      (event) =>
        !event.type.startsWith("tool.") && !event.type.includes("telemetry")
    )
    .sort((left, right) => right.id - left.id);
  const filtered = agents.data.agents.filter((agent) =>
    agent.name.toLowerCase().includes(search.trim().toLowerCase())
  );
  const taskById = new Map(
    (tasks.data?.tasks ?? []).map((task) => [task.id, task])
  );
  const attentionByAgent = new Map(
    (attention.data?.agents ?? []).map((item) => [item.agent_id, item])
  );
  const now = Date.now();
  const activityTaskKey = (event: (typeof recent)[number]) => {
    const id = activityTaskId(event);
    return id ? taskById.get(id)?.key : undefined;
  };
  const online = presence.data.agents.filter(
    (item) => derivePresence(item.status, item.last_heartbeat_at) === "online"
  ).length;
  return (
    <section className="dashboard-page" aria-label="Project agents">
      <TopToolbarActions>
        <Badge variant="outline">
          {online} online · {agents.data.agents.length} total
        </Badge>
      </TopToolbarActions>
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h2 className="text-sm font-medium">Agent directory</h2>
        <InputGroup className="w-full sm:w-64">
          <InputGroupInput
            aria-label="Search agents"
            placeholder="Search agents…"
            value={search}
            onChange={(event) => setSearch(event.target.value)}
          />
          <InputGroupAddon>
            <Search />
          </InputGroupAddon>
        </InputGroup>
      </div>
      {attention.isError && !attention.data ? (
        <Alert>
          <AlertDescription className="flex flex-wrap items-center gap-2">
            Agent status couldn’t be loaded.
            <Button
              type="button"
              size="xs"
              variant="outline"
              onClick={() => void attention.refetch()}
            >
              Retry
            </Button>
          </AlertDescription>
        </Alert>
      ) : null}
      {!filtered.length ? (
        <Empty className="min-h-80 border">
          <EmptyHeader>
            <EmptyMedia variant="icon">
              <Bot />
            </EmptyMedia>
            <EmptyTitle>
              {agents.data.agents.length
                ? "No matching agents"
                : "Bring your agents together"}
            </EmptyTitle>
            <EmptyDescription>
              {agents.data.agents.length
                ? "Try searching for another agent name."
                : "No agents are connected to this project. Connect a runtime through the Orchestrat CLI to get started."}
            </EmptyDescription>
          </EmptyHeader>
        </Empty>
      ) : (
        <div className="overflow-x-auto rounded-xl ring-1 ring-foreground/10">
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead className="pl-4">Agent</TableHead>
                <TableHead>Presence</TableHead>
                <TableHead>Status</TableHead>
                <TableHead>Current task</TableHead>
                <TableHead className="hidden xl:table-cell">
                  Recent activity
                </TableHead>
                <TableHead>Heartbeat</TableHead>
                <TableHead className="pr-4">
                  <span className="sr-only">Actions</span>
                </TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {filtered.map((agent) => {
                const item = byAgent.get(agent.id);
                const state = item
                  ? derivePresence(item.status, item.last_heartbeat_at)
                  : "offline";
                const activity = recent.find(
                  (event) => event.actor_agent_id === agent.id
                );
                const task = item?.current_task_id
                  ? taskById.get(item.current_task_id)
                  : null;
                const elsewhere =
                  item?.branch_id && item.branch_id !== branchId
                    ? (branchName(item.branch_id) ?? "another branch")
                    : null;
                return (
                  <TableRow key={agent.id}>
                    <TableCell className="pl-4">
                      <h2 className="font-medium" title={agent.name}>
                        {agent.name}
                      </h2>
                      {state === "online" && elsewhere ? (
                        <p className="text-xs text-muted-foreground">
                          On {elsewhere}
                        </p>
                      ) : null}
                    </TableCell>
                    <TableCell>
                      <StatusBadge status={state} />
                    </TableCell>
                    <TableCell className="whitespace-normal">
                      {agent.status === "active" ? (
                        <AgentAttentionLine
                          loading={attention.isPending}
                          attention={
                            attention.isPending
                              ? undefined
                              : (attentionByAgent.get(agent.id) ?? null)
                          }
                        />
                      ) : (
                        <p className="text-sm text-muted-foreground">
                          Revoked agents have no status.
                        </p>
                      )}
                    </TableCell>
                    <TableCell className="max-w-80 truncate">
                      {task ? (
                        <span title={task.title}>
                          <span className="font-mono text-xs text-muted-foreground">
                            {task.key}
                          </span>{" "}
                          {task.title}
                        </span>
                      ) : item?.current_task_id && elsewhere ? (
                        `A task on ${elsewhere}`
                      ) : item?.current_task_id ? (
                        <span className="font-mono text-xs">
                          {item.current_task_id}
                        </span>
                      ) : (
                        <span className="text-muted-foreground">Idle</span>
                      )}
                    </TableCell>
                    <TableCell className="hidden text-muted-foreground xl:table-cell">
                      {activity ? (
                        <span>
                          {activityVerb(activity.type, activity.payload)}{" "}
                          <span className="font-mono text-xs">
                            {activityTaskKey(activity)}
                          </span>{" "}
                          · {relativeTime(activity.occurred_at, now)}
                        </span>
                      ) : (
                        "None recorded"
                      )}
                    </TableCell>
                    <TableCell className="text-xs text-muted-foreground">
                      <span className="flex items-center gap-1.5">
                        <HeartPulse className="size-3.5" aria-hidden="true" />
                        {item?.last_heartbeat_at
                          ? heartbeatAge(item.last_heartbeat_at)
                          : "No heartbeat"}
                      </span>
                    </TableCell>
                    <TableCell className="pr-4 text-right">
                      {!readOnly ? (
                        <PingDialog
                          api={api}
                          projectId={projectId}
                          defaultRecipient={{ type: "agent", id: agent.id }}
                          disabled={agent.status !== "active"}
                          triggerLabel={`Ping ${agent.name}`}
                        />
                      ) : null}
                    </TableCell>
                  </TableRow>
                );
              })}
            </TableBody>
          </Table>
        </div>
      )}
    </section>
  );
}

function heartbeatAge(value: string) {
  const seconds = Math.max(
    0,
    Math.round((Date.now() - Date.parse(value)) / 1000)
  );
  return seconds < 60 ? `${seconds}s ago` : `${Math.round(seconds / 60)}m ago`;
}

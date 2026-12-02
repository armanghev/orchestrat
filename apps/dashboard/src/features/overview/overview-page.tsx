import { useQuery } from "@tanstack/react-query";
import { Link, useRouter } from "@tanstack/react-router";
import { ArrowUpRight, Bot, CircleCheck, Scale, Timer } from "lucide-react";
import type { ProjectContext } from "@/features/hierarchy/catalog";
import {
  agentPresenceQueryOptions,
  agentsQueryOptions,
  projectEventsQueryOptions,
  tasksQueryOptions
} from "@/features/coordination/query-options";
import { derivePresence, onBranch } from "@/features/agents/presence";
import { relativeTime } from "@/features/attention/attention-copy";
import {
  activitySuffix,
  activityTaskId,
  activityVerb
} from "@/features/coordination/activity-copy";
import { useBranch } from "@/features/branches/branch-context";
import { DashboardApiError } from "@/lib/api/client";
import { PageState, StatusBadge } from "@/components/dashboard/page";
import { Button } from "@/components/ui/button";
import {
  Card,
  CardHeader,
  CardTitle,
  CardDescription,
  CardAction,
  CardContent
} from "@/components/ui/card";
import {
  Empty,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
  EmptyDescription
} from "@/components/ui/empty";
import { Progress } from "@/components/ui/progress";
import {
  Table,
  TableHeader,
  TableBody,
  TableRow,
  TableHead,
  TableCell
} from "@/components/ui/table";

export function OverviewPage({ context }: { context: ProjectContext }) {
  const { project } = context;
  const { api } = useRouter().options.context;
  const { branchId, branch } = useBranch();
  const tasks = useQuery(tasksQueryOptions(api, project.id, branchId));
  const agents = useQuery(agentsQueryOptions(api, project.id));
  const presence = useQuery(agentPresenceQueryOptions(api, project.id));
  const events = useQuery(projectEventsQueryOptions(api, project.id, branchId));
  const loading =
    tasks.isPending ||
    agents.isPending ||
    presence.isPending ||
    events.isPending;
  const error = tasks.error ?? agents.error ?? presence.error ?? events.error;
  if (loading)
    return <PageState title="Overview" message="Loading project overview…" />;
  if (error)
    return (
      <PageState
        title="Overview unavailable"
        error
        message={
          error instanceof DashboardApiError &&
          error.kind === "PERMISSION_DENIED"
            ? "You don’t have permission to view this project."
            : "We couldn’t load your project. Check your connection and try again."
        }
        onRetry={() =>
          Promise.all([
            tasks.refetch(),
            agents.refetch(),
            presence.refetch(),
            events.refetch()
          ])
        }
      />
    );

  const taskCards = tasks.data!.tasks;
  const taskById = new Map(taskCards.map((task) => [task.id, task]));
  const agentById = new Map(
    agents.data!.agents.map((agent) => [agent.id, agent])
  );
  // Only agents working on this branch.
  const online = presence.data!.agents.filter(
    (item) =>
      derivePresence(item.status, item.last_heartbeat_at) === "online" &&
      onBranch(item, branchId)
  );
  const working = online.filter((item) => item.current_task_id !== null);
  const active = taskCards.filter(
    (task) => task.status === "claimed" || task.status === "in_progress"
  ).length;
  const completed = taskCards.filter((task) => task.status === "done").length;
  const needingAttention = taskCards.filter(
    (task) => task.status === "blocked" || task.status === "review"
  );
  const completion = taskCards.length
    ? Math.round((completed / taskCards.length) * 100)
    : 0;
  const meaningfulEvents = events
    .data!.events.filter(
      (event) =>
        !event.type.startsWith("tool.") && !event.type.includes("telemetry")
    )
    .slice(-40)
    .reverse();
  const now = Date.now();

  const openDecisions = branch.open_decision_count;
  return (
    <section className="dashboard-page" aria-label="Project overview">
      {openDecisions ? (
        <Card>
          <CardHeader>
            <CardTitle>
              <h2 className="flex items-center gap-2">
                <Scale
                  className="size-4 text-muted-foreground"
                  aria-hidden="true"
                />
                Needs your decision
              </h2>
            </CardTitle>
            <CardDescription>
              {openDecisions === 1
                ? "A merge left 1 conflict on this branch for a person to settle."
                : `Merges left ${openDecisions} conflicts on this branch for a person to settle.`}
            </CardDescription>
            <CardAction>
              <Button asChild variant="outline" size="sm">
                <Link
                  to="/projects/$projectId/decisions"
                  params={{ projectId: project.id }}
                >
                  Review decisions
                </Link>
              </Button>
            </CardAction>
          </CardHeader>
        </Card>
      ) : null}
      <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-4">
        {[
          {
            label: "Online agents",
            value: online.length,
            detail: `${working.length} working · ${online.length - working.length} idle`
          },
          {
            label: "Active tasks",
            value: active,
            detail: "Claimed or in progress"
          },
          {
            label: "Needs attention",
            value: needingAttention.length,
            detail: "Blocked or waiting for review"
          },
          {
            label: "Completed tasks",
            value: completed,
            detail: `${taskCards.length} tasks on this branch`
          }
        ].map(({ label, value, detail }) => (
          <Card key={label} size="sm" className="metric-card">
            <CardHeader>
              <CardDescription>{label}</CardDescription>
            </CardHeader>
            <CardContent>
              <p className="text-2xl font-semibold tabular-nums tracking-tight">
                {value}
              </p>
              <p className="mt-1 text-xs text-muted-foreground">{detail}</p>
            </CardContent>
          </Card>
        ))}
      </div>
      <div className="grid gap-6 2xl:grid-cols-[minmax(0,2fr)_minmax(0,1fr)]">
        <div className="flex min-w-0 flex-col gap-6">
          <Card>
            <CardHeader>
              <CardTitle>
                <h2>Current agent work</h2>
              </CardTitle>
              <CardAction>
                <Button
                  asChild
                  variant="ghost"
                  size="icon"
                  aria-label="View all agents"
                >
                  <Link
                    to="/projects/$projectId/agents"
                    params={{ projectId: project.id }}
                  >
                    <ArrowUpRight />
                  </Link>
                </Button>
              </CardAction>
            </CardHeader>
            <CardContent>
              {online.length ? (
                <Table>
                  <TableHeader>
                    <TableRow>
                      <TableHead>Agent</TableHead>
                      <TableHead>Task</TableHead>
                      <TableHead>Status</TableHead>
                      <TableHead className="hidden lg:table-cell">
                        Started
                      </TableHead>
                      <TableHead className="hidden lg:table-cell">
                        Heartbeat
                      </TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {online.map((item) => {
                      const task = item.current_task_id
                        ? taskById.get(item.current_task_id)
                        : undefined;
                      return (
                        <TableRow key={item.agent_id}>
                          <TableCell className="font-medium">
                            {agentById.get(item.agent_id)?.name ??
                              "Unknown agent"}
                          </TableCell>
                          <TableCell className="max-w-0 w-full">
                            {task ? (
                              <Link
                                to="/projects/$projectId/tasks"
                                params={{ projectId: project.id }}
                                search={{ task: task.id }}
                                className="flex min-w-0 items-baseline gap-2 hover:underline underline-offset-4"
                                title={task.title}
                              >
                                <span className="shrink-0 font-mono text-xs text-muted-foreground">
                                  {task.key}
                                </span>
                                <span className="truncate">{task.title}</span>
                              </Link>
                            ) : (
                              <span className="text-muted-foreground">
                                Idle
                              </span>
                            )}
                          </TableCell>
                          <TableCell>
                            {task ? <StatusBadge status={task.status} /> : null}
                          </TableCell>
                          <TableCell className="hidden text-xs text-muted-foreground lg:table-cell">
                            {task?.started_at
                              ? relativeTime(task.started_at, now)
                              : "—"}
                          </TableCell>
                          <TableCell className="hidden text-xs text-muted-foreground lg:table-cell">
                            {item.last_heartbeat_at
                              ? relativeTime(item.last_heartbeat_at, now)
                              : "—"}
                          </TableCell>
                        </TableRow>
                      );
                    })}
                  </TableBody>
                </Table>
              ) : (
                <Empty className="min-h-48">
                  <EmptyHeader>
                    <EmptyMedia variant="icon">
                      <Bot />
                    </EmptyMedia>
                    <EmptyTitle>No agents online</EmptyTitle>
                    <EmptyDescription>
                      Agents show up here once they connect to this branch.
                    </EmptyDescription>
                  </EmptyHeader>
                </Empty>
              )}
            </CardContent>
          </Card>
          <div className="grid gap-6 xl:grid-cols-2">
            <Card>
              <CardHeader>
                <CardTitle>
                  <h2>Work at a glance</h2>
                </CardTitle>
              </CardHeader>
              <CardContent className="flex flex-col gap-5">
                <div className="flex items-end justify-between">
                  <div>
                    <p className="text-3xl font-semibold tracking-tight">
                      {completion}%
                    </p>
                    <p className="mt-1 text-xs text-muted-foreground">
                      of tasks completed
                    </p>
                  </div>
                  <span className="text-xs text-muted-foreground">
                    {completed} of {taskCards.length}
                  </span>
                </div>
                <Progress
                  value={completion}
                  aria-label="Task completion"
                  className="h-2"
                />
                <dl className="grid grid-cols-4 gap-4">
                  {[
                    {
                      label: "Queued",
                      value: taskCards.filter(
                        (task) =>
                          task.status === "backlog" || task.status === "ready"
                      ).length
                    },
                    { label: "Active", value: active },
                    {
                      label: "Blocked",
                      value: taskCards.filter(
                        (task) => task.status === "blocked"
                      ).length
                    },
                    {
                      label: "Review",
                      value: taskCards.filter(
                        (task) => task.status === "review"
                      ).length
                    }
                  ].map(({ label, value }) => (
                    <div
                      key={label}
                      className={`pl-3 ${label == "Queued" ? "" : "border-l-2"}`}
                    >
                      <dt className="text-xs text-muted-foreground">{label}</dt>
                      <dd className="mt-1 text-lg font-medium">{value}</dd>
                    </div>
                  ))}
                </dl>
                <CompletedPerDay tasks={taskCards} now={now} />
              </CardContent>
            </Card>
            <Card>
              <CardHeader>
                <CardTitle>
                  <h2>Tasks needing attention</h2>
                </CardTitle>
              </CardHeader>
              <CardContent>
                {needingAttention.length ? (
                  <ul className="flex flex-col divide-y">
                    {needingAttention.map((task) => (
                      <li
                        key={task.id}
                        className="flex items-center justify-between gap-3 py-2.5 first:pt-0"
                      >
                        <Link
                          to="/projects/$projectId/tasks"
                          params={{ projectId: project.id }}
                          search={{ task: task.id }}
                          className="min-w-0 hover:underline underline-offset-4"
                        >
                          <p className="font-mono text-xs text-muted-foreground">
                            {task.key} · {relativeTime(task.updated_at, now)}
                            {task.unresolved_blocker_count
                              ? ` · ${task.unresolved_blocker_count} open blocker${task.unresolved_blocker_count === 1 ? "" : "s"}`
                              : ""}
                          </p>
                          <p
                            className="mt-0.5 truncate font-medium"
                            title={task.title}
                          >
                            {task.title}
                          </p>
                        </Link>
                        <StatusBadge status={task.status} />
                      </li>
                    ))}
                  </ul>
                ) : (
                  <Empty className="min-h-40">
                    <EmptyHeader>
                      <EmptyMedia variant="icon">
                        <CircleCheck />
                      </EmptyMedia>
                      <EmptyTitle>You’re all caught up</EmptyTitle>
                      <EmptyDescription>
                        Nothing needs attention right now.
                      </EmptyDescription>
                    </EmptyHeader>
                  </Empty>
                )}
              </CardContent>
            </Card>
          </div>
        </div>
        <Card className="min-w-0">
          <CardHeader>
            <CardTitle>
              <h2>Recent activity</h2>
            </CardTitle>
            <CardAction>
              <Button
                asChild
                variant="ghost"
                size="icon"
                aria-label="View all activity"
              >
                <Link
                  to="/projects/$projectId/activity"
                  params={{ projectId: project.id }}
                >
                  <ArrowUpRight />
                </Link>
              </Button>
            </CardAction>
          </CardHeader>
          {/* On wide screens the feed fills the column next to it and scrolls. */}
          <CardContent className="max-h-96 overflow-auto 2xl:relative 2xl:max-h-none 2xl:flex-1 2xl:overflow-visible">
            {meaningfulEvents.length ? (
              <ol className="flex flex-col divide-y 2xl:absolute 2xl:inset-0 2xl:overflow-auto 2xl:px-(--card-spacing)">
                {meaningfulEvents.map((event) => {
                  const taskId = activityTaskId(event);
                  const actor = event.actor_agent_id
                    ? agentById.get(event.actor_agent_id)?.name
                    : undefined;
                  return (
                    <li
                      key={event.id}
                      className="flex items-baseline justify-between gap-3 py-2.5 first:pt-0 last:pb-0"
                    >
                      <p
                        className={`min-w-0 truncate text-sm ${actor ? "" : "first-letter:uppercase"}`}
                      >
                        {actor ? `${actor} ` : ""}
                        {activityVerb(event.type, event.payload)}{" "}
                        <span className="font-mono text-xs">
                          {taskId ? taskById.get(taskId)?.key : ""}
                        </span>
                        {activitySuffix(event, (participant) =>
                          participant.type === "agent"
                            ? agentById.get(participant.id)?.name
                            : undefined
                        )}
                      </p>
                      <time
                        dateTime={event.occurred_at}
                        title={new Date(event.occurred_at).toLocaleString()}
                        className="shrink-0 text-xs text-muted-foreground tabular-nums"
                      >
                        {relativeTime(event.occurred_at, now)}
                      </time>
                    </li>
                  );
                })}
              </ol>
            ) : (
              <Empty className="min-h-48">
                <EmptyHeader>
                  <EmptyMedia variant="icon">
                    <Timer />
                  </EmptyMedia>
                  <EmptyTitle>A fresh start</EmptyTitle>
                  <EmptyDescription>No recent activity.</EmptyDescription>
                </EmptyHeader>
              </Empty>
            )}
          </CardContent>
        </Card>
      </div>
    </section>
  );
}

const DAY = 86_400_000;

/** Tasks completed per day over the last two weeks, one bar per day. */
function CompletedPerDay({
  tasks,
  now
}: {
  tasks: { completed_at: string | null }[];
  now: number;
}) {
  const today = new Date(now);
  today.setHours(0, 0, 0, 0);
  const days = Array.from({ length: 14 }, (_, index) => {
    const start = today.getTime() - (13 - index) * DAY;
    return {
      start,
      count: tasks.filter((task) => {
        const at = task.completed_at ? Date.parse(task.completed_at) : NaN;
        return at >= start && at < start + DAY;
      }).length
    };
  });
  const max = Math.max(1, ...days.map((day) => day.count));
  const total = days.reduce((sum, day) => sum + day.count, 0);
  const label = (start: number) =>
    new Date(start).toLocaleDateString(undefined, {
      month: "short",
      day: "numeric"
    });
  return (
    <figure className="flex flex-col gap-2">
      <figcaption className="flex justify-between text-xs text-muted-foreground">
        <span>Completed per day</span>
        <span>{total} in 14 days</span>
      </figcaption>
      <ol
        className="flex h-16 items-end gap-0.5 border-b"
        aria-label={`Tasks completed per day, ${label(days[0]!.start)} to ${label(days[13]!.start)}`}
      >
        {days.map((day) => (
          <li
            key={day.start}
            className="group relative flex h-full flex-1 items-end"
            title={`${label(day.start)}: ${day.count} completed`}
          >
            <span className="sr-only">
              {label(day.start)}: {day.count} completed
            </span>
            <span
              aria-hidden="true"
              className="w-full rounded-t-[4px] bg-foreground/70 group-hover:bg-foreground"
              style={{
                height: day.count ? `${(day.count / max) * 100}%` : "2px",
                opacity: day.count ? 1 : 0.25
              }}
            />
          </li>
        ))}
      </ol>
      <div className="flex justify-between text-xs text-muted-foreground">
        <span>{label(days[0]!.start)}</span>
        <span>Today</span>
      </div>
    </figure>
  );
}

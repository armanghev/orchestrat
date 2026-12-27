import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { AlertTriangle, Ban } from "lucide-react";
import type {
  LiveLimit,
  LiveSession,
  LiveTurn,
  LiveTurnUsage,
  LiveUsageResponse,
  LiveUsageSnapshot,
  LiveUsageTotals
} from "@orchestrat/protocol";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuTrigger
} from "@/components/ui/dropdown-menu";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow
} from "@/components/ui/table";
import type { ApiClient } from "@/lib/api/client";
import { cn } from "@/lib/cn";
import { AgentLogo } from "./agent-logo";
import { harnessLabel } from "./live-labels";
import { liveUsageQueryOptions } from "./query-options";

// ------------------------------------------------------------- formatting

/** 950 → "950", 12_300 → "12.3k", 1_200_000 → "1.2M". */
export function formatTokens(value: number) {
  if (value < 1000) return String(Math.round(value));
  if (value < 1_000_000)
    return `${(value / 1000).toFixed(value < 10_000 ? 1 : 0)}k`;
  return `${(value / 1_000_000).toFixed(value < 10_000_000 ? 1 : 0)}M`;
}

export function formatCost(value: number | null | undefined) {
  if (value === null || value === undefined) return "—";
  if (value > 0 && value < 0.01) return "<$0.01";
  return `$${value.toFixed(2)}`;
}

/** "resets in 2h 10m", or a day and time when it's more than a day away. */
export function resetsIn(iso: string | null, now = Date.now()) {
  if (!iso) return undefined;
  const ms = new Date(iso).getTime() - now;
  if (!Number.isFinite(ms)) return undefined;
  if (ms <= 0) return "resets soon";
  const minutes = Math.round(ms / 60_000);
  if (minutes < 60) return `resets in ${minutes}m`;
  if (minutes < 24 * 60)
    return `resets in ${Math.floor(minutes / 60)}h ${minutes % 60}m`;
  return `resets ${new Date(iso).toLocaleString([], {
    weekday: "short",
    hour: "numeric",
    minute: "2-digit"
  })}`;
}

const totalTokens = (row: LiveUsageTotals) =>
  row.input_tokens +
  row.output_tokens +
  row.cache_read_input_tokens +
  row.cache_creation_input_tokens;

const number = (value: unknown) =>
  typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0;

/** A turn's usage as totals, for summing on the client. */
export function turnTotals(turn: LiveTurn): LiveUsageTotals {
  const usage = (turn.usage ?? {}) as LiveTurnUsage;
  return {
    turns: 1,
    input_tokens: number(usage.input_tokens),
    output_tokens: number(usage.output_tokens),
    cache_read_input_tokens: number(usage.cache_read_input_tokens),
    cache_creation_input_tokens: number(usage.cache_creation_input_tokens),
    cost_usd: typeof usage.cost_usd === "number" ? usage.cost_usd : null
  };
}

export function sumTotals(rows: LiveUsageTotals[]): LiveUsageTotals {
  return rows.reduce<LiveUsageTotals>(
    (sum, row) => ({
      turns: sum.turns + row.turns,
      input_tokens: sum.input_tokens + row.input_tokens,
      output_tokens: sum.output_tokens + row.output_tokens,
      cache_read_input_tokens:
        sum.cache_read_input_tokens + row.cache_read_input_tokens,
      cache_creation_input_tokens:
        sum.cache_creation_input_tokens + row.cache_creation_input_tokens,
      cost_usd:
        row.cost_usd === null
          ? sum.cost_usd
          : (sum.cost_usd ?? 0) + row.cost_usd
    }),
    {
      turns: 0,
      input_tokens: 0,
      output_tokens: 0,
      cache_read_input_tokens: 0,
      cache_creation_input_tokens: 0,
      cost_usd: null
    }
  );
}

/** "12.3k tokens · $0.13 · Opus 4" for a turn's footer. */
export function turnUsageLine(turn: LiveTurn) {
  const usage = (turn.usage ?? {}) as LiveTurnUsage;
  const totals = turnTotals(turn);
  const tokens = totalTokens(totals);
  return [
    tokens ? `${formatTokens(tokens)} tokens` : undefined,
    totals.cost_usd !== null ? formatCost(totals.cost_usd) : undefined
  ]
    .concat(usage.model ? [usage.model] : [])
    .filter(Boolean)
    .join(" · ");
}

// ----------------------------------------------------------------- meters

function Meter({
  value,
  status = "ok",
  label
}: {
  value: number | null;
  status?: LiveLimit["status"];
  label: string;
}) {
  return (
    <div
      role="meter"
      aria-label={label}
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={value ?? undefined}
      className="h-1.5 w-full overflow-hidden rounded-full bg-muted"
    >
      <div
        className={cn(
          "h-full rounded-full transition-[width]",
          status === "limited"
            ? "bg-destructive"
            : status === "warning"
              ? "bg-amber-500"
              : "bg-foreground/70"
        )}
        style={{ width: `${Math.max(value ?? 0, value ? 2 : 0)}%` }}
      />
    </div>
  );
}

export function LimitRow({ limit }: { limit: LiveLimit }) {
  const reset = resetsIn(limit.resets_at);
  return (
    <div className="flex flex-col gap-1.5">
      <div className="flex items-baseline justify-between gap-3 text-sm">
        <span className="flex items-center gap-1.5">
          {limit.status === "limited" ? (
            <Ban className="size-3.5 text-destructive" />
          ) : limit.status === "warning" ? (
            <AlertTriangle className="size-3.5 text-amber-600" />
          ) : null}
          {limit.label}
          {limit.status === "limited" ? (
            <span className="text-xs text-destructive">Reached</span>
          ) : null}
        </span>
        <span className="text-xs text-muted-foreground tabular-nums">
          {limit.used_percent !== null ? `${limit.used_percent}% used` : ""}
          {limit.used_percent !== null && reset ? " · " : ""}
          {reset}
        </span>
      </div>
      <Meter
        value={limit.used_percent}
        status={limit.status}
        label={limit.label}
      />
    </div>
  );
}

function ContextRow({ usage }: { usage: LiveUsageSnapshot }) {
  if (!usage.context_tokens) return null;
  const share = usage.context_window
    ? Math.min(100, (usage.context_tokens / usage.context_window) * 100)
    : null;
  return (
    <div className="flex flex-col gap-1.5">
      <div className="flex items-baseline justify-between gap-3 text-sm">
        <span>Context</span>
        <span className="text-xs text-muted-foreground tabular-nums">
          {formatTokens(usage.context_tokens)}
          {usage.context_window
            ? ` of ${formatTokens(usage.context_window)}`
            : ""}
        </span>
      </div>
      {share !== null ? (
        <Meter
          value={Math.round(share)}
          status={share >= 90 ? "warning" : "ok"}
          label="Context used"
        />
      ) : null}
    </div>
  );
}

/** A small ring: the context window, or the tightest limit. */
function Ring({
  value,
  status
}: {
  value: number;
  status: LiveLimit["status"];
}) {
  const r = 7;
  const c = 2 * Math.PI * r;
  return (
    <svg viewBox="0 0 18 18" className="size-4 -rotate-90" aria-hidden="true">
      <circle
        cx="9"
        cy="9"
        r={r}
        fill="none"
        strokeWidth="2.5"
        className="stroke-muted"
      />
      <circle
        cx="9"
        cy="9"
        r={r}
        fill="none"
        strokeWidth="2.5"
        strokeLinecap="round"
        strokeDasharray={`${(Math.max(value, 3) / 100) * c} ${c}`}
        className={cn(
          status === "limited"
            ? "stroke-destructive"
            : status === "warning"
              ? "stroke-amber-500"
              : "stroke-foreground/70"
        )}
      />
    </svg>
  );
}

/** The session header's usage button: limits, context and session totals. */
export function SessionUsage({
  session,
  turns
}: {
  session: LiveSession;
  turns: LiveTurn[];
}) {
  const usage = session.usage;
  const totals = sumTotals(
    turns.filter((turn) => turn.usage).map((turn) => turnTotals(turn))
  );
  const tokens = totalTokens(totals);
  if (!usage && !tokens) return null;
  const limits = usage?.limits ?? [];
  const tightest = [...limits].sort(
    (a, b) => (b.used_percent ?? 0) - (a.used_percent ?? 0)
  )[0];
  const context =
    usage?.context_tokens && usage.context_window
      ? Math.round((usage.context_tokens / usage.context_window) * 100)
      : null;
  const shown = tightest?.used_percent ?? context;
  const status =
    limits.find((limit) => limit.status === "limited")?.status ??
    limits.find((limit) => limit.status === "warning")?.status ??
    "ok";
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button
          variant="ghost"
          size="sm"
          aria-label="Usage"
          className="gap-1.5 px-2 font-normal text-muted-foreground tabular-nums"
        >
          {shown !== null && shown !== undefined ? (
            <>
              <Ring value={shown} status={status} />
              {shown}%
            </>
          ) : (
            formatCost(totals.cost_usd)
          )}
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-80 p-4">
        <div className="flex flex-col gap-4">
          {limits.length ? (
            <section className="flex flex-col gap-3">
              <h2 className="text-xs font-medium text-muted-foreground">
                {harnessLabel(session.harness)} limits
                {usage?.plan ? ` · ${usage.plan}` : ""}
              </h2>
              {limits.map((limit) => (
                <LimitRow key={limit.id} limit={limit} />
              ))}
            </section>
          ) : null}
          {usage?.context_tokens ? <ContextRow usage={usage} /> : null}
          {tokens ? (
            <section className="flex flex-col gap-2 border-t pt-3">
              <h2 className="text-xs font-medium text-muted-foreground">
                This session
              </h2>
              <dl className="grid grid-cols-3 gap-2 text-sm">
                <div>
                  <dt className="text-xs text-muted-foreground">Cost</dt>
                  <dd className="tabular-nums">
                    {formatCost(totals.cost_usd)}
                  </dd>
                </div>
                <div>
                  <dt className="text-xs text-muted-foreground">Tokens</dt>
                  <dd className="tabular-nums">{formatTokens(tokens)}</dd>
                </div>
                <div>
                  <dt className="text-xs text-muted-foreground">Turns</dt>
                  <dd className="tabular-nums">{totals.turns}</dd>
                </div>
              </dl>
            </section>
          ) : null}
        </div>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

// ------------------------------------------------------------- usage view

const RANGES = [7, 30, 90] as const;

function DailyBars({
  days,
  since
}: {
  days: LiveUsageResponse["days"];
  since: string;
}) {
  const [hovered, setHovered] = useState<string>();
  const byDate = new Map(days.map((day) => [day.date, day]));
  const start = new Date(since);
  const dates: string[] = [];
  for (
    const day = new Date(
      Date.UTC(start.getUTCFullYear(), start.getUTCMonth(), start.getUTCDate())
    );
    day.getTime() <= Date.now();
    day.setUTCDate(day.getUTCDate() + 1)
  )
    dates.push(day.toISOString().slice(0, 10));
  // Cost when any turn reported one; tokens otherwise (Codex reports none).
  const byCost = days.some((day) => day.cost_usd !== null);
  const value = (date: string) => {
    const day = byDate.get(date);
    if (!day) return 0;
    return byCost ? (day.cost_usd ?? 0) : totalTokens(day);
  };
  const max = Math.max(...dates.map(value), 0);
  const active = hovered ? byDate.get(hovered) : undefined;
  const label = (date: string) =>
    new Date(`${date}T00:00:00`).toLocaleDateString([], {
      month: "short",
      day: "numeric"
    });
  return (
    <figure className="flex flex-col gap-2">
      <figcaption className="flex items-baseline justify-between text-xs text-muted-foreground">
        <span>{byCost ? "Cost per day" : "Tokens per day"}</span>
        <span className="tabular-nums">
          {hovered
            ? `${label(hovered)} · ${
                active
                  ? `${formatCost(active.cost_usd)} · ${formatTokens(totalTokens(active))} tokens · ${active.turns} turns`
                  : "no turns"
              }`
            : ""}
        </span>
      </figcaption>
      <div
        className="flex h-28 items-end gap-0.5 border-b border-border"
        onMouseLeave={() => setHovered(undefined)}
      >
        {dates.map((date) => {
          const height = max ? (value(date) / max) * 100 : 0;
          return (
            <div
              key={date}
              className="group flex h-full flex-1 items-end"
              onMouseEnter={() => setHovered(date)}
              aria-label={`${label(date)}: ${byCost ? formatCost(byDate.get(date)?.cost_usd ?? 0) : `${formatTokens(value(date))} tokens`}`}
              role="img"
            >
              <div
                className={cn(
                  "w-full rounded-t-[4px] bg-foreground/60 transition-colors",
                  hovered === date && "bg-foreground"
                )}
                style={{ height: `${height ? Math.max(height, 2) : 0}%` }}
              />
            </div>
          );
        })}
      </div>
      <div className="flex justify-between text-xs text-muted-foreground">
        <span>{dates[0] ? label(dates[0]) : ""}</span>
        <span>Today</span>
      </div>
    </figure>
  );
}

function Stat({ label, value }: { label: string; value: string }) {
  return (
    <div className="flex flex-col gap-0.5">
      <dt className="text-xs text-muted-foreground">{label}</dt>
      <dd className="text-2xl font-semibold tracking-tight tabular-nums">
        {value}
      </dd>
    </div>
  );
}

export function UsageView({
  api,
  projectId
}: {
  api: ApiClient;
  projectId: string;
}) {
  const [days, setDays] = useState<(typeof RANGES)[number]>(30);
  const usage = useQuery(liveUsageQueryOptions(api, projectId, days));
  const data = usage.data;
  return (
    <div className="flex flex-col gap-8">
      <div className="flex items-center justify-between gap-3">
        <p className="text-sm text-muted-foreground">
          What your live agents used, as they reported it. Claude Code reports
          costs; Codex reports tokens only.
        </p>
        <div role="group" aria-label="Range" className="flex shrink-0 gap-0.5">
          {RANGES.map((range) => (
            <Button
              key={range}
              size="xs"
              variant={range === days ? "secondary" : "ghost"}
              aria-pressed={range === days}
              onClick={() => setDays(range)}
            >
              {range}d
            </Button>
          ))}
        </div>
      </div>
      {usage.isPending ? (
        <p className="text-sm text-muted-foreground">Loading usage…</p>
      ) : usage.isError ? (
        <p className="text-sm text-destructive">
          We couldn’t load usage. Try again in a moment.
        </p>
      ) : data ? (
        <>
          <dl className="grid grid-cols-2 gap-6 sm:grid-cols-4">
            <Stat label="Cost" value={formatCost(data.totals.cost_usd)} />
            <Stat
              label="Tokens"
              value={formatTokens(totalTokens(data.totals))}
            />
            <Stat
              label="Output tokens"
              value={formatTokens(data.totals.output_tokens)}
            />
            <Stat label="Turns" value={String(data.totals.turns)} />
          </dl>
          {data.totals.turns ? (
            <DailyBars days={data.days} since={data.since} />
          ) : null}

          {data.limits.length ? (
            <section className="flex flex-col gap-4">
              <h2 className="text-sm font-medium">Limits</h2>
              {data.limits.map((entry) => (
                <div key={entry.live_session_id} className="flex gap-3">
                  <AgentLogo harness={entry.harness} className="mt-0.5" />
                  <div className="flex min-w-0 flex-1 flex-col gap-3">
                    <p className="text-sm text-muted-foreground">
                      {entry.agent_name}
                      {entry.usage.plan ? ` · ${entry.usage.plan}` : ""}
                      {entry.usage.updated_at
                        ? ` · as of ${new Date(entry.usage.updated_at).toLocaleString([], { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" })}`
                        : ""}
                    </p>
                    {entry.usage.limits.map((limit) => (
                      <LimitRow key={limit.id} limit={limit} />
                    ))}
                  </div>
                </div>
              ))}
            </section>
          ) : null}

          {data.models.length ? (
            <section className="flex flex-col gap-2">
              <h2 className="text-sm font-medium">By model</h2>
              <UsageTable
                rows={data.models.map((row) => ({
                  key: `${row.harness}:${row.model}`,
                  harness: row.harness,
                  name: row.model,
                  totals: row
                }))}
                total={data.totals}
                nameLabel="Model"
              />
            </section>
          ) : null}
          {data.agents.length ? (
            <section className="flex flex-col gap-2">
              <h2 className="text-sm font-medium">By agent</h2>
              <UsageTable
                rows={data.agents.map((row) => ({
                  key: row.agent_id,
                  harness: row.harness,
                  name: row.agent_name,
                  totals: row
                }))}
                total={data.totals}
                nameLabel="Agent"
              />
            </section>
          ) : null}
          {!data.totals.turns && !data.limits.length ? (
            <p className="py-12 text-center text-sm text-muted-foreground">
              No live turns in the last {days} days.
            </p>
          ) : null}
        </>
      ) : null}
    </div>
  );
}

function UsageTable({
  rows,
  total,
  nameLabel
}: {
  rows: {
    key: string;
    harness: LiveSession["harness"];
    name: string;
    totals: LiveUsageTotals;
  }[];
  total: LiveUsageTotals;
  nameLabel: string;
}) {
  const all = totalTokens(total) || 1;
  return (
    <Table>
      <TableHeader>
        <TableRow>
          <TableHead>{nameLabel}</TableHead>
          <TableHead className="text-right">Turns</TableHead>
          <TableHead className="text-right">Input</TableHead>
          <TableHead className="text-right">Output</TableHead>
          <TableHead className="text-right">Cache read</TableHead>
          <TableHead className="text-right">Cost</TableHead>
          <TableHead className="w-24">
            <span className="sr-only">Share of tokens</span>
          </TableHead>
        </TableRow>
      </TableHeader>
      <TableBody>
        {rows.map((row) => (
          <TableRow key={row.key}>
            <TableCell>
              <span className="flex items-center gap-2">
                <AgentLogo harness={row.harness} className="size-4" />
                <span
                  className={cn(
                    "truncate text-xs",
                    row.name === "unknown"
                      ? "text-muted-foreground"
                      : "font-mono"
                  )}
                >
                  {row.name === "unknown" ? "Not recorded" : row.name}
                </span>
              </span>
            </TableCell>
            <TableCell className="text-right tabular-nums">
              {row.totals.turns}
            </TableCell>
            <TableCell className="text-right tabular-nums">
              {formatTokens(
                row.totals.input_tokens + row.totals.cache_creation_input_tokens
              )}
            </TableCell>
            <TableCell className="text-right tabular-nums">
              {formatTokens(row.totals.output_tokens)}
            </TableCell>
            <TableCell className="text-right tabular-nums">
              {formatTokens(row.totals.cache_read_input_tokens)}
            </TableCell>
            <TableCell className="text-right tabular-nums">
              {formatCost(row.totals.cost_usd)}
            </TableCell>
            <TableCell>
              <Meter
                value={Math.round((totalTokens(row.totals) / all) * 100)}
                label={`${row.name} share of tokens`}
              />
            </TableCell>
          </TableRow>
        ))}
      </TableBody>
    </Table>
  );
}

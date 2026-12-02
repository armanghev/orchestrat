import { queryOptions, type QueryClient } from "@tanstack/react-query";
import type { LiveEvent } from "@orchestrat/protocol";
import type { ApiClient } from "@/lib/api/client";

export const liveKeys = {
  all: ["live"] as const,
  project: (projectId: string) => [...liveKeys.all, projectId] as const,
  sessions: (projectId: string) =>
    [...liveKeys.project(projectId), "sessions"] as const,
  usage: (projectId: string, days: number) =>
    [...liveKeys.project(projectId), "usage", days] as const,
  session: (projectId: string, liveSessionId: string) =>
    [...liveKeys.project(projectId), "session", liveSessionId] as const,
  events: (projectId: string, liveSessionId: string, turnId: string) =>
    [...liveKeys.session(projectId, liveSessionId), "events", turnId] as const
};

export const liveSessionsQueryOptions = (api: ApiClient, projectId: string) =>
  queryOptions({
    queryKey: liveKeys.sessions(projectId),
    queryFn: () => api.listLiveSessions(projectId),
    // Online and offline flip without project events, so refresh now and then.
    refetchInterval: 15_000
  });

export const liveUsageQueryOptions = (
  api: ApiClient,
  projectId: string,
  days: number
) =>
  queryOptions({
    queryKey: liveKeys.usage(projectId, days),
    queryFn: () => api.getLiveUsage(projectId, days),
    refetchInterval: 60_000
  });

export const liveSessionQueryOptions = (
  api: ApiClient,
  projectId: string,
  liveSessionId: string,
  busy: boolean
) =>
  queryOptions({
    queryKey: liveKeys.session(projectId, liveSessionId),
    queryFn: () => api.getLiveSession(projectId, liveSessionId),
    refetchInterval: busy ? 2_000 : 10_000
  });

export type TurnEvents = { events: LiveEvent[]; after: number };

/**
 * A turn's activity. Each fetch asks only for events after the last one it
 * has, so polling a long turn stays cheap.
 */
export const liveTurnEventsQueryOptions = (
  api: ApiClient,
  queryClient: QueryClient,
  projectId: string,
  liveSessionId: string,
  turnId: string,
  running: boolean
) => {
  const queryKey = liveKeys.events(projectId, liveSessionId, turnId);
  return queryOptions({
    queryKey,
    queryFn: async (): Promise<TurnEvents> => {
      const previous = queryClient.getQueryData<TurnEvents>(queryKey);
      const events = [...(previous?.events ?? [])];
      let after = previous?.after ?? 0;
      for (let page = 0; page < 10; page += 1) {
        const result = await api.listLiveTurnEvents(
          projectId,
          liveSessionId,
          turnId,
          after
        );
        events.push(...result.events);
        after = result.next_after;
        if (result.events.length < 500) break;
      }
      return { events, after };
    },
    refetchInterval: running ? 1_000 : false
  });
};

/** Live and turn project events change the live pages only. */
export function invalidateLiveQueries(
  queryClient: QueryClient,
  projectId: string
) {
  return queryClient.invalidateQueries({
    queryKey: liveKeys.project(projectId)
  });
}

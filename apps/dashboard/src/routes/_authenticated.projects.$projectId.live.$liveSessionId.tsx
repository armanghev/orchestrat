import { createFileRoute } from "@tanstack/react-router";
import { useBranch } from "@/features/branches/branch-context";
import { LiveSessionPage } from "@/features/live/live-session-page";

export const Route = createFileRoute(
  "/_authenticated/projects/$projectId/live/$liveSessionId"
)({ component: LiveSessionRoute });

function LiveSessionRoute() {
  const { projectId, liveSessionId } = Route.useParams();
  const { api } = Route.useRouteContext();
  const { canManage } = useBranch();
  return (
    <LiveSessionPage
      key={liveSessionId}
      api={api}
      projectId={projectId}
      liveSessionId={liveSessionId}
      canControl={canManage}
    />
  );
}

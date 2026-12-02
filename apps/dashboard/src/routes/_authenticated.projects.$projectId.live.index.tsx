import { createFileRoute } from "@tanstack/react-router";
import { LiveSessionsPage } from "@/features/live/live-sessions-page";

export const Route = createFileRoute(
  "/_authenticated/projects/$projectId/live/"
)({ component: LiveSessionsRoute });

function LiveSessionsRoute() {
  const { projectId } = Route.useParams();
  const { api } = Route.useRouteContext();
  return <LiveSessionsPage api={api} projectId={projectId} />;
}

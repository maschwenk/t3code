import { createFileRoute } from "@tanstack/react-router";

import { FactoryPage, type FactorySearch } from "../components/factory/FactoryPage";

const ENV_MAX = 200;

export const Route = createFileRoute("/_chat/factory")({
  // Every key is always set so a value the URL gets wrong cannot fall through from the raw search.
  validateSearch: (raw: Record<string, unknown>): FactorySearch => ({
    view: raw.view === "floor" || raw.view === "complaints" ? raw.view : undefined,
    env:
      typeof raw.env === "string" && raw.env.trim() !== "" && raw.env.length <= ENV_MAX
        ? raw.env
        : undefined,
  }),
  component: FactoryRouteView,
});

function FactoryRouteView() {
  return <FactoryPage search={Route.useSearch()} />;
}

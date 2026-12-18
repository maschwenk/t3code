import { createFileRoute } from "@tanstack/react-router";

import { FactoryPage, type FactorySearch } from "../components/factory/FactoryPage";

export const Route = createFileRoute("/_chat/factory")({
  validateSearch: (raw: Record<string, unknown>): FactorySearch => ({
    // Always set so an unknown view in the URL cannot fall through from the raw search.
    view: raw.view === "floor" || raw.view === "complaints" ? raw.view : undefined,
  }),
  component: FactoryRouteView,
});

function FactoryRouteView() {
  return <FactoryPage search={Route.useSearch()} />;
}

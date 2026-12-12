import { createFileRoute } from "@tanstack/react-router";

import { CeoModePage } from "../components/ceoMode/CeoModePage";

export const Route = createFileRoute("/_chat/ceo")({
  component: CeoModePage,
});

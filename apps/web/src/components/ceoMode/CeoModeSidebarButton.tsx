import type { CeoModeView } from "@t3tools/client-runtime/state/ceo-mode";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { useNavigate } from "@tanstack/react-router";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { useGT } from "gt-react";
import { CrownIcon } from "lucide-react";

import { ceoMode, useCeoEnvironmentId } from "../../state/ceoMode";
import { useEnvironmentQuerySelector } from "../../state/query";
import { SidebarHeaderIconButton } from "../sidebar/SidebarThreadHeader";
import { armCeoChime } from "./ceoChime";

const selectToGo = (result: AsyncResult.AsyncResult<CeoModeView, unknown>) =>
  AsyncResult.getOrElse(result, () => null)?.line?.toGo ?? null;

/** Opens CTO mode from the top of the thread list, with how many cards wait in its line. */
export function CeoModeSidebarButton(props: { readonly onOpen?: () => void }) {
  const environmentId = useCeoEnvironmentId();
  if (environmentId === null) return null;
  return <CeoModeSidebarButtonFor environmentId={environmentId} onOpen={props.onOpen} />;
}

function CeoModeSidebarButtonFor(props: {
  readonly environmentId: EnvironmentId;
  readonly onOpen: (() => void) | undefined;
}) {
  const gt = useGT();
  const navigate = useNavigate();
  const toGo = useEnvironmentQuerySelector(
    ceoMode.live({ environmentId: props.environmentId, input: {} }),
    selectToGo,
  );
  const waiting = toGo ?? 0;
  return (
    <SidebarHeaderIconButton
      label={waiting === 0 ? gt`CTO mode` : gt`CTO mode, ${{ count: waiting }} to go`}
      onClick={() => {
        armCeoChime();
        props.onOpen?.();
        void navigate({ to: "/ceo" });
      }}
      data-ceo-mode-entry
    >
      <CrownIcon />
      {waiting === 0 ? null : (
        <span
          aria-hidden
          className="pointer-events-none absolute -top-1 -right-1 flex h-4 min-w-4 items-center justify-center rounded-full bg-primary px-1 text-3xs font-medium text-primary-foreground tabular-nums"
        >
          {waiting > 99 ? "99+" : waiting}
        </span>
      )}
    </SidebarHeaderIconButton>
  );
}

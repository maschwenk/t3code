import type { CeoFleetStats } from "@t3tools/contracts/ceoMode";
import { isProviderDriverKind } from "@t3tools/contracts/providerInstance";
import {
  type CeoPlanGauge,
  ceoPlanGaugeText,
  ceoPlanGauges,
} from "@t3tools/client-runtime/ceo-motivators";
import { deadlineStore } from "@t3tools/client-runtime/clock";
import { getProviderClient } from "@t3tools/client-runtime/provider-clients";
import { T, useGT, useLocale, useMessages } from "gt-react";
import { FlameIcon } from "lucide-react";
import { useSyncExternalStore } from "react";

import { cn } from "../../../lib/utils";
import { SharedTooltipTrigger } from "../../ui/shared-tooltip";
import { barColor } from "../../usage/UsageLimits";

function PlanGauge({ gauge }: { readonly gauge: CeoPlanGauge }) {
  const gt = useGT();
  const m = useMessages();
  const { plan } = gauge;
  const name = getProviderClient(plan.driver)?.label ?? plan.driver;
  const color = isProviderDriverKind(plan.driver) ? barColor(plan.driver) : "var(--foreground)";
  const pace = ceoPlanGaugeText(gauge, m);
  const label = gt`${{ name }} ${{ window: plan.label }}: ${{ pace }}`;
  return (
    <SharedTooltipTrigger
      render={
        <span
          role="img"
          aria-label={label}
          className={cn(
            "inline-flex items-center gap-2 rounded-md px-2 py-1 transition-shadow duration-700",
            gauge.glow && "bg-success/8 shadow-ceo-glow ring-1 ring-success/45",
          )}
        />
      }
      label={label}
    >
      <span className="text-xs font-medium text-foreground">{name}</span>
      <span aria-hidden className="relative h-1.5 w-20 overflow-hidden rounded-full bg-muted">
        <span
          className="absolute inset-y-0 left-0 rounded-full"
          style={{ width: `${gauge.used}%`, backgroundColor: color }}
        />
        {gauge.projected !== null && gauge.projected > gauge.used ? (
          <span
            className="absolute inset-y-0 rounded-r-full opacity-35"
            style={{
              left: `${gauge.used}%`,
              width: `${gauge.projected - gauge.used}%`,
              backgroundColor: color,
            }}
          />
        ) : null}
        {gauge.glow && gauge.projected !== null ? (
          <span
            className="absolute inset-y-0 right-0 border-l border-success/70 bg-success/25"
            style={{ left: `${gauge.projected}%` }}
          />
        ) : null}
      </span>
      <span
        aria-hidden
        className={cn(
          "text-xs tabular-nums",
          gauge.glow ? "text-success-foreground" : "text-muted-foreground",
        )}
      >
        {plan.projectedPercent === null
          ? `${gauge.used}%`
          : `${gauge.used}% → ${plan.projectedPercent}%`}
      </span>
    </SharedTooltipTrigger>
  );
}

/**
 * Tokens per minute across every thread, then one gauge per plan: how much of its window is used,
 * where use lands at the reset at this pace (the lighter part), and a glow when allowance would be
 * left over (the green part), which is room for more threads.
 */
export function CeoBurnGauge({ fleet }: { readonly fleet: CeoFleetStats }) {
  const gt = useGT();
  const locale = useLocale();
  const warm = deadlineStore(
    Date.parse(fleet.tokensCountedSince) + fleet.tokenWindowMinutes * 60_000,
  );
  const warmedUp = useSyncExternalStore(warm.subscribe, warm.getSnapshot);
  const rate = new Intl.NumberFormat(locale, {
    notation: "compact",
    maximumFractionDigits: fleet.tokensPerMinute >= 1_000_000 ? 1 : 0,
  }).format(fleet.tokensPerMinute);
  return (
    <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1.5">
      <SharedTooltipTrigger
        render={<span className="inline-flex items-center gap-1.5 text-sm tabular-nums" />}
        label={
          warmedUp
            ? gt`Input and output tokens per minute across every thread, over the last ${{ minutes: fleet.tokenWindowMinutes }} minutes`
            : gt`Counting started less than ${{ minutes: fleet.tokenWindowMinutes }} minutes ago, so this reads low for now`
        }
      >
        <FlameIcon
          aria-hidden
          className={cn(
            "size-4",
            fleet.tokensPerMinute > 0 ? "text-ceo-fire" : "text-muted-foreground",
          )}
        />
        <span className="font-semibold text-foreground">{rate}</span>
        <span className="text-muted-foreground">
          <T>tokens/min</T>
        </span>
        {warmedUp ? null : (
          <span className="text-xs text-muted-foreground">
            <T>warming up</T>
          </span>
        )}
      </SharedTooltipTrigger>
      {ceoPlanGauges(fleet.plans).map((gauge) => (
        <PlanGauge key={gauge.plan.id} gauge={gauge} />
      ))}
    </div>
  );
}

import { lazy, Suspense } from "react";

import { cn } from "~/lib/utils";

import type { FactoryFloorProps } from "./FactoryFloor";

const FactoryFloor = lazy(() => import("./FactoryFloor"));

/** The factory floor in its own chunk, loaded the first time a page shows it. */
export function LazyFactoryFloor(props: FactoryFloorProps) {
  return (
    <Suspense fallback={<div className={cn("aspect-[576/352] w-full", props.className)} />}>
      <FactoryFloor {...props} />
    </Suspense>
  );
}

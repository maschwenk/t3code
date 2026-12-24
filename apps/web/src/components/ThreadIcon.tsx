import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ThreadIcon as ThreadIconValue } from "@t3tools/contracts/threadIcon";
import { THREAD_ICON_GRADIENTS, threadIconGlyphSize } from "@t3tools/shared/threadIconColors";
import { useAtomValue } from "@effect/atom-react";
import { type ReactNode, useSyncExternalStore } from "react";

import { cn } from "~/lib/utils";
import { serverEnvironment } from "../state/server";

// The glyph paths load as their own chunk, only once a glyph icon mounts; its colored square
// shows until they arrive.
let glyphs: Readonly<Record<string, string>> | null = null;
let glyphsLoading: Promise<void> | null = null;
const glyphListeners = new Set<() => void>();

function loadGlyphs(): void {
  glyphsLoading ??= import("@t3tools/shared/threadIconGlyphs").then(
    (module) => {
      glyphs = module.THREAD_ICON_GLYPHS;
      for (const listener of glyphListeners) listener();
    },
    // A failed chunk load is tried again by the next icon to mount.
    () => {
      glyphsLoading = null;
    },
  );
}

function subscribeGlyphs(listener: () => void): () => void {
  glyphListeners.add(listener);
  loadGlyphs();
  return () => glyphListeners.delete(listener);
}

const subscribeNothing = () => () => {};
const readGlyphs = () => glyphs;

/** The glyph's path, null while the paths load, or undefined when this build doesn't have it. */
function useGlyphPath(name: string | null): string | null | undefined {
  const loaded = useSyncExternalStore(
    name === null ? subscribeNothing : subscribeGlyphs,
    readGlyphs,
    readGlyphs,
  );
  if (name === null || loaded === null) return null;
  return loaded[name];
}

/** A thread's icon, or `fallback` when it has none, its environment turned icons off, or it
 * names a glyph this build doesn't have. */
export function ThreadIcon(props: {
  environmentId: EnvironmentId;
  icon: ThreadIconValue | null | undefined;
  size?: number | undefined;
  className?: string | undefined;
  fallback?: ReactNode;
}) {
  const shown = useAtomValue(serverEnvironment.threadIconsShownAtom(props.environmentId));
  const icon = shown ? props.icon : null;
  const path = useGlyphPath(icon?.kind === "phosphor" ? icon.value : null);
  const fallback = props.fallback ?? null;
  if (icon == null || path === undefined) return fallback;
  const size = props.size ?? 16;
  if (icon.kind === "emoji") {
    return (
      <span
        aria-hidden
        data-thread-icon
        className={cn(
          "inline-flex shrink-0 items-center justify-center leading-none",
          props.className,
        )}
        style={{ width: size, height: size, fontSize: Math.round(size * 0.92) }}
      >
        {icon.value}
      </span>
    );
  }
  const [top, bottom] = THREAD_ICON_GRADIENTS[icon.color];
  const glyph = threadIconGlyphSize(size);
  return (
    <span
      aria-hidden
      data-thread-icon
      className={cn("inline-flex shrink-0 items-center justify-center", props.className)}
      style={{
        width: size,
        height: size,
        borderRadius: size * 0.28,
        background: `linear-gradient(180deg, ${top}, ${bottom})`,
      }}
    >
      {path === null ? null : (
        <svg viewBox="0 0 256 256" width={glyph} height={glyph} fill="var(--color-zinc-25)">
          <path d={path} />
        </svg>
      )}
    </span>
  );
}

import type { EnvironmentId, ThreadIcon as ThreadIconValue } from "@t3tools/contracts";
import { THREAD_ICON_GRADIENTS, threadIconGlyphSize } from "@t3tools/shared/threadIconColors";
import { useAtomValue } from "@effect/atom-react";
import { type ReactNode, useSyncExternalStore } from "react";

import { cn } from "~/lib/utils";
import { serverEnvironment } from "../state/server";

// The glyph paths load as their own chunk; the colored square shows until they arrive.
let glyphs: Readonly<Record<string, string>> | null = null;
let glyphsLoading: Promise<void> | null = null;
const glyphListeners = new Set<() => void>();

function loadGlyphs(): void {
  glyphsLoading ??= import("@t3tools/shared/threadIconGlyphs").then((module) => {
    glyphs = module.THREAD_ICON_GLYPHS;
    for (const listener of glyphListeners) listener();
  });
}

// The first icon to mount starts the chunk loading.
function subscribeGlyphs(listener: () => void): () => void {
  glyphListeners.add(listener);
  loadGlyphs();
  return () => glyphListeners.delete(listener);
}

const readGlyphs = () => glyphs;

function useGlyphPath(name: string | null): string | null {
  const loaded = useSyncExternalStore(subscribeGlyphs, readGlyphs, readGlyphs);
  return name === null ? null : (loaded?.[name] ?? null);
}

/** One thread icon: a white Phosphor glyph on a colored square, or an emoji. */
function ThreadIconMark(props: {
  icon: ThreadIconValue;
  size?: number | undefined;
  className?: string | undefined;
}) {
  const size = props.size ?? 16;
  const { icon } = props;
  const path = useGlyphPath(icon.kind === "phosphor" ? icon.value : null);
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

/** A thread's icon, or `fallback` when it has none or its environment turned icons off. */
export function ThreadIcon(props: {
  environmentId: EnvironmentId;
  icon: ThreadIconValue | null | undefined;
  size?: number | undefined;
  className?: string | undefined;
  fallback?: ReactNode;
}) {
  const shown = useAtomValue(serverEnvironment.threadIconsShownAtom(props.environmentId));
  if (!shown || props.icon == null) return props.fallback ?? null;
  return <ThreadIconMark icon={props.icon} size={props.size} className={props.className} />;
}

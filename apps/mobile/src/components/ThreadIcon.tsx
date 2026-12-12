import type { EnvironmentId, ThreadIcon as ThreadIconValue } from "@t3tools/contracts";
import { THREAD_ICON_GLYPHS } from "@t3tools/shared/threadIconGlyphs";
import { THREAD_ICON_GRADIENTS, threadIconGlyphSize } from "@t3tools/shared/threadIconColors";
import { useAtomValue } from "@effect/atom-react";
import { memo } from "react";
import { Text, View } from "react-native";
import Svg, { Defs, LinearGradient, Path, Rect, Stop } from "react-native-svg";

import { serverEnvironment } from "../state/server";

/** One thread icon: a white Phosphor glyph on a colored square, or an emoji. */
export const ThreadIconMark = memo(function ThreadIconMark(props: {
  readonly icon: ThreadIconValue;
  readonly size?: number;
}) {
  const size = props.size ?? 16;
  const { icon } = props;
  if (icon.kind === "emoji") {
    return (
      <View
        accessible={false}
        importantForAccessibility="no-hide-descendants"
        style={{ width: size, height: size, alignItems: "center", justifyContent: "center" }}
      >
        <Text
          allowFontScaling={false}
          style={{ fontSize: Math.round(size * 0.86), lineHeight: size }}
        >
          {icon.value}
        </Text>
      </View>
    );
  }
  const path = THREAD_ICON_GLYPHS[icon.value];
  const [top, bottom] = THREAD_ICON_GRADIENTS[icon.color];
  const glyph = threadIconGlyphSize(size);
  // The glyph sits centered in the square, in the square's own 256-unit space.
  const inset = ((size - glyph) / 2 / glyph) * 256;
  const span = 256 + inset * 2;
  const gradientId = `thread-icon-${icon.color}`;
  return (
    <Svg
      width={size}
      height={size}
      viewBox={`${-inset} ${-inset} ${span} ${span}`}
      accessible={false}
      importantForAccessibility="no-hide-descendants"
    >
      <Defs>
        <LinearGradient id={gradientId} x1="0" y1="0" x2="0" y2="1">
          <Stop offset="0" stopColor={top} />
          <Stop offset="1" stopColor={bottom} />
        </LinearGradient>
      </Defs>
      <Rect
        x={-inset}
        y={-inset}
        width={span}
        height={span}
        rx={span * 0.28}
        fill={`url(#${gradientId})`}
      />
      {path === undefined ? null : <Path d={path} fill="white" />}
    </Svg>
  );
});

/** A thread's icon, or nothing when it has none or its environment turned icons off. */
export function ThreadIcon(props: {
  readonly environmentId: EnvironmentId;
  readonly icon: ThreadIconValue | null | undefined;
  readonly size?: number;
}) {
  const shown = useAtomValue(serverEnvironment.threadIconsShownAtom(props.environmentId));
  if (!shown || props.icon == null) return null;
  return (
    <ThreadIconMark icon={props.icon} {...(props.size === undefined ? {} : { size: props.size })} />
  );
}

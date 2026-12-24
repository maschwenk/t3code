import type { ThreadIcon as ThreadIconValue } from "@t3tools/contracts/threadIcon";
import { THREAD_ICON_GLYPHS } from "@t3tools/shared/threadIconGlyphs";
import { THREAD_ICON_GRADIENTS, threadIconGlyphSize } from "@t3tools/shared/threadIconColors";
import { memo } from "react";
import { Text, View } from "react-native";
import Svg, { Defs, LinearGradient, Path, Rect, Stop } from "react-native-svg";

/** Whether this build can draw `icon`; a newer server may pick a glyph it doesn't bundle. */
export const isDrawableThreadIcon = (icon: ThreadIconValue): boolean =>
  icon.kind === "emoji" || Object.hasOwn(THREAD_ICON_GLYPHS, icon.value);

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
  if (path === undefined) return null;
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
      <Path d={path} fill="white" />
    </Svg>
  );
});

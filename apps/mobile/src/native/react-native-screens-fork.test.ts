import * as NodeFS from "node:fs";
import * as NodeModule from "node:module";
import * as NodePath from "node:path";
import { describe, expect, it } from "vite-plus/test";

/**
 * The iPhone Duo's rail buttons stay blurred when the header replaces its bar button items with an
 * animation instead of reusing them. A screens tarball that loses this fails nothing else.
 */
describe("react-native-screens", () => {
  it("swaps header bar buttons without animation", () => {
    const root = NodePath.dirname(
      NodeModule.createRequire(__filename).resolve("react-native-screens/package.json"),
    );
    const source = NodeFS.readFileSync(
      NodePath.join(root, "ios/core/containers/stack/screen/RNSStackScreenHeaderCoordinator.mm"),
      "utf8",
    );
    expect(source).not.toMatch(/BarButtonItems:[^;]*animated:YES/);
    expect(source).toContain("reusingItem:");
  });
});

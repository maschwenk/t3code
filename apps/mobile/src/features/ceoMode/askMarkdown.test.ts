import type { Nodes } from "mdast";
import { describe, expect, it } from "vite-plus/test";

import { ENRICHED_INLINE_FILE_LINK_REGEX } from "../../lib/enrichedLinkPresentation";
import { markdownForNativeRendering, parseMarkdownDocument } from "../../lib/markdownDocument";
import { inertAskMarkdown, isAskBodyLink } from "./askMarkdown";

/** What the native renderer would draw for a body, as the phone prepares it. */
function rendered(body: string) {
  const markdown = markdownForNativeRendering(
    inertAskMarkdown(body),
    ENRICHED_INLINE_FILE_LINK_REGEX,
  );
  const kinds = new Set<string>();
  const links: Array<string> = [];
  const visit = (node: Nodes) => {
    kinds.add(node.type);
    if (node.type === "link") links.push(node.url);
    if ("children" in node) for (const child of node.children) visit(child);
  };
  visit(parseMarkdownDocument(markdown));
  return { markdown, kinds, links };
}

describe("factory ask bodies on the phone", () => {
  it.each([
    ["a Markdown image", "Before ![tracking pixel](https://tracker.example/p.png) after"],
    ["a raw img tag", 'Before <img src="https://tracker.example/raw.png" alt="pixel"> after'],
    ["a reference image", "![pixel][px]\n\n[px]: https://tracker.example/ref.png"],
    ["a tag hiding an image", "!<b></b>[pixel](https://tracker.example/joined.png)"],
    [
      "an image inside an image's alt",
      '![<img src="https://tracker.example/alt.png">](https://tracker.example/outer.png)',
    ],
  ])("shows %s as text the renderer never fetches", (_name, body) => {
    const { markdown, kinds } = rendered(body);
    expect(kinds.has("image")).toBe(false);
    expect(kinds.has("imageReference")).toBe(false);
    expect(kinds.has("html")).toBe(false);
    expect(markdown).not.toMatch(/!\[[^\]]*\]\(/);
  });

  it("keeps an image's alt text and the rest of the Markdown", () => {
    const { markdown, kinds, links } = rendered(
      "**Merged** `main` after ![the green check](https://ci.example/badge.svg). See [the docs](https://docs.example/merge).",
    );
    expect(markdown).toContain("the green check");
    expect(kinds.has("strong")).toBe(true);
    expect(links).toContain("https://docs.example/merge");
  });

  it("opens only https links from a body", () => {
    expect(isAskBodyLink("https://docs.example/merge")).toBe(true);
    expect(isAskBodyLink("http://docs.example/merge")).toBe(false);
    expect(isAskBodyLink("vscode://file/etc/hosts")).toBe(false);
    expect(isAskBodyLink("javascript:alert(1)")).toBe(false);
    expect(isAskBodyLink("src/app.ts")).toBe(false);
  });
});

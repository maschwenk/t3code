import type { Nodes } from "mdast";
import { createElement, isValidElement } from "react";
import { describe, expect, it } from "vite-plus/test";

import { ENRICHED_INLINE_FILE_LINK_REGEX } from "../../lib/enrichedLinkPresentation";
import { markdownForNativeRendering, parseMarkdownDocument } from "../../lib/markdownDocument";
import {
  type EnrichedMarkdownAstNode,
  parseEnrichedMarkdown,
} from "../../lib/parseEnrichedMarkdown.test-support";
import { askBodyMarkdownProps, inertAskMarkdown } from "./askMarkdown";

/** The parser flags an ask body renders with: math off, the rest as the app sets them. */
const ASK_BODY_FLAGS = { latexMath: false, admonitions: true, preserveWindowsPaths: true };

/** What the native renderer would draw for a body, as the phone prepares it. */
async function rendered(body: string, flags: Record<string, boolean> = ASK_BODY_FLAGS) {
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
  const nativeKinds = new Set<string>();
  let nativeText = "";
  const visitNative = (node: EnrichedMarkdownAstNode) => {
    nativeKinds.add(node.type);
    nativeText += node.content ?? "";
    for (const child of node.children ?? []) visitNative(child);
  };
  visitNative(await parseEnrichedMarkdown(markdown, flags));
  return { markdown, kinds, links, nativeKinds, nativeText };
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
    ["an image after math delimiters", "\\(`\\) ![px](https://tracker.example/math.png) `"],
    ["a bang before a file name in code", "!`foo/bar.png`"],
  ])("shows %s as text the renderer never fetches", async (_name, body) => {
    const { kinds, nativeKinds } = await rendered(body);
    expect(kinds.has("image")).toBe(false);
    expect(kinds.has("imageReference")).toBe(false);
    expect(kinds.has("html")).toBe(false);
    expect(nativeKinds.has("Image")).toBe(false);
  });

  it("needs math off: with it on, the native parser finds an image the sanitizer can't see", async () => {
    const body = "\\(`\\) ![px](https://tracker.example/math.png) `";
    expect((await rendered(body, { ...ASK_BODY_FLAGS, latexMath: true })).nativeKinds).toContain(
      "Image",
    );
  });

  it("still links a file name in code that follows a bang", async () => {
    const { nativeKinds, nativeText } = await rendered("Ship it!`foo/bar.png`");
    expect(nativeKinds.has("Link")).toBe(true);
    expect(nativeText).toContain("Ship it!");
  });

  it("leaves other bangs as written, so callouts and URLs keep working", () => {
    const body = "> [!NOTE]\n> Ship it! See https://ci.example/run!1";
    expect(inertAskMarkdown(body)).toBe(body);
  });

  it("keeps an image's alt text and the rest of the Markdown", async () => {
    const { markdown, kinds, links } = await rendered(
      "**Merged** `main` after ![the green check](https://ci.example/badge.svg). See [the docs](https://docs.example/merge).",
    );
    expect(markdown).toContain("the green check");
    expect(kinds.has("strong")).toBe(true);
    expect(links).toContain("https://docs.example/merge");
  });
});

describe("the native view's props for an ask body", () => {
  const opened: Array<string> = [];
  const props = askBodyMarkdownProps("See ![tracking pixel](https://tracker.example/p.png)", {
    altText: (alt) => createElement("span", null, alt),
    openWebLink: (href) => opened.push(href),
  });
  const image = { href: "https://tracker.example/p.png", alt: "tracking pixel", title: null };

  it("keeps any image the native parser still finds from loading", async () => {
    expect(props.markdown).not.toContain("tracker.example");
    expect(props.math).toBe(false);
    expect(await props.resolveImageSource()).toEqual({ uri: "" });
    const shown = props.renderImage(image);
    expect(isValidElement(shown)).toBe(true);
    expect(shown.props).toEqual({ children: "tracking pixel" });
  });

  it("opens only web pages", () => {
    for (const href of [
      "http://docs.example/merge",
      "vscode://file/etc/hosts",
      "javascript:alert(1)",
      "src/app.ts",
    ]) {
      props.onLinkPress(href);
    }
    props.onLinkPress("https://docs.example/merge");
    expect(opened).toEqual(["https://docs.example/merge"]);
  });
});

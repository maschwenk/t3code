import type { Nodes, Root } from "mdast";
import type { ReactElement } from "react";
import remarkGfm from "remark-gfm";
import remarkParse from "remark-parse";
import { unified } from "unified";

import type { SelectableMarkdownTextProps } from "../../native/SelectableMarkdownText.types";

const parser = unified().use(remarkParse).use(remarkGfm);

/** Dropping a tag can join its neighbors into a new image or tag; a few passes undo every join. */
const MAX_PASSES = 8;

/** Text that reads as itself in Markdown: every ASCII punctuation mark escaped. */
const literal = (text: string) => text.replace(/[!-/:-@[-`{-~]/g, "\\$&");

interface Edit {
  readonly start: number;
  readonly end: number;
  readonly content: string;
}

/** Whether the character at `index` follows an odd run of backslashes, which escapes it. */
function isEscaped(text: string, index: number): boolean {
  let backslashes = 0;
  for (let at = index - 1; at >= 0 && text[at] === "\\"; at--) backslashes += 1;
  return backslashes % 2 === 1;
}

/**
 * Images become their alt text, raw HTML goes, and a bare `!` before `[` or a code span is
 * escaped: the phone turns file names in code spans into links later, and the native parser may
 * read a `![` this one doesn't as an image.
 */
function loadingEdits(text: string, root: Root): ReadonlyArray<Edit> {
  const edits: Array<Edit> = [];
  const visit = (node: Nodes) => {
    const start = node.position?.start.offset;
    const end = node.position?.end.offset;
    if (node.type === "image" || node.type === "imageReference" || node.type === "html") {
      if (start !== undefined && end !== undefined) {
        edits.push({ start, end, content: node.type === "html" ? "" : literal(node.alt ?? "") });
      }
      return;
    }
    if (node.type === "text" && start !== undefined && end !== undefined) {
      for (
        let at = text.indexOf("!", start);
        at !== -1 && at < end;
        at = text.indexOf("!", at + 1)
      ) {
        if (/[[`]/.test(text[at + 1] ?? "") && !isEscaped(text, at)) {
          edits.push({ start: at, end: at + 1, content: "\\!" });
        }
      }
      return;
    }
    if ("children" in node) for (const child of node.children) visit(child);
  };
  visit(root);
  return edits.sort((left, right) => left.start - right.start);
}

/**
 * A factory ask's body as Markdown the phone can show without loading anything: a model wrote
 * it, and the native renderer fetches images, including ones it rewrites from raw `<img>` tags.
 */
export function inertAskMarkdown(markdown: string): string {
  let text = markdown.replace(/^\uFEFF+/, "");
  for (let pass = 0; pass < MAX_PASSES; pass++) {
    const edits = loadingEdits(text, parser.parse(text));
    if (edits.length === 0) return text;
    let next = "";
    let offset = 0;
    for (const edit of edits) {
      next += text.slice(offset, edit.start) + edit.content;
      offset = edit.end;
    }
    text = next + text.slice(offset);
  }
  return literal(markdown);
}

/**
 * The native view's props for an ask's body. The native parser can read the sanitized text
 * differently, so math stays off and an image it still finds shows its alt text with an empty
 * source, which keeps the placeholder without a request; a missing source would load the URL.
 * Only web pages open from a link.
 */
export function askBodyMarkdownProps(
  body: string,
  view: {
    readonly altText: (alt: string) => ReactElement;
    readonly openWebLink: (href: string) => void;
  },
) {
  return {
    markdown: inertAskMarkdown(body),
    math: false,
    renderImage: (image) => view.altText(image.alt ?? ""),
    resolveImageSource: () => ({ uri: "" }),
    onLinkPress: (href) => {
      if (/^https:\/\//i.test(href)) view.openWebLink(href);
    },
  } satisfies Partial<SelectableMarkdownTextProps>;
}

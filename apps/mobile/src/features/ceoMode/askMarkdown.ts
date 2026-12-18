import type { Nodes, Root } from "mdast";
import remarkGfm from "remark-gfm";
import remarkParse from "remark-parse";
import { unified } from "unified";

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

/** Images become their alt text and raw HTML goes, in source order. */
function loadingEdits(root: Root): ReadonlyArray<Edit> {
  const edits: Array<Edit> = [];
  const visit = (node: Nodes) => {
    if (node.type === "image" || node.type === "imageReference" || node.type === "html") {
      const start = node.position?.start.offset;
      const end = node.position?.end.offset;
      if (start !== undefined && end !== undefined) {
        edits.push({ start, end, content: node.type === "html" ? "" : literal(node.alt ?? "") });
      }
      return;
    }
    if ("children" in node) for (const child of node.children) visit(child);
  };
  visit(root);
  return edits;
}

/**
 * A factory ask's body as Markdown the phone can show without loading anything: a model wrote
 * it, and the native renderer fetches images, including ones it rewrites from raw `<img>` tags.
 */
export function inertAskMarkdown(markdown: string): string {
  let text = markdown.replace(/^﻿/, "");
  for (let pass = 0; pass < MAX_PASSES; pass++) {
    const edits = loadingEdits(parser.parse(text));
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

/** Only web pages open from an ask's body; other schemes stay inert text. */
export const isAskBodyLink = (href: string): boolean => /^https:\/\//i.test(href);

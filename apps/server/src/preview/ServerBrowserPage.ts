// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-date, effecttsgo/global-timers -- Playwright callbacks run outside the Effect runtime.

import { PROVIDER_SEND_TURN_MAX_FILE_BYTES } from "@t3tools/contracts/chatAttachment";
import type { BrowserRecordingFrameRate } from "@t3tools/contracts/preview";
import type {
  PreviewAutomationClickInput,
  PreviewAutomationConsoleEntry,
  PreviewAutomationDragInput,
  PreviewAutomationEvaluateInput,
  PreviewAutomationHoverInput,
  PreviewAutomationNetworkEntry,
  PreviewAutomationObservation,
  PreviewAutomationPressInput,
  PreviewAutomationScrollInput,
  PreviewAutomationSelectInput,
  PreviewAutomationSelectResult,
  PreviewAutomationSnapshot,
  PreviewAutomationSnapshotStage,
  PreviewAutomationTypeInput,
  PreviewAutomationUploadInput,
  PreviewAutomationWaitForInput,
} from "@t3tools/contracts/previewAutomation";
import * as Function from "effect/Function";
import * as Schema from "effect/Schema";
import type { CDPSession, ConsoleMessage, Frame, JSHandle, Locator, Page } from "playwright-core";
import * as NodeCrypto from "node:crypto";
import * as NodeUtil from "node:util";
import { fieldValue, VALUE_FORMATS, type ValueFieldType } from "./fieldValue.ts";
import * as HumanInput from "./HumanInput.ts";
import { BrowserControlInterrupted } from "./SessionControl.ts";
import { rawAsset } from "../rawAsset.ts";

const isBrowserControlInterrupted = Schema.is(BrowserControlInterrupted);

const MAX_EVALUATION_BYTES = 64_000;
const MAX_VISIBLE_TEXT_LENGTH = 20_000;
const MAX_SCREENSHOT_WIDTH = 1280;
// Two attempts must fit in a snapshot's 10-second deadline.
const SCREENSHOT_TIMEOUT_MS = 3_000;
// Bound isolated-world JPEG shrinking so a JS dialog or busy page falls back instead of dropping stills.
const SHRINK_STILL_TIMEOUT_MS = 500;
const WAIT_POLL_MS = 100;
const FRAME_TEXT_PROBE_MS = 500;
export const DIAGNOSTIC_BUFFER_LIMIT = 200;

export class ServerBrowserOperationError extends Schema.TaggedError<ServerBrowserOperationError>()(
  "ServerBrowserOperationError",
  {
    tag: Schema.String,
    message: Schema.String,
    detail: Schema.optional(Schema.Unknown),
    cause: Schema.optional(Schema.Defect()),
  },
) {}

const isServerBrowserOperationError = Schema.is(ServerBrowserOperationError);

export const toOperationError = (
  cause: unknown,
  timeoutMs?: number,
): ServerBrowserOperationError => {
  if (isBrowserControlInterrupted(cause))
    return new ServerBrowserOperationError({
      tag: "PreviewAutomationControlInterruptedError",
      message: cause.message,
      detail: cause.reason,
    });
  if (isServerBrowserOperationError(cause)) return cause;
  const message = cause instanceof Error ? cause.message : String(cause);
  const firstLine = message.split("\n")[0] ?? message;
  if (cause instanceof Error && cause.name === "TimeoutError") {
    return new ServerBrowserOperationError({
      tag: "PreviewAutomationTimeoutError",
      message: withActionabilityReason(firstLine, cause),
      detail: timeoutMs === undefined ? undefined : { timeoutMs },
    });
  }
  if (/while parsing selector|Unknown engine|Unexpected token/i.test(message)) {
    return new ServerBrowserOperationError({
      tag: "PreviewAutomationInvalidSelectorError",
      message: firstLine,
    });
  }
  if (/not an <input>|not editable|not an editable/i.test(message)) {
    return new ServerBrowserOperationError({
      tag: "PreviewAutomationTargetNotEditableError",
      message: firstLine,
    });
  }
  return new ServerBrowserOperationError({
    tag: "PreviewAutomationExecutionError",
    message: firstLine,
  });
};

/** Playwright puts why an element was not actionable in its call log, below the first line. */
const withActionabilityReason = (message: string, cause: Error) => {
  // Call logs can include page text, markup and URLs. Only pass through known wait states.
  const lines = NodeUtil.stripVTControlCharacters(cause.message).split("\n");
  for (const entry of lines.reverse()) {
    const line = entry.trim().replace(/^(?:-|\d+ ×) /, "");
    if (line.endsWith(" intercepts pointer events")) {
      return `${message} Playwright last saw: another element intercepts pointer events.`;
    }
    if (
      /^element is (?:not (?:visible|enabled|stable|editable)|outside of the viewport)$/.test(
        line,
      ) ||
      line === "waiting for scheduled navigations to finish" ||
      line === "element was detached from the DOM, retrying"
    ) {
      return `${message} Playwright last saw: ${line}.`;
    }
    if (line.startsWith("locator resolved to ")) break;
    if (line.startsWith("waiting for locator(")) {
      return `${message} Playwright was waiting for the locator to match.`;
    }
  }
  return message;
};

const DEFAULT_TIMEOUT_MS = 15_000;
const TARGET_COUNT_MS = 250;

const pageRefs = new WeakMap<
  Page,
  { generation: string; epoch: string; refs: Map<string, string> }
>();
// A compact runtime namespace prevents old refs from aliasing after a server restart.
const refNamespace = NodeCrypto.randomUUID().slice(0, 8);
let snapshotSequence = 0;
const nextRefGeneration = () => `${refNamespace}-${(++snapshotSequence).toString(36)}`;

type PageQuietState = {
  actionsInFlight: number;
  quietFloorAt: number | undefined;
};

const pageQuiet = new WeakMap<Page, PageQuietState>();

const quietStateFor = (page: Page): PageQuietState => {
  let state = pageQuiet.get(page);
  if (!state) {
    state = { actionsInFlight: 0, quietFloorAt: undefined };
    pageQuiet.set(page, state);
  }
  return state;
};

const markQuietFloor = (page: Page) => {
  quietStateFor(page).quietFloorAt = performance.now();
};

const trackPageAction = async <A>(page: Page, run: () => Promise<A>): Promise<A> => {
  const state = quietStateFor(page);
  state.actionsInFlight += 1;
  state.quietFloorAt = performance.now();
  try {
    return await run();
  } finally {
    state.actionsInFlight -= 1;
    state.quietFloorAt = performance.now();
  }
};

/** A takeover revokes previously issued refs even when the document stays unchanged. */
export const invalidateRefs = (page: Page) => {
  markQuietFloor(page);
  const state = pageRefs.get(page);
  if (state) {
    state.epoch = state.generation = nextRefGeneration();
    state.refs.clear();
  }
};

const refsFor = (page: Page) => {
  let state = pageRefs.get(page);
  if (!state) {
    state = {
      generation: nextRefGeneration(),
      epoch: nextRefGeneration(),
      refs: new Map<string, string>(),
    };
    pageRefs.set(page, state);
    page.on("framenavigated", () => invalidateRefs(page));
    page.on("framedetached", () => invalidateRefs(page));
    page.on("dialog", () => markQuietFloor(page));
  }
  return state;
};

const targetLocator = (
  page: Page,
  input: { readonly locator?: string | undefined; readonly selector?: string | undefined },
): Locator | null => {
  const selector = input.locator ?? input.selector;
  if (selector === undefined) return null;
  const engines = selector.replace(
    /\\.|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`/g,
    " ",
  );
  if (/(?:^|>>)\s*\*?aria-ref\s*=/.test(engines)) {
    const ref = /^\s*aria-ref\s*=\s*(\S+)\s*$/.exec(selector)?.[1];
    const nativeRef = ref === undefined ? undefined : pageRefs.get(page)?.refs.get(ref);
    if (nativeRef === undefined) {
      throw new ServerBrowserOperationError({
        tag: "PreviewAutomationInvalidSelectorError",
        message:
          "This element ref is stale or belongs to another tab. Take a fresh snapshot and use its locator.",
        detail: { staleRef: true },
      });
    }
    return page.locator(`aria-ref=${nativeRef}`);
  }
  // Playwright's strict locators reject ambiguous controls rather than acting on row one.
  return page.locator(selector);
};

export type PointerReporter = (
  point: { readonly x: number; readonly y: number },
  phase: "move" | "click",
) => Promise<void>;
const noPointer: PointerReporter = async () => {};

// Locator.scrollIntoViewIfNeeded resolves its node once and fails when the page replaces it; the
// input actions after it re-resolve, so the scroll does too, within the same timeout.
const DETACHED = /^locator\.scrollIntoViewIfNeeded: Element is not attached to the DOM(?:\n|$)/;

const scrollIntoView = async (locator: Locator, timeout: number) => {
  const deadline = Date.now() + timeout;
  for (;;) {
    try {
      return await locator.scrollIntoViewIfNeeded({ timeout: Math.max(1, deadline - Date.now()) });
    } catch (cause) {
      if (!(cause instanceof Error && DETACHED.test(cause.message)) || Date.now() >= deadline) {
        throw cause;
      }
    }
  }
};

const targetPoint = async (
  page: Page,
  locator: Locator | null,
  input: {
    readonly x?: number | undefined;
    readonly y?: number | undefined;
    readonly humanLike?: boolean | undefined;
  },
  timeout: () => number,
) => {
  if (locator === null) return { x: input.x ?? 0, y: input.y ?? 0 };
  await scrollIntoView(locator, timeout());
  const box = await locator.boundingBox({ timeout: timeout() });
  if (box && input.humanLike) return HumanInput.pointIn(box);
  if (box) return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
  const viewport = page.viewportSize();
  return { x: (viewport?.width ?? 0) / 2, y: (viewport?.height ?? 0) / 2 };
};

const SNAPSHOT_SCRIPT = rawAsset("preview/snapshot.raw.js");

const MASKED_VALUE = "••••••••";

/**
 * A `data:` URL carries its content, which can be a whole file, and URLs and diagnostics
 * reach tool results and provider logs. Keeps only the media type: the payload can hold any
 * character and parameters are page-chosen too.
 */
export const withoutDataPayload = (url: string) => {
  // Read the scheme as a browser would: it ignores leading controls and spaces, and tabs and
  // newlines anywhere. A snapshot's YAML value may be quoted and escaped; an escape that isn't a
  // tab or newline still decodes to something that can't start a scheme.
  const value = url
    .replace(/^["']/, "")
    .replace(/\\(x[\da-f]{2}|u[\da-f]{4}|.)/gi, (_escape, code: string) =>
      code.length > 1
        ? String.fromCharCode(Number.parseInt(code.slice(1), 16))
        : ({ t: "\t", n: "\n", r: "\r", '"': '"', "\\": "\\" }[code] ?? "\u0001"),
    )
    .replace(/[\t\n\r]/g, "")
    .replace(/^[\u0000-\u0020]+/, "");
  const parsed = /^data:([^,;]*)/i.exec(value);
  if (!parsed) return url;
  const type = parsed[1]!.trim();
  const mediaType = /^[\w.+-]{1,64}\/[\w.+-]{1,64}$/.test(type) ? type : "";
  return `data:${mediaType},…`;
};

/**
 * Chromium's own console messages, which carry no arguments, quote `data:` URLs whole, as in a
 * blocked navigation or a CSP violation. Everything after the first one goes, since Chromium
 * accepts any type and a payload can hold any character. What a page logs itself is its own
 * text, like anything else it shows, so it stays.
 */
export const consoleText = (message: ConsoleMessage) =>
  message.args().length > 0
    ? message.text()
    : message.text().replace(/(?<![a-z\d])data:[^,;]*[,;][\s\S]*/i, withoutDataPayload);

// Split on LF alone: a value keeps any U+2028 that a multiline regex would treat as a line end.
const withoutTreeDataPayloads = (tree: string) =>
  tree
    .split("\n")
    .map((line) => {
      const url = /^(\s*- \/url: )(.*)$/s.exec(line);
      return url ? url[1] + withoutDataPayload(url[2]!) : line;
    })
    .join("\n");

// The broker waits 15s for the host; a snapshot, retry included, answers well before.
const SNAPSHOT_TIMEOUT_MS = 10_000;
const FRAME_ANSWER_MS = 1_000;
const CATCH_UP_FRAMES = 30;
const CATCH_UP_LIMIT_MS = 2_000;

// Include password and CSS-masked text in open shadow roots, normalized like accessible text.
const DOTTED_SCRIPT = rawAsset("preview/maskedText.raw.js");

const pageChanged = () =>
  new ServerBrowserOperationError({
    tag: "PreviewAutomationExecutionError",
    message: "The page changed while capturing its snapshot. Take another snapshot.",
  });

type SnapshotStage = typeof PreviewAutomationSnapshotStage.Type;

/**
 * Running stages are counted, since a retry can overlap the previous attempt's unanswered
 * screenshot. A stage whose own timeout fired has stopped running but is still the cause.
 */
interface SnapshotStages {
  readonly running: Map<SnapshotStage, number>;
  readonly timedOut: Set<SnapshotStage>;
}

const snapshotTimedOut = (stages?: SnapshotStages) =>
  new ServerBrowserOperationError({
    tag: "PreviewAutomationTimeoutError",
    message: `Snapshot capture timed out after ${SNAPSHOT_TIMEOUT_MS}ms. Try the snapshot again.`,
    detail: {
      timeoutMs: SNAPSHOT_TIMEOUT_MS,
      pendingStages: stages ? [...new Set([...stages.timedOut, ...stages.running.keys()])] : [],
    },
  });

const frameUnanswered = () =>
  new ServerBrowserOperationError({
    tag: "PreviewAutomationTimeoutError",
    message: `A frame on the page didn't answer within ${FRAME_ANSWER_MS}ms, so its content couldn't be checked for hidden values. Try the snapshot again.`,
    detail: { timeoutMs: FRAME_ANSWER_MS, pendingStages: ["frames"] },
  });

const isTimeout = (cause: unknown) => cause instanceof Error && cause.name === "TimeoutError";

const VALUE_TOO_LONG = "A password field holds a value too long to hide, so no snapshot was taken.";

/** Reuse one CDP session per out-of-process frame across snapshots. */
const frameSessions = new WeakMap<Frame, Promise<CDPSession>>();

/** Returns undefined on failure or frame timeout. */
const answered = <A>(promise: Promise<A>, limitMs = FRAME_ANSWER_MS) => {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<undefined>((resolve) => {
    timer = setTimeout(() => resolve(undefined), limitMs);
  });
  return Promise.race([promise.catch(() => undefined), late]).finally(() => clearTimeout(timer));
};

/** Isolated worlds prevent spoofing; desktop out-of-process frames use page worlds. Missing own-frame reads or changed frames fail; other missing reads return undefined. */
const openReaders = async (page: Page, cdp: CDPSession) => {
  const frames = page.frames();
  const owners = new Map<Frame, CDPSession | null | undefined>(
    await Promise.all(
      frames.map(async (frame) => {
        if (frame === page.mainFrame()) return [frame, cdp] as const;
        const session = frameSessions.get(frame) ?? page.context().newCDPSession(frame);
        frameSessions.set(frame, session);
        try {
          return [frame, await session] as const;
        } catch (cause) {
          frameSessions.delete(frame);
          // CdpRelay supports only the page; other refusals fall back to the parent session, failing if the frame is absent.
          const desktop = String(cause).includes("Only this preview tab's page can be attached");
          return [frame, desktop ? null : undefined] as const;
        }
      }),
    ),
  );
  const ownerOf = (frame: Frame): CDPSession | null => {
    const owner = owners.get(frame);
    if (owner !== undefined) return owner;
    const parent = frame.parentFrame();
    return parent ? ownerOf(parent) : null;
  };
  const sessionReader = (frame: Frame, session: CDPSession) => {
    const owned = frames.filter((each) => ownerOf(each) === session);
    const open = async () => {
      const { frameTree } = await session.send("Page.getFrameTree");
      const ids = (node: typeof frameTree): Array<string> => [
        node.frame.id,
        ...(node.childFrames ?? []).flatMap(ids),
      ];
      // A frame Playwright knows but this session doesn't would go unread.
      if (ids(frameTree).length !== owned.length) throw pageChanged();
      return Promise.all(
        ids(frameTree).map(async (frameId) => {
          const world = await session.send("Page.createIsolatedWorld", {
            frameId,
            worldName: "t3-preview",
          });
          return world.executionContextId;
        }),
      );
    };
    let contexts: ReturnType<typeof open> | undefined;
    const read = async () => {
      const values = (contexts ??= open()).then((ids) =>
        Promise.all(
          ids.map(async (contextId) => {
            const { result, exceptionDetails } = await session.send("Runtime.evaluate", {
              contextId,
              expression: DOTTED_SCRIPT,
              returnByValue: true,
            });
            if (exceptionDetails) throw pageChanged();
            return result.value as Array<string>;
          }),
        ),
      );
      try {
        return (await values).flat();
      } catch (cause) {
        // The frame may have moved to another process; the next snapshot opens a new session.
        if (session !== cdp) {
          frameSessions.delete(frame);
          void session.detach().catch(Function.constVoid);
        }
        throw cause;
      }
    };
    return { frames: owned, read };
  };
  const readers = [
    sessionReader(page.mainFrame(), cdp),
    ...frames.flatMap((frame) => {
      const owner = owners.get(frame);
      if (owner) return owner === cdp ? [] : [sessionReader(frame, owner)];
      const own = () => frame.evaluate(DOTTED_SCRIPT) as Promise<Array<string>>;
      return ownerOf(frame) === null ? [{ frames: [frame], read: own }] : [];
    }),
  ];
  return {
    readers,
    read: async (before?: ReadonlyArray<unknown>) => {
      const now = page.frames();
      if (now.length !== frames.length || now.some((frame, i) => frame !== frames[i])) {
        throw pageChanged();
      }
      return Promise.all(
        readers.map((reader, i) => {
          if (i === 0) return reader.read().catch(() => Promise.reject(pageChanged()));
          return before && !before[i] ? undefined : answered(reader.read());
        }),
      );
    },
  };
};

/** Short values need word boundaries to avoid masking unrelated text. */
const dottedPattern = (values: ReadonlyArray<string>) => {
  const sources = values
    .flatMap((value) => {
      const json = JSON.stringify(value).slice(1, -1);
      // Playwright writes control characters like JSON does, with \xNN for the unnamed ones.
      const quoted = value.replace(/[\\"\p{Cc}]/gu, (char) =>
        '\\"\b\f\n\r\t'.includes(char)
          ? JSON.stringify(char).slice(1, -1)
          : `\\x${char.charCodeAt(0).toString(16).padStart(2, "0")}`,
      );
      const forms = [value, json, quoted].flatMap((form) => [form, form.replaceAll("'", "''")]);
      return [...new Set(forms)].map((form) => ({ form, word: value.length < 4 }));
    })
    // Longest first, so a form inside another never leaves the rest showing.
    .toSorted((a, b) => b.form.length - a.form.length)
    .map(({ form, word }) => {
      const literal = form.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      return word ? `(?<![\\p{L}\\p{N}_])${literal}(?![\\p{L}\\p{N}_])` : literal;
    });
  if (sources.length === 0) return undefined;
  const pattern = new RegExp(sources.join("|"), "gu");
  try {
    // Force regex compilation for one-byte and two-byte strings now; size errors name every value.
    pattern.test("");
    pattern.test("\u2022");
  } catch {
    throw new ServerBrowserOperationError({
      tag: "PreviewAutomationExecutionError",
      message: VALUE_TOO_LONG,
    });
  }
  return pattern;
};

// Playwright single-quotes keys containing ': ' and leaves /.../ names unquoted. Recognize only its attributes so name text cannot spoof them.
const TREE_LINE =
  /^(\s*- '?[^\s"':]+)( "(?:[^"\\]|\\.)*"| \/(?:.*?\/)?)?((?: \[(?:active|aria-hidden|checked(?:=mixed)?|disabled|expanded|invalid(?:=grammar|=spelling)?|level=\d+|pressed(?:=mixed)?|selected|ref=(?:f\d+)?e\d+|cursor=pointer|box=-?\d+,-?\d+,\d+,\d+)\])*'?)(:.*)?$/;

/** Preserve roles and attributes so refs work; unquoted /.../ names can make matches cross boundaries. */
const maskTree = (tree: string, dotted: RegExp) =>
  tree
    .split("\n")
    .map((line) => {
      const node = TREE_LINE.exec(line);
      const name = node?.[1]?.length ?? 0;
      const attributes = name + (node?.[2]?.length ?? 0);
      const end = attributes + (node?.[3]?.length ?? 0);
      const kept = (from: number, to: number) => to <= name || (from >= attributes && to <= end);
      return line.replace(dotted, (match: string, offset: number) =>
        kept(offset, offset + match.length) ? match : MASKED_VALUE,
      );
    })
    .join("\n");

export const EXTENSION_FRAME = "chrome-extension://";
const VALUE_ROLES = new Set(["textbox", "searchbox", "combobox", "spinbutton"]);
// What a password manager displays besides labels: one-time codes ("482 913") and suggested passwords.
const ONE_TIME_CODE = /(?<!\d)\d{3,4}[ \u00a0]?\d{3,4}(?!\d)/g;
const generatedSecret = (token: string) =>
  !/^[^@\s]+@[^@\s]+\.\w+$/.test(token) &&
  !/^[a-z][\w+.-]*:\/\//i.test(token) &&
  [/[a-z]/, /[A-Z]/, /\d/, /[^A-Za-z\d]/].filter((kind) => kind.test(token)).length >= 3;
const redactExtensionText = (text: string) =>
  text
    .replace(ONE_TIME_CODE, MASKED_VALUE)
    .replace(/\S{12,}/g, (token) => (generatedSecret(token) ? MASKED_VALUE : token));

/**
 * An extension frame's tree as one labelled node with page-relative boxes. Field values go and
 * codes or generated passwords in text are masked: agents get the labels and buttons only.
 */
export const extensionTree = (
  title: string,
  tree: string,
  frame: {
    readonly x: number;
    readonly y: number;
    readonly width: number;
    readonly height: number;
  },
) => {
  const box = (x: number, y: number, width: number, height: number) =>
    `[box=${Math.round(x)},${Math.round(y)},${Math.round(width)},${Math.round(height)}]`;
  // A frame clips what lies outside it, such as 1Password's collapsed "Other logins" list.
  let clippedAt: number | undefined;
  const lines = tree.split("\n").flatMap((line) => {
    const node = TREE_LINE.exec(line);
    if (!node) return [];
    const [, head = "", name = "", attributes = "", value] = node;
    const indent = head.length - head.trimStart().length;
    if (clippedAt !== undefined && indent > clippedAt) return [];
    clippedAt = undefined;
    const at = /\[box=(-?\d+),(-?\d+),(\d+),(\d+)\]/.exec(attributes)?.slice(1).map(Number);
    if (
      at &&
      (at[0]! >= frame.width ||
        at[1]! >= frame.height ||
        at[0]! + at[2]! <= 0 ||
        at[1]! + at[3]! <= 0)
    ) {
      clippedAt = indent;
      return [];
    }
    const role = head.replace(/^\s*- '?/, "");
    const shownName = name.startsWith(' "')
      ? ` "${redactExtensionText(name.slice(2, -1))}"`
      : redactExtensionText(name);
    const shownAttributes = attributes.replace(
      /\[box=(-?\d+),(-?\d+),(\d+),(\d+)\]/,
      (_match, x: string, y: string, width: string, height: string) =>
        box(frame.x + Number(x), frame.y + Number(y), Number(width), Number(height)),
    );
    const shownValue =
      value === undefined || value === ":"
        ? (value ?? "")
        : VALUE_ROLES.has(role)
          ? ""
          : `: ${redactExtensionText(value.slice(1).trimStart())}`;
    return [`  ${head}${shownName}${shownAttributes}${shownValue}`];
  });
  const label = JSON.stringify(redactExtensionText(title.trim() || "extension"));
  return [
    `- extension ${label} ${box(frame.x, frame.y, frame.width, frame.height)}:`,
    ...lines,
  ].join("\n");
};

/**
 * Extension UI the page tree can't reach, such as 1Password's panels in closed shadow roots.
 * Playwright reads each frame in its own utility world, which page script can't touch, and
 * its refs resolve into that frame; desktop tabs route the click there (GuestInput).
 */
const extensionTrees = async (page: Page, pageTree: string, deadline: number) => {
  let shown = pageTree;
  const trees: string[] = [];
  for (const frame of page.frames()) {
    if (!frame.url().startsWith(EXTENSION_FRAME)) continue;
    const timeout = deadline - Date.now();
    if (timeout < 200) break;
    try {
      const owner = await frame.frameElement();
      const box = await owner
        .boundingBox()
        .finally(() => void owner.dispose().catch(Function.constVoid));
      if (!box || box.width < 2 || box.height < 2) continue;
      const [title, tree] = await Promise.all([
        answered(frame.title()),
        frame.locator("body").ariaSnapshot({ mode: "ai", boxes: true, timeout }),
      ]);
      const prefix = /\[ref=(f\d+)e\d+\]/.exec(tree)?.[1];
      // Frames the page tree already shows, or one nested in an earlier extension frame.
      if (!prefix || shown.includes(`[ref=${prefix}e`)) continue;
      const node = extensionTree(title ?? "", tree, box);
      trees.push(node);
      shown += `\n${node}`;
    } catch {
      // A panel that closed mid-read is simply absent.
    }
  }
  return trees;
};

type FrameElement = {
  readonly offsetWidth: number;
  readonly offsetHeight: number;
  readonly clientLeft: number;
  readonly clientTop: number;
  getBoundingClientRect(): { readonly width: number; readonly height: number };
};

// Serialized into the page's main world, so it must not reference module scope.
const frameContentOffset = (element: unknown) => {
  const iframe = element as FrameElement;
  const style = (
    globalThis as unknown as {
      getComputedStyle: (element: unknown) => {
        readonly paddingLeft: string;
        readonly paddingTop: string;
      };
    }
  ).getComputedStyle(iframe);
  const rect = iframe.getBoundingClientRect();
  const scaleX = rect.width / iframe.offsetWidth || 1;
  const scaleY = rect.height / iframe.offsetHeight || 1;
  return {
    x: (iframe.clientLeft + Number.parseFloat(style.paddingLeft)) * scaleX,
    y: (iframe.clientTop + Number.parseFloat(style.paddingTop)) * scaleY,
    scaleX,
    scaleY,
  };
};

const TREE_BOX = / \[box=(-?\d+),(-?\d+),(\d+),(\d+)\]/;

/** Playwright measures boxes from their own frame's corner; clicks by coordinates use the page's viewport. */
const withViewportBoxes = async (page: Page, tree: string) => {
  if (page.frames().length === 1) return tree;
  const lines = await Promise.all(
    tree.split("\n").map(async (line) => {
      const node = TREE_LINE.exec(line);
      const attributes = node?.[3] ?? "";
      const box = TREE_BOX.exec(attributes)?.slice(1).map(Number);
      if (!node || !box) return { line };
      const ref =
        /^\s*- iframe$/.test(node[1]!) && node[4] === ":" && /\[ref=(\w+)\]/.exec(attributes);
      const content = ref
        ? await page.locator(`aria-ref=${ref[1]}`).evaluate(frameContentOffset, undefined, {
            timeout: 2_000,
          })
        : undefined;
      const start = node[1]!.length + (node[2]?.length ?? 0);
      return { line, box, attributes, start, content };
    }),
  );
  const enclosing: Array<{ indent: number; x: number; y: number; scaleX: number; scaleY: number }> =
    [];
  return lines
    .map(({ line, box, attributes, start, content }) => {
      const indent = line.search(/\S/);
      while (enclosing.length > 0 && indent <= enclosing.at(-1)!.indent) enclosing.pop();
      if (!box) return line;
      const frame = enclosing.at(-1) ?? { x: 0, y: 0, scaleX: 1, scaleY: 1 };
      const [left, top, width, height] = box as [number, number, number, number];
      const x = frame.x + left * frame.scaleX;
      const y = frame.y + top * frame.scaleY;
      if (content) {
        enclosing.push({
          indent,
          x: x + content.x * frame.scaleX,
          y: y + content.y * frame.scaleY,
          scaleX: frame.scaleX * content.scaleX,
          scaleY: frame.scaleY * content.scaleY,
        });
      }
      const shifted = [x, y, width * frame.scaleX, height * frame.scaleY].map(Math.round);
      return (
        line.slice(0, start) +
        attributes.replace(TREE_BOX, ` [box=${shifted.join(",")}]`) +
        line.slice(start + attributes.length)
      );
    })
    .join("\n");
};

/** Chromium sizes the capture, so the reported size is read from the PNG header. */
const pngSize = (base64: string) => {
  const header = Buffer.from(base64.slice(0, 32), "base64");
  return { width: header.readUInt32BE(16), height: header.readUInt32BE(20) };
};

const jpegSize = (base64: string) => {
  const bytes = Buffer.from(base64, "base64");
  if (bytes.length < 4 || bytes.readUInt16BE(0) !== 0xffd8)
    throw new Error("Invalid JPEG screenshot.");
  let offset = 2;
  while (offset < bytes.length) {
    if (bytes[offset++] !== 0xff) throw new Error("Invalid JPEG screenshot.");
    while (bytes[offset] === 0xff) offset++;
    const marker = bytes[offset++];
    if (marker === undefined || marker === 0xd9 || marker === 0xda) break;
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) continue;
    if (offset + 2 > bytes.length) break;
    const length = bytes.readUInt16BE(offset);
    if (length < 2 || offset + length > bytes.length) break;
    if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) {
      if (length < 7) break;
      const height = bytes.readUInt16BE(offset + 3);
      const width = bytes.readUInt16BE(offset + 5);
      if (width && height) return { width, height };
      break;
    }
    offset += length;
  }
  throw new Error("Invalid JPEG screenshot.");
};

/**
 * A page's display ratio and CSS viewport, read in an isolated world since page script can
 * reassign `devicePixelRatio`, `innerWidth`, and `innerHeight` in its own, and its page zoom.
 */
const readPageMetrics = async (cdp: CDPSession) => {
  const { frameTree } = await cdp.send("Page.getFrameTree");
  const { executionContextId } = await cdp.send("Page.createIsolatedWorld", {
    frameId: frameTree.frame.id,
    worldName: "t3-preview-metrics",
  });
  let { cssVisualViewport } = await cdp.send("Page.getLayoutMetrics");
  // Desktop zoom applies asynchronously; bracket the CSS metrics to reject a torn read.
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const zoom = cssVisualViewport.zoom ?? 1;
    const { result } = await cdp.send("Runtime.evaluate", {
      expression: "({ ratio: devicePixelRatio, width: innerWidth, height: innerHeight })",
      contextId: executionContextId,
      returnByValue: true,
    });
    ({ cssVisualViewport } = await cdp.send("Page.getLayoutMetrics"));
    if ((cssVisualViewport.zoom ?? 1) === zoom) {
      const { ratio, width, height } = result.value as {
        readonly ratio: number;
        readonly width: number;
        readonly height: number;
      };
      return { ratio, width, height, zoom };
    }
  }
  throw new Error(
    "The page's zoom kept changing while the snapshot read its size. Try the snapshot again.",
  );
};

/** Runs in the page's own isolated world, as the server has no image library. */
const SHRINK_IMAGE = rawAsset("preview/shrinkImage.raw.js");

const shrinkImage = async (
  cdp: CDPSession,
  encoded: string,
  mimeType: "image/png" | "image/jpeg",
  width: number,
  height: number,
  quality?: number,
) => {
  const { frameTree } = await cdp.send("Page.getFrameTree");
  const { executionContextId } = await cdp.send("Page.createIsolatedWorld", {
    frameId: frameTree.frame.id,
    worldName: "t3-preview-screenshot",
  });
  const { result, exceptionDetails } = await cdp.send("Runtime.callFunctionOn", {
    functionDeclaration: SHRINK_IMAGE,
    executionContextId,
    arguments: [
      { value: encoded },
      { value: mimeType },
      { value: width },
      { value: height },
      ...(quality === undefined ? [] : [{ value: quality }]),
    ],
    awaitPromise: true,
    returnByValue: true,
  });
  if (exceptionDetails) throw new Error("The snapshot could not shrink its screenshot.");
  return result.value as string;
};

// Never pass a clip scale: Chromium mirrors the top-left of the page into a `backdrop-filter`
// in any capture it shrinks.
export const captureViewport = async (
  cdp: CDPSession,
  options: {
    readonly format: "png" | "jpeg";
    readonly quality?: number;
    readonly maxWidth?: number;
    readonly maxHeight?: number;
    readonly timeoutMs?: number;
  },
) => {
  const timeoutMs = options.timeoutMs ?? SCREENSHOT_TIMEOUT_MS;
  const deadline = performance.now() + timeoutMs;
  const capture = cdp.send("Page.captureScreenshot", {
    format: options.format,
    ...(options.quality === undefined ? {} : { quality: options.quality }),
  });
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () =>
        reject(
          new ServerBrowserOperationError({
            tag: "PreviewAutomationExecutionError",
            message:
              "The browser is not producing screenshot frames. For a desktop tab, show or restore the T3 Code window and try again.",
          }),
        ),
      timeoutMs,
    );
  });
  // Hidden native guests can leave CDP captures pending forever. This deadline also
  // releases a viewer's still-capture lock, which an agent snapshot may be waiting for.
  const { data } = await Promise.race([capture, expired]).finally(() => clearTimeout(timer));
  if (
    options.format !== "jpeg" ||
    (options.maxWidth === undefined && options.maxHeight === undefined)
  ) {
    return data;
  }
  let size: { readonly width: number; readonly height: number };
  try {
    size = jpegSize(data);
  } catch {
    return data;
  }
  const maxWidth = options.maxWidth ?? size.width;
  const maxHeight = options.maxHeight ?? size.height;
  if (size.width <= maxWidth && size.height <= maxHeight) {
    return data;
  }
  const shrinkBudgetMs = Math.min(SHRINK_STILL_TIMEOUT_MS, deadline - performance.now());
  if (shrinkBudgetMs <= 0) {
    return data;
  }
  const scale = Math.min(maxWidth / size.width, maxHeight / size.height);
  const width = Math.max(1, Math.round(size.width * scale));
  const height = Math.max(1, Math.round(size.height * scale));
  let shrinkTimer: ReturnType<typeof setTimeout> | undefined;
  try {
    const shrunk = shrinkImage(
      cdp,
      data,
      "image/jpeg",
      width,
      height,
      options.quality === undefined
        ? undefined
        : Math.min(1, Math.max(0.01, options.quality / 100)),
    );
    shrunk.catch(Function.constVoid);
    return await Promise.race([
      shrunk,
      new Promise<string>((resolve) => {
        shrinkTimer = setTimeout(() => resolve(data), shrinkBudgetMs);
      }),
    ]);
  } catch {
    return data;
  } finally {
    clearTimeout(shrinkTimer);
  }
};

/**
 * Resolves once the page has drawn `frames` frames and every finite animation has ended. One that
 * the page pauses never ends, so the script stops waiting for it.
 */
const settle = (cdp: CDPSession, frames = 2) =>
  cdp.send("Runtime.evaluate", {
    expression: `(async () => {
      const paint = async (frames) => {
        while (frames-- > 0) await new Promise(requestAnimationFrame);
      };
      await paint(${frames});
      const ended = Promise.allSettled(document.getAnimations()
        .filter(animation => animation.playState === "running" && animation.effect?.getComputedTiming().iterations !== Infinity)
        .map(animation => animation.finished));
      await Promise.race([ended, new Promise(resolve => setTimeout(resolve, ${CATCH_UP_LIMIT_MS}))]);
      await paint(2);
    })()`,
    awaitPromise: true,
  });

/**
 * Gives a page that paints again half a second for what it put off: animations, observers, frame
 * callbacks, and what many pages fetch once they are visible. An agent then sees what a page that
 * never stopped shows.
 */
export const catchUp = (page: Page, cdp: CDPSession) =>
  answered(
    settle(cdp, CATCH_UP_FRAMES).catch(async () => {
      // The page reloaded, as Vite's do after a server restart. Playwright hears of that after `cdp`.
      await settle(cdp);
      await page.waitForLoadState();
      await settle(cdp);
    }),
    CATCH_UP_LIMIT_MS,
  );

// Shows the destination of finite transitions, not their initially transparent frame.
export const captureFinalRecordingFrame = (cdp: CDPSession, quality: number) =>
  answered(settle(cdp).then(() => captureViewport(cdp, { format: "jpeg", quality })));

const shrinkPng = (cdp: CDPSession, png: string, scale: number) => {
  const size = pngSize(png);
  return shrinkImage(
    cdp,
    png,
    "image/png",
    Math.round(size.width * scale),
    Math.round(size.height * scale),
  );
};

type SnapshotInput = {
  readonly page: Page;
  readonly cdp: CDPSession;
  readonly includeImage: boolean;
  readonly settle?: boolean;
  /** Headless pages render at the scale the server set; a desktop page at its display's. */
  readonly renderScale: number | "display";
  readonly fullScreenshot?: boolean | undefined;
  /** Observations past the agent default, for goal runs whose decider reads the whole page. */
  readonly maxTreeChars?: number;
  readonly consoleEntries: ReadonlyArray<PreviewAutomationConsoleEntry>;
  readonly networkEntries: ReadonlyArray<PreviewAutomationNetworkEntry>;
  readonly actionTimeline: PreviewAutomationSnapshot["actionTimeline"];
};

/** The scale a page renders at and its viewport in device-independent pixels. */
const renderingOf = async (input: SnapshotInput) => {
  if (input.renderScale !== "display") {
    const viewport = input.page.viewportSize() ?? { width: 1280, height: 800 };
    return { renderScale: input.renderScale, viewport };
  }
  // The display ratio a desktop page reports includes its page zoom, and its sizes are CSS pixels.
  const page = await readPageMetrics(input.cdp);
  return {
    renderScale: page.ratio / page.zoom,
    viewport: {
      width: Math.round(page.width * page.zoom),
      height: Math.round(page.height * page.zoom),
    },
  };
};

const capture = async (
  input: SnapshotInput,
  deadline: number,
  stages: SnapshotStages,
): Promise<PreviewAutomationSnapshot> => {
  const { running } = stages;
  const track = async <A>(stage: SnapshotStage, operation: () => Promise<A>) => {
    running.set(stage, (running.get(stage) ?? 0) + 1);
    try {
      const result = await operation();
      stages.timedOut.delete(stage);
      return result;
    } catch (cause) {
      if (isTimeout(cause)) stages.timedOut.add(stage);
      throw cause;
    } finally {
      const count = (running.get(stage) ?? 1) - 1;
      if (count === 0) running.delete(stage);
      else running.set(stage, count);
    }
  };
  // Text-only reads take no frame, so they skip sizing it too.
  const rendering = input.includeImage
    ? await track("metrics", () => renderingOf(input))
    : undefined;
  // A late metrics reply must not begin a capture after viewers have resumed.
  if (Date.now() >= deadline) throw snapshotTimedOut();
  const scale = rendering
    ? Math.min(1, MAX_SCREENSHOT_WIDTH / (rendering.viewport.width * rendering.renderScale))
    : 1;
  const state = refsFor(input.page);
  state.generation = nextRefGeneration();
  state.refs.clear();
  const generation = state.generation;
  const epoch = state.epoch;
  const readiness = input.settle
    ? await track("page state", () => waitForQuiet(input.page, input.cdp))
    : "dom_quiet";
  const { readers, read } = await track("frames", () => openReaders(input.page, input.cdp));
  const before = await track("frames", () => read());
  // Bracket the tree with value reads to detect changes; await tree completion before retrying failed captures.
  const pageAndScreenshot = Promise.all([
    track(
      "page state",
      () =>
        input.page.evaluate(SNAPSHOT_SCRIPT) as Promise<
          Pick<PreviewAutomationSnapshot, "url" | "title" | "loading" | "visibleText">
        >,
    ),
    rendering
      ? track("screenshot", () =>
          captureViewport(input.cdp, { format: "png" }).then(async (full) =>
            scale < 1
              ? {
                  data: await shrinkPng(input.cdp, full, scale),
                  full: input.fullScreenshot ? full : undefined,
                }
              : { data: full, full: undefined },
          ),
        )
      : { data: undefined, full: undefined },
  ]);
  void pageAndScreenshot.catch(Function.constVoid);
  // Leaves time for the second read; a frame that never loads holds the tree until then.
  const pageTree = await track("accessibility tree", () =>
    input.page.ariaSnapshot({
      mode: "ai",
      boxes: true,
      timeout: Math.max(1, deadline - Date.now() - 2_000),
    }),
  );
  const [after, viewportTree] = await Promise.all([
    track("frames", () => read(before)),
    track("frames", () => withViewportBoxes(input.page, pageTree)),
  ]);
  // A value that changed meanwhile may be in the tree under neither reading.
  if (after.some((values, i) => values && JSON.stringify(values) !== JSON.stringify(before[i]))) {
    markQuietFloor(input.page);
    throw pageChanged();
  }
  // First, so a long page's tree can't push a sign-in panel past the cut.
  const extensions = await extensionTrees(input.page, pageTree, deadline - 1_000);
  const tree = [...extensions, viewportTree].join("\n");
  const dotted = dottedPattern(after.flatMap((values) => values ?? []));
  // Unread frames can expose values only if their content appears in the tree.
  const unread = readers.flatMap((reader, i) => (after[i] ? [] : reader.frames));
  const filled = /^\s*- iframe (?:\[active\] )?\[ref=(\S+?)\].*:$/gm;
  for (const [, ref] of unread.length ? pageTree.matchAll(filled) : []) {
    const iframe = await track("frames", () =>
      input.page.locator(`aria-ref=${ref}`).elementHandle({ timeout: 2_000 }),
    );
    if (!iframe) throw pageChanged();
    const frame = await track("frames", () => iframe.contentFrame());
    void iframe.dispose().catch(Function.constVoid);
    if (frame && unread.includes(frame)) throw frameUnanswered();
  }
  const [page, { full, data }] = await pageAndScreenshot;
  if (state.generation !== generation) throw pageChanged();
  const mask = (text: string) => (dotted ? text.replace(dotted, MASKED_VALUE) : text);
  // Redacted before the cut, so a payload crossing it can't leave its start showing, and before
  // masking, which could hide the `data:` scheme behind a password value's dots.
  const redacted = withoutTreeDataPayloads(tree);
  const maskedTree = dotted ? maskTree(redacted, dotted) : redacted;
  const treeLimit = Math.max(MAX_VISIBLE_TEXT_LENGTH, input.maxTreeChars ?? 0);
  const accessibilityTree = maskedTree
    .slice(0, treeLimit)
    .replace(/\[ref=((?:f\d+)?e\d+)\]/g, (_match, nativeRef: string) => {
      const ref = `t3-${generation}-${nativeRef}`;
      state.refs.set(ref, nativeRef);
      return `[ref=${ref}]`;
    });
  const result = {
    ...page,
    url: withoutDataPayload(page.url),
    // Mask text before truncating so a value crossing the cut cannot leak its prefix.
    visibleText: mask(page.visibleText).slice(0, MAX_VISIBLE_TEXT_LENGTH),
    accessibilityTree,
    consoleEntries: [...input.consoleEntries],
    networkEntries: [...input.networkEntries],
    actionTimeline: [...input.actionTimeline],
    ...(data === undefined
      ? {}
      : { screenshot: { mimeType: "image/png" as const, data, ...pngSize(data) } }),
    ...(full !== undefined ? { fullScreenshot: { data: full, ...pngSize(full) } } : {}),
  };
  captureRevisions.set(result, {
    generation,
    epoch,
    readiness,
    truncated: maskedTree.length > treeLimit,
  });
  return result;
};

const captureRevisions = new WeakMap<
  PreviewAutomationSnapshot,
  {
    generation: string;
    epoch: string;
    truncated: boolean;
    readiness: PreviewAutomationObservation["readiness"];
  }
>();

export const QUIET_MS = 100;
export const QUIET_BUDGET_MS = 750;
export const QUIET_OBSERVER_TTL_MS = 1_500;
const QUIET_MAX_IDLE_EVENTS = 32;

// Reuse only elapsed quiet within one isolated-world document lifetime; auto-stop on idle or burst.
export const quietReadinessScript = (options?: {
  readonly quietMs?: number;
  readonly budgetMs?: number;
  readonly ttlMs?: number;
  readonly maxCreditMs?: number;
}) => {
  const quietMs = options?.quietMs ?? QUIET_MS;
  const budgetMs = options?.budgetMs ?? QUIET_BUDGET_MS;
  const ttlMs = options?.ttlMs ?? QUIET_OBSERVER_TTL_MS;
  const maxCreditMs = Math.max(0, Math.min(quietMs, options?.maxCreditMs ?? quietMs));
  return `((quietMs, budgetMs, ttlMs, maxCreditMs) => new Promise(resolve => {
    const key = "__t3ObservationReadiness";
    const now = () => performance.now();
    const inputEvents = [
      "pointerdown", "pointerup", "mousedown", "mouseup", "click", "dblclick",
      "contextmenu", "touchstart", "touchend", "keydown", "keyup",
      "beforeinput", "input", "change", "submit", "reset", "wheel", "scroll", "focusin"
    ];
    const urlEvents = ["hashchange", "popstate"];
    const docEvents = ["DOMContentLoaded", "readystatechange"];
    const inputOptions = { capture: true, passive: true };
    const urlOptions = { passive: true };
    const currentNow = now();
    const currentHref = location.href;
    const currentRoot = document.documentElement;
    let tracker = globalThis[key];
    let reused = false;

    if (
      tracker &&
      (tracker.stopped ||
        tracker.doc !== document ||
        tracker.root !== currentRoot ||
        currentNow >= tracker.expiresAt ||
        currentNow < tracker.createdAt)
    ) {
      tracker.stop();
      tracker = undefined;
    }

    if (tracker) {
      reused = true;
      tracker.idleEvents = 0;
      clearTimeout(tracker.idleTimer);
      tracker.idleTimer = undefined;
    } else {
      const waiters = new Set();
      const abortWaiters = new Set();
      const state = {
        doc: document,
        root: currentRoot,
        href: currentHref,
        createdAt: currentNow,
        quietSince: document.readyState === "loading" ? null : currentNow,
        expiresAt: currentNow + ttlMs,
        idleTimer: undefined,
        idleEvents: 0,
        stopped: false,
        waiters,
        abortWaiters,
        observer: null,
        markChanged(at) {
          if (state.stopped) return;
          state.href = location.href;
          state.quietSince = document.readyState === "loading" ? null : at;
          if (waiters.size === 0) {
            state.idleEvents += 1;
            if (state.root !== document.documentElement || state.idleEvents >= ${QUIET_MAX_IDLE_EVENTS}) {
              state.stop();
            }
          } else {
            for (const notify of waiters) notify();
          }
        },
        scheduleIdle(at, lifetimeMs) {
          clearTimeout(state.idleTimer);
          state.idleTimer = undefined;
          if (state.stopped || waiters.size > 0) return;
          if (lifetimeMs <= 0 || state.root !== document.documentElement) {
            state.stop();
            return;
          }
          state.expiresAt = at + lifetimeMs;
          state.idleTimer = setTimeout(() => {
            if (waiters.size === 0) state.stop();
          }, lifetimeMs);
        },
        stop() {
          if (state.stopped) return;
          state.stopped = true;
          clearTimeout(state.idleTimer);
          state.idleTimer = undefined;
          state.observer.disconnect();
          for (const type of docEvents) document.removeEventListener(type, onActivity);
          for (const type of urlEvents) window.removeEventListener(type, onActivity, urlOptions);
          for (const type of inputEvents) window.removeEventListener(type, onActivity, inputOptions);
          window.removeEventListener("pagehide", onPageHide);
          if (globalThis[key] === state) delete globalThis[key];
        },
      };
      const onActivity = () => state.markChanged(now());
      const onPageHide = () => {
        const pending = [...abortWaiters];
        state.stop();
        for (const abort of pending) abort();
      };
      state.observer = new MutationObserver(() => state.markChanged(now()));
      state.observer.observe(document, {
        subtree: true,
        childList: true,
        attributes: true,
        characterData: true,
      });
      for (const type of docEvents) document.addEventListener(type, onActivity);
      for (const type of urlEvents) window.addEventListener(type, onActivity, urlOptions);
      for (const type of inputEvents) window.addEventListener(type, onActivity, inputOptions);
      window.addEventListener("pagehide", onPageHide, { once: true });
      globalThis[key] = state;
      tracker = state;
    }

    const pendingMutations = reused ? tracker.observer.takeRecords().length > 0 : false;
    if (
      pendingMutations ||
      tracker.href !== currentHref ||
      document.readyState === "loading" ||
      (tracker.quietSince !== null && currentNow < tracker.quietSince)
    ) {
      tracker.href = currentHref;
      tracker.quietSince = document.readyState === "loading" ? null : currentNow;
    }

    const creditCap = Math.max(0, Math.min(quietMs, maxCreditMs));
    if (tracker.quietSince !== null) {
      const floor = currentNow - creditCap;
      if (tracker.quietSince < floor) tracker.quietSince = floor;
    }

    const elapsed =
      reused && tracker.quietSince !== null && document.readyState !== "loading"
        ? Math.max(0, currentNow - tracker.quietSince)
        : 0;
    const credited = Math.min(elapsed, creditCap);
    const initialDelay = Math.max(0, quietMs - credited);

    if (document.readyState !== "loading" && initialDelay === 0) {
      tracker.scheduleIdle(currentNow, ttlMs);
      resolve("dom_quiet");
      return;
    }

    let quiet;
    let done = false;
    const finish = value => {
      if (done) return;
      done = true;
      clearTimeout(quiet);
      clearTimeout(limit);
      tracker.waiters.delete(onChange);
      tracker.abortWaiters.delete(onAbort);
      if (value === "budget_exhausted" && tracker.waiters.size === 0) {
        tracker.stop();
      } else {
        tracker.scheduleIdle(now(), ttlMs);
      }
      resolve(value);
    };
    const onChange = () => {
      clearTimeout(quiet);
      quiet = undefined;
      if (document.readyState !== "loading") {
        quiet = setTimeout(() => finish("dom_quiet"), quietMs);
      }
    };
    const onAbort = () => finish("page_changed");
    tracker.waiters.add(onChange);
    tracker.abortWaiters.add(onAbort);
    const limit = setTimeout(() => finish("budget_exhausted"), budgetMs);
    if (document.readyState !== "loading") {
      quiet = setTimeout(() => finish("dom_quiet"), initialDelay);
    }
  }))(${quietMs}, ${budgetMs}, ${ttlMs}, ${maxCreditMs})`;
};

// Isolated-world timers and observers cannot be replaced by page scripts. This
// bounds main-document mutation quiet, not network completion or app readiness.
export const waitForQuiet = async (
  page: Page,
  cdp: CDPSession,
  options?: { readonly ttlMs?: number },
): Promise<PreviewAutomationObservation["readiness"]> => {
  const { frameTree } = await cdp.send("Page.getFrameTree");
  const { executionContextId } = await cdp.send("Page.createIsolatedWorld", {
    frameId: frameTree.frame.id,
    worldName: "t3-observation-readiness",
  });
  const state = pageQuiet.get(page);
  const maxCreditMs =
    state === undefined
      ? QUIET_MS
      : state.actionsInFlight > 0
        ? 0
        : state.quietFloorAt === undefined
          ? QUIET_MS
          : Math.max(0, Math.min(QUIET_MS, performance.now() - state.quietFloorAt));
  const { result, exceptionDetails } = await cdp.send("Runtime.evaluate", {
    contextId: executionContextId,
    awaitPromise: true,
    returnByValue: true,
    expression: quietReadinessScript({
      maxCreditMs,
      ...(options?.ttlMs === undefined ? {} : { ttlMs: options.ttlMs }),
    }),
  });
  if (exceptionDetails || (result.value !== "dom_quiet" && result.value !== "budget_exhausted"))
    throw pageChanged();
  return result.value;
};

type Baseline = { revision: string; epoch: string; tree: string; at: number };
const observations = new WeakMap<Page, Map<string, Baseline>>();
const OBSERVATION_BYTES = 16_000;

/** Layout nodes that say nothing while they have no name, value, state or click handler. */
const LAYOUT_ROLES = new Set([
  "generic",
  "group",
  "table",
  "rowgroup",
  "row",
  "cell",
  "gridcell",
  "list",
  "listitem",
  "paragraph",
  "none",
  "presentation",
]);
/** Roles that are clickable by definition, so `[cursor=pointer]` on them says nothing. */
const CONTROL_ROLES = new Set([
  "link",
  "button",
  "checkbox",
  "radio",
  "switch",
  "tab",
  "menuitem",
  "menuitemcheckbox",
  "menuitemradio",
  "option",
  "combobox",
  "textbox",
  "searchbox",
  "slider",
  "spinbutton",
  "treeitem",
]);
const LEAN_LINE = /^(\s*)- ('?)([^\s"':]+)( "(?:[^"\\]|\\.)*")?((?: \[[^\]]+\])*)('?)(:.*)?$/;
// Text that is only separators such as "|", "(", "·" or "—" carries nothing an agent reads.
// Currency, math and other symbols ("$", "%", "+") stay: a price can be split across nodes.
const SEPARATOR_TEXT =
  /^\s*- text: (?:"[\s|·•∙⋅‧/\\,;:()[\]{}.…\-–—]*"|[\s|·•∙⋅‧/\\,;:()[\]{}.…\-–—]*)$/u;

/**
 * The page tree an agent reads: unnamed layout wrappers (table rows and cells, divs) are
 * dropped and their children moved up, separator text goes, and links and buttons lose the
 * cursor hint their role already implies. Landmarks, names, values, states and refs stay, so
 * a page needs about half the bytes and a 16 KB read covers twice as much of it.
 */
export const leanTree = (tree: string) => {
  const lines: string[] = [];
  // Indents of the dropped wrappers above the current line.
  const dropped: number[] = [];
  for (const line of tree.split("\n")) {
    const indent = line.length - line.trimStart().length;
    while (dropped.length && dropped.at(-1)! >= indent) dropped.pop();
    if (SEPARATOR_TEXT.test(line)) continue;
    const shift = " ".repeat(Math.max(0, indent - 2 * dropped.length));
    const node = LEAN_LINE.exec(line);
    if (!node) {
      lines.push(shift + line.trimStart());
      continue;
    }
    const [, , open = "", role = "", name = "", attributes = "", close = "", rest = ""] = node;
    if (
      LAYOUT_ROLES.has(role) &&
      (name === "" || name === ' ""') &&
      (rest === "" || rest === ":") &&
      !/\[(?:active|checked|expanded|pressed|selected|cursor=pointer)/.test(attributes)
    ) {
      if (rest === ":") dropped.push(indent);
      continue;
    }
    const shown = CONTROL_ROLES.has(role)
      ? attributes.replace(" [cursor=pointer]", "")
      : attributes;
    lines.push(`${shift}- ${open}${role}${name}${shown}${close}${rest}`);
  }
  return lines.join("\n");
};

/** Baselines store exactly the bounded, redacted tree the caller received. */
export const observe = async (
  input: SnapshotInput,
  caller: string | undefined,
  baselineId?: string,
  maxBytes = OBSERVATION_BYTES,
  compact = false,
): Promise<PreviewAutomationObservation> => {
  const captured = await snapshot({
    ...input,
    includeImage: false,
    settle: true,
    // Wrappers, boxes and cursor hints are most of a raw tree, so each read starts from
    // several times the page text it can return.
    maxTreeChars: maxBytes * (compact ? 5 : 4),
  });
  const revision = captureRevisions.get(captured)!;
  if (refsFor(input.page).generation !== revision.generation) throw pageChanged();
  const refPrefix = `t3-${revision.generation}-`;
  const full = captured.accessibilityTree
    ? leanTree(
        String(captured.accessibilityTree).replace(
          /\[ref=t3-[a-z0-9-]+-((?:f\d+)?e\d+)\]/g,
          "[ref=$1]",
        ),
      )
    : String(captured.visibleText);
  // Compact reads feed a decider that cannot see the screen: drop elements with no visible area
  // (1×1 live regions, screen-reader-only text), such as Slack's lingering "loading…" alert.
  const normalized = compact
    ? full
        .split("\n")
        .filter((line) => !/ \[box=-?\d+,-?\d+,[01],[01]\]/.test(line))
        .join("\n")
        .replace(/ \[(?:box=[^\]]*|cursor=pointer)\]/g, "")
    : full;
  let tree = "";
  let bytes = 0;
  for (const line of normalized.split("\n")) {
    const size = Buffer.byteLength(line) + (tree ? 1 : 0);
    if (bytes + size > maxBytes) break;
    tree += (tree ? "\n" : "") + line;
    bytes += size;
  }
  const current = {
    revision: revision.generation,
    refPrefix,
    url: withoutDataPayload(captured.url).slice(0, 2048),
    title: captured.title.slice(0, 512),
    loading: captured.loading,
    readiness: revision.readiness,
    truncated: revision.truncated || tree.length < normalized.length,
  };
  let history = observations.get(input.page);
  if (!history) {
    history = new Map();
    observations.set(input.page, history);
  }
  const now = Date.now();
  for (const [key, value] of history) if (now - value.at > 5 * 60_000) history.delete(key);
  const previous = caller === undefined ? undefined : history.get(caller);
  if (caller !== undefined) {
    history.delete(caller);
    const oldest = history.keys().next().value;
    if (history.size >= 8 && oldest !== undefined) history.delete(oldest);
    history.set(caller, { revision: current.revision, epoch: revision.epoch, tree, at: now });
  }
  if (previous && previous.revision === baselineId && previous.epoch === revision.epoch) {
    const before = previous.tree.split("\n");
    const after = tree.split("\n");
    let startLine = 0;
    while (
      startLine < before.length &&
      startLine < after.length &&
      before[startLine] === after[startLine]
    )
      startLine++;
    let suffix = 0;
    while (
      suffix < before.length - startLine &&
      suffix < after.length - startLine &&
      before[before.length - 1 - suffix] === after[after.length - 1 - suffix]
    )
      suffix++;
    const patch = {
      startLine,
      deleteCount: before.length - startLine - suffix,
      lines: after.slice(startLine, after.length - suffix),
    };
    if (Buffer.byteLength(JSON.stringify(patch)) < Buffer.byteLength(JSON.stringify(tree)))
      return { ...current, mode: "delta", baselineId, patch };
  }
  return { ...current, mode: "full", tree };
};

/** Snapshots begun per page; observers' snapshots aren't queued, so two can overlap. */
const snapshotTurns = new WeakMap<Page, number>();

export const snapshot = async (input: SnapshotInput): Promise<PreviewAutomationSnapshot> => {
  const deadline = Date.now() + SNAPSHOT_TIMEOUT_MS;
  const stages: SnapshotStages = { running: new Map(), timedOut: new Set() };
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(snapshotTimedOut(stages)), SNAPSHOT_TIMEOUT_MS);
  });
  const turn = (snapshotTurns.get(input.page) ?? 0) + 1;
  snapshotTurns.set(input.page, turn);
  // Retry only before the deadline and the next snapshot, whose refs a later retry would revoke.
  const captured = capture(input, deadline, stages).catch((cause: unknown) =>
    Date.now() < deadline &&
    snapshotTurns.get(input.page) === turn &&
    !(cause instanceof Error && cause.message === VALUE_TOO_LONG)
      ? capture(input, deadline, stages)
      : Promise.reject(cause),
  );
  try {
    return await Promise.race([captured, expired]);
  } catch (cause) {
    throw isTimeout(cause) ? snapshotTimedOut(stages) : cause;
  } finally {
    clearTimeout(timer);
  }
};

/** Ends the wait when a dialog opens; `work` itself stays blocked until the dialog is answered. */
export const orDialog = async <A, B>(
  page: Page,
  work: Promise<A>,
  onDialog: () => B,
): Promise<A | B> => {
  const { promise: opened, resolve } = Promise.withResolvers<void>();
  const listener = () => resolve();
  page.once("dialog", listener);
  try {
    return await Promise.race([work, opened.then(onDialog)]);
  } finally {
    page.off("dialog", listener);
  }
};

export const click = async (
  page: Page,
  input: PreviewAutomationClickInput,
  pointer: PointerReporter = noPointer,
): Promise<{ readonly x: number; readonly y: number }> =>
  trackPageAction(page, async () => {
    // One deadline across steps keeps the reply inside the broker's grace; Playwright reads 0 as none.
    const deadline = Date.now() + (input.timeoutMs ?? DEFAULT_TIMEOUT_MS);
    const remaining = () => Math.max(1, deadline - Date.now());
    const locator = targetLocator(page, input);
    try {
      return await clickTarget(page, locator, input, remaining, pointer);
    } catch (cause) {
      throw locator === null ? cause : await namedTargetTimeout("click", locator, cause);
    }
  });

// A count after the timeout cannot establish dispatch. A click can time out waiting for navigation.
const namedTargetTimeout = async (action: "click" | "hover", locator: Locator, cause: unknown) => {
  if (!(cause instanceof Error && cause.name === "TimeoutError")) return cause;
  // The host's reply must still beat the broker's short grace after the operation timeout.
  let timer: ReturnType<typeof setTimeout> | undefined;
  const matches = await Promise.race([
    locator.count().catch(() => undefined),
    new Promise<undefined>((resolve) => {
      timer = setTimeout(() => resolve(undefined), TARGET_COUNT_MS);
    }),
  ]).finally(() => clearTimeout(timer));
  const warning =
    action === "click" ? "Click dispatch is unknown. Check the page before retrying. " : "";
  const reason =
    matches === undefined
      ? "The number of matches after the timeout is unknown."
      : matches === 0
        ? "No elements matched after the timeout. Take a fresh snapshot and use its locator."
        : `After the timeout, ${matches} element${matches === 1 ? "" : "s"} matched.`;
  const message = withActionabilityReason(warning + reason, cause);
  return new ServerBrowserOperationError({
    tag: "PreviewAutomationTimeoutError",
    message,
    detail: { reason: message },
    cause,
  });
};

const clickTarget = async (
  page: Page,
  locator: Locator | null,
  input: PreviewAutomationClickInput,
  timeout: () => number,
  pointer: PointerReporter,
) => {
  const point = await targetPoint(page, locator, input, timeout);
  await pointer(point, "click");
  const options = { button: input.button ?? "left", clickCount: input.clickCount ?? 1 } as const;
  // Not Playwright's trial click: page listeners added before its interceptor still see that click.
  const clicked = input.humanLike
    ? HumanInput.click(page, point, options)
    : locator === null
      ? page.mouse.click(point.x, point.y, options)
      : locator.click({ ...options, timeout: timeout() });
  await orDialog(page, clicked, Function.constVoid);
  return point;
};

type FocusCandidate = EventTarget & {
  readonly tagName: string;
  readonly type?: string;
  readonly disabled?: boolean;
  readonly readOnly?: boolean;
  readonly isContentEditable?: boolean;
  readonly parentElement?: FocusCandidate | null;
  readonly shadowRoot?: { readonly activeElement: FocusCandidate | null } | null;
  readonly focus?: () => void;
  readonly ownerDocument?: {
    readonly defaultView?: {
      getSelection?: () => {
        readonly rangeCount: number;
        readonly anchorNode: unknown;
        removeAllRanges: () => void;
        addRange: (range: unknown) => void;
      } | null;
    } | null;
    createRange?: () => {
      selectNodeContents: (node: unknown) => void;
      collapse: (toStart: boolean) => void;
    };
  } | null;
  closest(selector: string): { readonly control?: FocusCandidate | null } | null;
  getRootNode(): { readonly activeElement?: FocusCandidate | null };
  contains(other: FocusCandidate): boolean;
};

// Serialized into the page's main world, so it must not reference module scope.
const textTarget = (target: FocusCandidate | null, fill = false) => {
  const editingHost = (node: FocusCandidate): FocusCandidate => {
    let host = node;
    while (host.parentElement?.isContentEditable) host = host.parentElement;
    return host;
  };
  // Resolve labels before fill, whose input event can move focus to another field.
  let control = target;
  if (target && fill) {
    const field =
      target.tagName === "INPUT" || target.tagName === "TEXTAREA" || target.isContentEditable
        ? target
        : (target.closest("label")?.control ?? target);
    // These take a value the caller sets without fill, so they need the focus check below.
    const valueTypes = ["date", "datetime-local", "month", "time", "week"];
    if (field.tagName !== "INPUT" || !valueTypes.includes(field.type ?? "")) return field;
    control = field;
  }
  let element =
    control ??
    (globalThis as unknown as { document: { activeElement: FocusCandidate | null } }).document
      .activeElement;
  if (target === null) {
    while (element?.shadowRoot?.activeElement) element = element.shadowRoot.activeElement;
    // focusedTextTarget looks inside frames; an editable frame would pass as contentEditable here.
    if (element && ["IFRAME", "FRAME", "FENCEDFRAME", "OBJECT", "EMBED"].includes(element.tagName))
      return null;
  }
  if (element == null) return null;
  // Require an enabled, focused text target to avoid losing input or sending it to the previous field.
  const nonText = [
    "button",
    "checkbox",
    "color",
    "file",
    "hidden",
    "image",
    "radio",
    "range",
    "reset",
    "submit",
  ];
  const textControl =
    element.tagName === "TEXTAREA" ||
    (element.tagName === "INPUT" && !nonText.includes(element.type ?? "text"));
  if (!(textControl || element.isContentEditable)) return null;
  const host = textControl ? element : editingHost(element);
  if (host.disabled || host.readOnly) return null;
  host.focus?.();
  const active = host.getRootNode().activeElement;
  if (active == null || !(active === host || host.contains(active))) return null;
  if (textControl) return active;
  const caretScope = target ?? host;
  const doc = host.ownerDocument;
  const selection = doc?.defaultView?.getSelection?.();
  if (
    selection &&
    doc?.createRange &&
    (selection.rangeCount === 0 ||
      !(selection.anchorNode && caretScope.contains(selection.anchorNode as FocusCandidate)))
  ) {
    const range = doc.createRange();
    range.selectNodeContents(caretScope);
    range.collapse(false);
    selection.removeAllRanges();
    selection.addRange(range);
  }
  return active;
};

type FrameFocus = { activeElement: { focus?: () => void } | null };
type FrameSelection = {
  readonly rangeCount: number;
  getRangeAt: (index: number) => { cloneRange: () => unknown };
  removeAllRanges: () => void;
  addRange: (range: unknown) => void;
} | null;

// Focusing an element inside a cross-origin OOPIF in a hidden desktop tab does not always move
// the parent document's activeElement onto the <iframe>; focusing the frame chain top-down keeps
// main-frame focus aligned so CDP key routing reaches the child frame. Focusing an <iframe> resets
// the element focused inside it, so a frame already focused is left alone and the rest restored.
const focusFrameChain = async (page: Page, frame: Frame, remaining: () => number) => {
  const chain: Array<Frame> = [];
  for (let current: Frame | null = frame; current && current !== page.mainFrame();) {
    chain.push(current);
    current = current.parentFrame();
  }
  chain.reverse();
  await using saved = await pageAnswer(
    frame.evaluateHandle(() => {
      const scope = globalThis as unknown as {
        document: FrameFocus;
        getSelection: () => FrameSelection;
      };
      const selection = scope.getSelection();
      return {
        element: scope.document.activeElement,
        range: selection && selection.rangeCount > 0 ? selection.getRangeAt(0).cloneRange() : null,
      };
    }),
    remaining(),
  );
  let moved = false;
  for (const child of chain) {
    await using frameElement = await pageAnswer(child.frameElement(), remaining());
    const focused = await pageAnswer(
      frameElement.evaluate((element) => {
        const target = element as unknown as {
          focus?: () => void;
          ownerDocument: FrameFocus;
        };
        if (target.ownerDocument.activeElement === target) return false;
        target.focus?.();
        return true;
      }),
      remaining(),
    );
    moved ||= focused;
  }
  if (!moved) return;
  await pageAnswer(
    saved.evaluate(({ element, range }) => {
      element?.focus?.();
      const selection = (
        globalThis as unknown as { getSelection: () => FrameSelection }
      ).getSelection();
      if (range === null || selection === null) return;
      selection.removeAllRanges();
      selection.addRange(range);
    }),
    remaining(),
  );
};

// A frame still loading has no context to answer from, and one that does not answer at once is
// not where the agent is typing; it must not hold the key back for the whole deadline.
const FRAME_FOCUS_PROBE_MS = 500;

const activeTagName = (frame: Frame, remaining: () => number) =>
  pageAnswer(
    frame.evaluate(
      () =>
        (
          globalThis as unknown as {
            document: { activeElement: { readonly tagName: string } | null };
          }
        ).document.activeElement?.tagName ?? null,
    ),
    Math.min(remaining(), FRAME_FOCUS_PROBE_MS),
  ).catch(() => null);

const holdsFocus = (tagName: string | null) =>
  tagName !== null && tagName !== "BODY" && tagName !== "HTML";

// In a hidden desktop tab, a routed click into a cross-origin OOPIF can focus its editor without
// moving the parent's activeElement onto the <iframe>, so ask the frames. Chromium resets a frame's
// activeElement to <body> when the frame loses focus.
const focusedChildFrame = async (page: Page, remaining: () => number) => {
  const children = page
    .frames()
    .filter((frame) => frame !== page.mainFrame() && !frame.isDetached());
  const tags = await Promise.all(children.map((frame) => activeTagName(frame, remaining)));
  const focused = children.filter((_, index) => holdsFocus(tags[index] ?? null));
  // The focused frame's ancestors report its <iframe> as their activeElement.
  return focused.find((frame) => !focused.some((other) => other.parentFrame() === frame)) ?? null;
};

const focusedTextTarget = async (page: Page, remaining: () => number) => {
  const main = await pageAnswer(page.evaluateHandle(textTarget, null), remaining());
  if (main.asElement() || page.frames().length === 1) return main;
  await main.dispose().catch(Function.constVoid);
  const frame = await focusedChildFrame(page, remaining);
  if (frame === null) return null;
  await focusFrameChain(page, frame, remaining);
  return await pageAnswer(frame.evaluateHandle(textTarget, null), remaining());
};

// Serialized into the page's main world, so it must not reference module scope.
const inputType = (element: FocusCandidate | null) =>
  element?.tagName === "INPUT" ? (element.type ?? "") : "";
const isValueFieldType = (type: unknown): type is ValueFieldType =>
  typeof type === "string" && Object.hasOwn(VALUE_FORMATS, type);

// Playwright's own timeout covers finding the element, not a page that stops answering the evaluation.
const pageAnswer = async <A>(answer: Promise<A>, timeout: number) => {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () =>
        reject(
          new ServerBrowserOperationError({
            tag: "PreviewAutomationTimeoutError",
            message: `The page did not answer within ${timeout}ms. Check the field before retrying.`,
            detail: { timeoutMs: timeout },
          }),
        ),
      timeout,
    );
  });
  return await Promise.race([answer, expired]).finally(() => clearTimeout(timer));
};

// Serialized into the page's main world, so it must not reference module scope.
const assignFieldValue = (target: FocusCandidate | null, value: string) => {
  const field = target as (FocusCandidate & { value: string }) | null;
  if (field === null) return "";
  // The prototype's setter, so frameworks that track the instance value see the change.
  Object.getOwnPropertyDescriptor(Object.getPrototypeOf(field), "value")?.set?.call(field, value);
  field.dispatchEvent(new Event("input", { bubbles: true }));
  field.dispatchEvent(new Event("change", { bubbles: true }));
  return field.value;
};

const setFieldValue = async (
  field: JSHandle<FocusCandidate | null>,
  type: ValueFieldType,
  text: string,
  timeout: number,
) => {
  const value = fieldValue(type, text);
  if (value === undefined) {
    throw new ServerBrowserOperationError({
      tag: "PreviewAutomationTargetNotEditableError",
      message: `This ${type} field takes a value like ${VALUE_FORMATS[type]}, and "${text}" could not be read as one, so nothing was typed.`,
    });
  }
  const set = await pageAnswer(field.evaluate(assignFieldValue, value), timeout);
  if (set !== value) {
    throw new ServerBrowserOperationError({
      tag: "PreviewAutomationTargetNotEditableError",
      message: `The ${type} field did not accept ${value}; it holds "${set}".`,
    });
  }
};

// Chromium can redirect a key between keydown and beforeinput. On blur, block
// that edit in the page and notify the sender without polling across processes.
const guardTyping = (target: FocusCandidate | null, timeout: number) => {
  // fill selects the requested subtree, but the editing host receives focus.
  let field = target;
  if (field?.isContentEditable && field.tagName !== "INPUT" && field.tagName !== "TEXTAREA") {
    while (field.parentElement?.isContentEditable) field = field.parentElement;
  }
  const events = new AbortController();
  const signal = AbortSignal.any([events.signal, AbortSignal.timeout(timeout)]);
  const lost = Promise.withResolvers<void>();
  const view = globalThis as unknown as EventTarget;
  let blocked = false;
  let blurred = false;
  const editable = () => !blurred && field != null && !field.disabled && !field.readOnly;
  const preventRedirect = (event: Event) => {
    if (!event.isTrusted || editable()) return;
    blocked = true;
    event.preventDefault();
    event.stopImmediatePropagation();
    lost.resolve();
  };
  const options = { capture: true, signal };
  // Only watch for edits once fill has focused the target. Other inputs may
  // still be in use while Playwright waits for the field to become actionable.
  const arm = () => {
    view.addEventListener("keydown", preventRedirect, options);
    // A keydown that removes the field drops its character without a beforeinput.
    view.addEventListener("keypress", preventRedirect, options);
    view.addEventListener("beforeinput", preventRedirect, options);
    field?.addEventListener(
      "blur",
      () => {
        blurred = true;
        lost.resolve();
      },
      { ...options, once: true },
    );
  };
  const focused = () => field != null && field.getRootNode().activeElement === field;
  if (focused()) arm();
  else field?.addEventListener("focus", arm, { ...options, once: true });
  signal.addEventListener("abort", () => lost.resolve(), { once: true });
  return {
    lost: lost.promise,
    ready: () => !blocked && !signal.aborted && editable() && focused(),
    stop: () => {
      events.abort();
      return blocked;
    },
  };
};

export const type = async (page: Page, input: PreviewAutomationTypeInput) =>
  trackPageAction(page, async () => {
    // One deadline across steps keeps the reply inside the broker's grace; Playwright reads 0 as none.
    const timeoutMs = input.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    const deadline = Date.now() + timeoutMs;
    const remaining = () => Math.max(1, deadline - Date.now());
    const locator = targetLocator(page, input);
    // Human-like typing presses every key, so it also clears with keys instead of filling.
    const fill = input.clear === true && !input.humanLike;
    const timeout = remaining();
    await using field =
      locator === null
        ? // A `*:focus` locator needs Playwright's utility world, which some desktop tabs never get.
          await focusedTextTarget(page, remaining)
        : await pageAnswer(locator.evaluateHandle(textTarget, fill, { timeout }), timeout);
    const element = field?.asElement() ?? null;
    if (!field || !element) {
      throw new ServerBrowserOperationError({
        tag: "PreviewAutomationTargetNotEditableError",
        message: "The target is not an enabled text field, so no text was typed.",
      });
    }
    if (locator !== null) {
      const ownerFrame = await pageAnswer(element.ownerFrame(), remaining());
      if (ownerFrame && ownerFrame !== page.mainFrame()) {
        await focusFrameChain(page, ownerFrame, remaining);
        if (!fill) {
          await pageAnswer(element.focus(), remaining());
        }
      }
    }

    // Pickers and sliders ignore typed keys, and some reject an empty value.
    const fieldType = await pageAnswer(field.evaluate(inputType), remaining());
    if (isValueFieldType(fieldType)) {
      await setFieldValue(field, fieldType, input.text, remaining());
      return;
    }
    if (fill && locator !== null && (fieldType === "color" || fieldType === "range")) {
      await element.fill(input.text, { timeout: remaining() });
      return;
    }

    const guardTimeout = remaining();
    await using guard = await pageAnswer(
      field.evaluateHandle(guardTyping, guardTimeout),
      guardTimeout,
    );
    let interrupted = false;
    const interrupt = () => {
      interrupted = true;
    };
    void guard.evaluate((g) => g.lost).then(interrupt, interrupt);
    let sent = 0;
    const progress = () =>
      `Sent ${sent} of ${input.text.length} UTF-16 code units. Check the field before retrying.`;
    const lostFocus = () =>
      new ServerBrowserOperationError({
        tag: "PreviewAutomationExecutionError",
        message: `The target lost focus. ${progress()}`,
      });
    const checkDeadline = () => {
      if (Date.now() >= deadline) {
        throw new ServerBrowserOperationError({
          tag: "PreviewAutomationTimeoutError",
          message: progress(),
          detail: { timeoutMs, reason: progress() },
        });
      }
    };
    const requireFocus = async () => {
      checkDeadline();
      const ready = await pageAnswer(
        guard.evaluate((g) => g.ready()),
        remaining(),
      );
      if (!ready) throw lostFocus();
    };

    const stop = () => guard.evaluate((g) => g.stop());
    const pauseAfterKey = input.humanLike ? HumanInput.keyPauses(input.text) : undefined;
    try {
      if (fill && locator !== null) {
        await element.fill("", { timeout: remaining() });
      } else if (input.clear) {
        await requireFocus();
        await page.keyboard.press("ControlOrMeta+A");
        await requireFocus();
        await page.keyboard.press("Delete");
      }

      // A single keyboard.type call cannot be cancelled when focus leaves the frame.
      for (const [key] of input.text.matchAll(/[\r\n]+|./gsu)) {
        // A document cannot intercept events routed to a different frame.
        if (sent === 0 || page.frames().length > 1) await requireFocus();
        else checkDeadline();
        if (interrupted) throw lostFocus();
        // Typing a line break or, for human-like input, a tab would submit the form or move focus.
        if (key[0] === "\r" || key[0] === "\n" || (input.humanLike && key === "\t"))
          await page.keyboard.insertText(key);
        else await page.keyboard.type(key);
        sent += key.length;
        await pauseAfterKey?.();
      }
    } catch (cause) {
      // Preserve the original error even if the deadline passed or the page navigated.
      await pageAnswer(stop(), 100).catch(() => undefined);
      throw cause;
    }
    if (await pageAnswer(stop(), remaining())) throw lostFocus();
  });

export const hover = async (
  page: Page,
  input: PreviewAutomationHoverInput,
  pointer: PointerReporter = noPointer,
) =>
  trackPageAction(page, async () => {
    const deadline = Date.now() + (input.timeoutMs ?? DEFAULT_TIMEOUT_MS);
    const remaining = () => Math.max(1, deadline - Date.now());
    const locator = targetLocator(page, input);
    try {
      const point = await targetPoint(page, locator, input, remaining);
      await pointer(point, "move");
      if (input.humanLike) {
        await HumanInput.move(page, point);
        return;
      }
      if (locator === null) {
        await page.mouse.move(input.x ?? 0, input.y ?? 0);
        return;
      }
      await locator.hover({ timeout: remaining() });
    } catch (cause) {
      throw locator === null ? cause : await namedTargetTimeout("hover", locator, cause);
    }
  });

export const select = async (
  page: Page,
  input: PreviewAutomationSelectInput,
): Promise<PreviewAutomationSelectResult> =>
  trackPageAction(page, async () => {
    const deadline = Date.now() + (input.timeoutMs ?? DEFAULT_TIMEOUT_MS);
    const remaining = () => Math.max(1, deadline - Date.now());
    const locator = targetLocator(page, input)!;
    const options = await locator.evaluate(
      (element) =>
        element.tagName === "SELECT"
          ? Array.from(
              (element as unknown as { options: ArrayLike<{ value: string; label: string }> })
                .options,
              ({ value, label }) => ({ value, label }),
            )
          : null,
      undefined,
      { timeout: remaining() },
    );
    if (options === null)
      throw new ServerBrowserOperationError({
        tag: "PreviewAutomationTargetNotEditableError",
        message: "This element is not a <select>. Click a custom dropdown, then click its option.",
      });
    // A label match passes value and label: options can share a value, and Playwright matches labels
    // whitespace-normalized, so either alone can pick an earlier option.
    const choices = input.values.map((entry) => {
      if (options.some((option) => option.value === entry)) return { value: entry };
      const option =
        options.find((option) => option.label === entry) ??
        options.find((option) => option.label.trim() === entry.trim());
      return option && { value: option.value, label: option.label };
    });
    const resolved = choices.filter((choice) => choice !== undefined);
    // Playwright takes all strings or all objects, so an option not loaded yet sends resolved ones as values.
    return {
      selected: await locator.selectOption(
        resolved.length === choices.length
          ? resolved
          : choices.map((choice, index) => choice?.value ?? input.values[index]!),
        { timeout: remaining() },
      ),
    };
  });

export const drag = async (
  page: Page,
  input: PreviewAutomationDragInput,
  pointer: PointerReporter = noPointer,
) =>
  trackPageAction(page, async () => {
    const deadline = Date.now() + (input.timeoutMs ?? DEFAULT_TIMEOUT_MS);
    const remaining = () => Math.max(1, deadline - Date.now());
    const source = targetLocator(page, { locator: input.source })!;
    const target = targetLocator(page, { locator: input.target })!;
    await pointer(await targetPoint(page, source, {}, remaining), "move");
    // Observe drag rejection immediately; an unhandled rejection during cursor movement exits the server.
    // Chromium delivers a single move before dragstart; steps give the page mousemoves during the drag.
    const dragFailure = source.dragTo(target, { timeout: remaining(), steps: 5 }).then(
      () => null,
      (error: unknown) => ({ error }),
    );
    const end = await target.boundingBox({ timeout: remaining() }).catch(() => null);
    if (end) await pointer({ x: end.x + end.width / 2, y: end.y + end.height / 2 }, "move");
    const failure = await dragFailure;
    if (failure) throw failure.error;
  });

export const setInputFiles = async (page: Page, input: PreviewAutomationUploadInput) =>
  trackPageAction(page, async () => {
    const locator = targetLocator(page, input);
    if (locator === null) return false;
    await locator.setInputFiles([...input.paths], {
      timeout: input.timeoutMs ?? DEFAULT_TIMEOUT_MS,
    });
    return true;
  });

export const press = async (
  page: Page,
  input: PreviewAutomationPressInput,
  timeoutMs = DEFAULT_TIMEOUT_MS,
) =>
  trackPageAction(page, async () => {
    const deadline = Date.now() + timeoutMs;
    const remaining = () => Math.max(1, deadline - Date.now());
    if (page.frames().length > 1 && !holdsFocus(await activeTagName(page.mainFrame(), remaining))) {
      const frame = await focusedChildFrame(page, remaining);
      if (frame !== null) await focusFrameChain(page, frame, remaining);
    }
    if (Date.now() >= deadline) {
      const reason = "The page did not say in time where the focus is, so the key was not pressed.";
      throw new ServerBrowserOperationError({
        tag: "PreviewAutomationTimeoutError",
        message: reason,
        detail: { reason },
      });
    }
    await page.keyboard.press([...(input.modifiers ?? []), input.key].join("+"));
  });

export const scroll = async (page: Page, input: PreviewAutomationScrollInput, timeout: number) =>
  trackPageAction(page, async () => {
    const delta = [input.deltaX ?? 0, input.deltaY ?? 0] as const;
    const locator = targetLocator(page, input);
    if (locator === null) {
      // Page-side code is passed as source: the server compiles without DOM types.
      await page.evaluate(`scrollBy(${delta[0]}, ${delta[1]})`);
      return;
    }
    await locator.evaluate((element, [x, y]) => element.scrollBy(x, y), delta, { timeout });
  });

const UNRESPONSIVE_SCRIPT_PROBE_MS = 1_000;

/**
 * A same-site navigation reuses the renderer, so it never commits while a page script holds it.
 * Call before starting the navigation: Chrome does not deliver a terminate once one is pending.
 */
export const stopUnresponsiveScript = async (cdp: CDPSession, budgetMs = Infinity) => {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const answered = cdp.send("Runtime.evaluate", { expression: "0" }).then(
    () => true,
    () => true,
  );
  const expired = new Promise<boolean>((resolve) => {
    timer = setTimeout(() => resolve(false), Math.min(budgetMs, UNRESPONSIVE_SCRIPT_PROBE_MS));
  });
  const responsive = await Promise.race([answered, expired]).finally(() => clearTimeout(timer));
  // Not awaited: a renderer blocked on something other than script may never acknowledge it.
  if (!responsive) void cdp.send("Runtime.terminateExecution").catch(Function.constVoid);
};

/** Terminate expired page scripts so a hung expression cannot block the tab's control queue. */
export const evaluate = async (
  page: Page,
  cdp: CDPSession,
  input: PreviewAutomationEvaluateInput,
  timeoutMs: number,
) =>
  trackPageAction(page, async () => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    let abandoned = false;
    const expired = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        abandoned = true;
        // Stops a busy script; an awaited promise is abandoned and settles unread.
        void cdp.send("Runtime.terminateExecution").catch(Function.constVoid);
        reject(
          new ServerBrowserOperationError({
            tag: "PreviewAutomationTimeoutError",
            message: `Evaluation did not finish within ${timeoutMs}ms and was stopped.`,
          }),
        );
      }, timeoutMs);
    });
    const params = {
      expression: input.expression,
      awaitPromise: input.awaitPromise ?? true,
      returnByValue: true,
    };
    const runEvaluation = async (options: typeof params & { replMode?: true }) => {
      const response = await cdp.send("Runtime.evaluate", options);
      // Chromium can return handles for thrown objects even with returnByValue.
      // Release them on arrival, including replies that arrive after the deadline.
      const handles = new Set([
        response.result.objectId,
        response.exceptionDetails?.exception?.objectId,
      ]);
      for (const objectId of handles) {
        if (objectId !== undefined)
          void cdp.send("Runtime.releaseObject", { objectId }).catch(Function.constVoid);
      }
      return response;
    };
    // The devtools console's replMode allows top-level await but returns a trailing promise unawaited,
    // so it only retries what the page's parser rejected. A parse error has a scriptId but no stack and
    // ran nothing; a browser-internal rejection has neither.
    const evaluation = runEvaluation(params).then((classic) => {
      const failure = classic.exceptionDetails;
      const unparsed =
        failure?.exception?.className === "SyntaxError" &&
        failure.scriptId !== undefined &&
        failure.stackTrace === undefined;
      return unparsed && !abandoned && input.expression.includes("await")
        ? runEvaluation({ ...params, replMode: true })
        : classic;
    });
    void evaluation.catch(Function.constVoid);
    // A dialog also ends the deadline: stopping the script would discard what it does with the answer.
    const result = await orDialog(page, Promise.race([evaluation, expired]), () => {
      abandoned = true;
      throw new BrowserControlInterrupted({
        message: "A browser dialog is pending. Read preview_status and use preview_dialog first.",
        reason: "dialogPending",
      });
    }).finally(() => clearTimeout(timer));
    if (result.exceptionDetails) {
      const { exception, text } = result.exceptionDetails;
      // A thrown string, boolean or null has a value but no description.
      const thrown = exception && "value" in exception ? `${text} ${exception.value}` : text;
      throw new ServerBrowserOperationError({
        tag: "PreviewAutomationExecutionError",
        message: exception?.description ?? thrown,
      });
    }
    const value =
      "value" in result.result ? result.result.value : (result.result.description ?? null);
    const actualBytes = Buffer.byteLength(JSON.stringify(value ?? null), "utf8");
    if (actualBytes > MAX_EVALUATION_BYTES) {
      throw new ServerBrowserOperationError({
        tag: "PreviewAutomationResultTooLargeError",
        message: `Evaluation result is ${actualBytes} bytes; the limit is ${MAX_EVALUATION_BYTES}.`,
        detail: { maximumBytes: MAX_EVALUATION_BYTES },
      });
    }
    return value;
  });

const frameHasText = (frame: Frame, text: string) =>
  frame
    .evaluate(`(document.body?.innerText ?? "").includes(${JSON.stringify(text)})`)
    .then((found) => found === true);

// A document can't tell that the <iframe> around it is hidden, and innerText then still returns its text.
const isFrameVisible = async (page: Page, frame: Frame) => {
  for (let current: Frame | null = frame; current && current !== page.mainFrame();) {
    await using element = await current.frameElement();
    if (!(await element.isVisible())) return false;
    current = current.parentFrame();
  }
  return true;
};

// A navigation can destroy a context mid-check; that counts as not yet.
const showsText = async (page: Page, text: string) => {
  if (await frameHasText(page.mainFrame(), text).catch(() => false)) return true;
  const found = await Promise.all(
    page
      .frames()
      .filter((frame) => frame !== page.mainFrame())
      .map((frame) =>
        // A frame that never answers must not keep the other conditions from being checked again.
        answered(
          frameHasText(frame, text).then((has) => has && isFrameVisible(page, frame)),
          FRAME_TEXT_PROBE_MS,
        ),
      ),
  );
  return found.includes(true);
};

export const waitFor = async (page: Page, input: PreviewAutomationWaitForInput) => {
  const timeoutMs = input.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const locator = targetLocator(page, input);
  const { text, urlIncludes } = input;
  const checks: Array<() => Promise<boolean>> = [];
  if (locator !== null) checks.push(async () => (await locator.count()) > 0);
  if (text !== undefined) {
    checks.push(() => showsText(page, text));
  }
  if (urlIncludes !== undefined) checks.push(async () => page.url().includes(urlIncludes));
  // `count()` and `evaluate()` take no timeout; a stalled check would hold the tab's control queue.
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () =>
        reject(
          new ServerBrowserOperationError({
            tag: "PreviewAutomationTimeoutError",
            message: `Waited ${timeoutMs}ms without every condition holding.`,
          }),
        ),
      timeoutMs,
    );
  });
  try {
    for (;;) {
      const results = await Promise.race([Promise.all(checks.map((check) => check())), expired]);
      if (results.every(Boolean)) return;
      await Promise.race([new Promise((resolve) => setTimeout(resolve, WAIT_POLL_MS)), expired]);
    }
  } finally {
    clearTimeout(timer);
  }
};

const NET_ERROR_CODES: Readonly<Record<string, number>> = {
  ERR_FAILED: -2,
  ERR_TIMED_OUT: -7,
  ERR_CONNECTION_CLOSED: -100,
  ERR_CONNECTION_RESET: -101,
  ERR_CONNECTION_REFUSED: -102,
  ERR_NAME_NOT_RESOLVED: -105,
  ERR_INTERNET_DISCONNECTED: -106,
  ERR_ADDRESS_UNREACHABLE: -109,
  ERR_CERT_AUTHORITY_INVALID: -202,
  ERR_EMPTY_RESPONSE: -324,
};

export const parseNetError = (errorText: string) => {
  // Names can hold digits, as in ERR_HTTP2_PROTOCOL_ERROR.
  const description = /ERR_[A-Z\d_]+/.exec(errorText)?.[0] ?? errorText;
  return { description, code: NET_ERROR_CODES[description] ?? -2 };
};

/** How long a recorded agent cursor eases toward its target; actions wait for it before dispatching. */
export const RECORDING_CURSOR_GLIDE_MS = 300;

const recordingTemplate = rawAsset("preview/recordingEncoder.raw.js");

export const recordingEncoderScript = (frameRate: BrowserRecordingFrameRate) =>
  recordingTemplate.replace("__options__", () =>
    JSON.stringify({
      frameRate,
      glideMs: RECORDING_CURSOR_GLIDE_MS,
      maxBytes: PROVIDER_SEND_TURN_MAX_FILE_BYTES,
    }),
  );

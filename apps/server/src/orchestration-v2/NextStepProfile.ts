// oxlint-disable effecttsgo/node-builtin-import -- the profile lives at a fixed path in the user's home.
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as HostProcess from "@t3tools/shared/HostProcess";
import { defaultNextStepPillsModelSelection } from "@t3tools/shared/serverSettings";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Schedule from "effect/Schedule";

import * as NextStepOffers from "../persistence/NextStepOffers.ts";
import { forkParked } from "../serverActivation.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as TextGeneration from "../textGeneration/TextGeneration.ts";

const PROFILE_ZONE = "America/New_York";
/** The job runs on the first hourly check at or after this hour, in the zone above. */
const RUN_HOUR = 3;
const EXAMPLES = 200;
const NOTES_HEADING = "## My notes";
const LEARNED_HEADING = "## Learned";
const UPDATED_MARKER = /<!-- learned (\d{4}-\d{2}-\d{2})/;

/** Written by hand ("My notes") and by the nightly job ("Learned"); read on every machine that has it. */
export const nextStepProfilePath = () =>
  NodePath.join(NodeOS.homedir(), ".agents", "state", "t3-next-steps", "profile.md");

const TEMPLATE = [
  "# Next-step pills",
  "",
  "T3 reads this whole file before it offers next-step pills. Write how you like to answer under",
  '"My notes". A nightly job on the Mac rewrites only "Learned", from what you did with earlier pills.',
  "",
  NOTES_HEADING,
  "",
  "",
  LEARNED_HEADING,
  "",
].join("\n");

/** The file up to the "Learned" heading, kept verbatim, and what is under it. */
export function splitNextStepProfile(text: string): {
  readonly kept: string;
  readonly learned: string;
} {
  const source = text.trim() === "" ? TEMPLATE : text;
  const lines = source.split("\n");
  const heading = lines.findIndex((line) => line.trim() === LEARNED_HEADING);
  if (heading < 0) return { kept: `${source.trimEnd()}\n\n${LEARNED_HEADING}\n`, learned: "" };
  return {
    kept: `${lines.slice(0, heading + 1).join("\n")}\n`,
    learned: lines
      .slice(heading + 1)
      .filter((line) => !UPDATED_MARKER.test(line))
      .join("\n")
      .trim(),
  };
}

export function nextStepProfileNotes(text: string): string {
  // `kept` always ends with the Learned heading line.
  const kept = splitNextStepProfile(text).kept.trimEnd().slice(0, -LEARNED_HEADING.length);
  const start = kept.indexOf(NOTES_HEADING);
  return start < 0 ? "" : kept.slice(start + NOTES_HEADING.length).trim();
}

/** The profile with only the "Learned" section replaced. */
export function withLearnedSection(
  text: string,
  learned: string,
  update: { readonly date: string; readonly examples: number },
): string {
  const { kept } = splitNextStepProfile(text);
  return `${kept}\n<!-- learned ${update.date} from ${update.examples} recent answers -->\n${learned.trim()}\n`;
}

/** The day the "Learned" section was last rewritten, or null when it never was. */
export function nextStepProfileUpdatedOn(text: string): string | null {
  return UPDATED_MARKER.exec(text)?.[1] ?? null;
}

/** Whether the nightly rewrite is due: past the run hour, and not yet done that day. */
export function nextStepProfileDue(
  local: { readonly date: string; readonly hour: number },
  updatedOn: string | null,
): boolean {
  return local.hour >= RUN_HOUR && (updatedOn === null || updatedOn < local.date);
}

/**
 * Nightly on a Mac with pills on: rewrites the profile's "Learned" section from what the user did
 * with recent pills, using the pill model. Other machines only read the file.
 */
export const make = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const serverSettings = yield* ServerSettings.ServerSettingsService;
  const textGeneration = yield* TextGeneration.TextGeneration;
  const offerLog = yield* NextStepOffers.NextStepOfferLog;

  const path = nextStepProfilePath();

  const rewrite = Effect.fn("NextStepProfile.rewrite")(
    function* () {
      const settings = yield* serverSettings.getSettings;
      if (!settings.promptSuggestionsEnabled) return;
      const now = yield* DateTime.now;
      const local = DateTime.setZoneNamedUnsafe(now, PROFILE_ZONE);
      const current = yield* fileSystem.readFileString(path).pipe(Effect.orElseSucceed(() => ""));
      const date = DateTime.formatIsoDate(local);
      if (
        !nextStepProfileDue(
          { date, hour: DateTime.toParts(local).hour },
          nextStepProfileUpdatedOn(current),
        )
      ) {
        return;
      }
      const examples = yield* offerLog.examples({ projectId: null, before: now, limit: EXAMPLES });
      if (examples.length === 0) return;
      const { learned } = yield* textGeneration
        .summarizeNextStepProfile({
          cwd: NodeOS.homedir(),
          previous: splitNextStepProfile(current).learned,
          notes: nextStepProfileNotes(current),
          examples,
          modelSelection:
            settings.nextStepPillsModelSelection ?? defaultNextStepPillsModelSelection(settings),
        })
        .pipe(Effect.timeout("3 minutes"));
      if (learned.trim() === "") return;
      yield* fileSystem.makeDirectory(NodePath.dirname(path), { recursive: true });
      const staged = `${path}.tmp`;
      yield* fileSystem.writeFileString(
        staged,
        withLearnedSection(current, learned, { date, examples: examples.length }),
      );
      yield* fileSystem.rename(staged, path);
      yield* Effect.logInfo("next-step profile rewritten", { examples: examples.length });
    },
    Effect.catchCause((cause) =>
      Cause.hasInterruptsOnly(cause)
        ? Effect.interrupt
        : Effect.logWarning("next-step profile not rewritten", { cause }),
    ),
  );

  const start = Effect.fn("NextStepProfile.start")(function* () {
    // Only the Mac writes the profile, so two machines never race on a synced file.
    if ((yield* HostProcess.Platform) !== "darwin") return;
    // Hourly, so a Mac asleep at 3 AM catches up when it wakes.
    yield* forkParked(rewrite().pipe(Effect.repeat(Schedule.spaced("1 hour"))));
  });

  return { start };
});

import type {
  FactoryMergeMode,
  FactoryProjectState,
  FactoryTaskKind,
  FactoryTaskState,
  FrictionCategory,
} from "@t3tools/contracts";
import { msg, type Msg } from "gt-react";

export const FACTORY_TASK_STATE_LABELS: Record<FactoryTaskState, string | Msg> = {
  proposed: msg({ context: "factory task state" })`Proposed`,
  queued: msg({ context: "factory task state" })`Queued`,
  working: msg({ context: "factory task state" })`Working`,
  awaiting_checks: msg`Waiting for checks`,
  in_review: msg({ context: "factory task state" })`In review`,
  review_inconclusive: msg`Review inconclusive`,
  changes_requested: msg({ context: "factory task state" })`Changes requested`,
  approved: msg({ context: "factory task state" })`Approved`,
  awaiting_merge: msg`Waiting for your merge`,
  merging: msg({ context: "factory task state" })`Merging`,
  proving: msg`Proving after merge`,
  done: msg({ context: "factory task state" })`Done`,
  needs_you: msg`Needs you`,
  failed: msg({ context: "factory task state" })`Failed`,
  cancelled: msg({ context: "factory task state" })`Cancelled`,
};

export const FACTORY_PROJECT_STATE_LABELS: Record<FactoryProjectState, string | Msg> = {
  splitting: msg`Splitting the document`,
  awaiting_split_approval: msg`Waiting for your split approval`,
  running: msg({ context: "factory project state" })`Running`,
  paused: msg({ context: "factory project state" })`Paused`,
  done: msg({ context: "factory project state" })`Done`,
  cancelled: msg({ context: "factory project state" })`Cancelled`,
};

export const FACTORY_TASK_KIND_LABELS: Record<FactoryTaskKind, string | Msg> = {
  bug_fix: msg`Bug fix`,
  feature: msg({ context: "factory task kind" })`Feature`,
  perf: msg({ context: "factory task kind" })`Performance`,
  refactor: msg({ context: "factory task kind" })`Refactor`,
  other: msg({ context: "factory task kind" })`Other`,
};

export const FACTORY_MERGE_MODE_LABELS: Record<FactoryMergeMode, string | Msg> = {
  full_send: msg`Merges when approved`,
  full_stop: msg`You merge each one`,
};

export const FRICTION_CATEGORY_LABELS: Record<FrictionCategory, string | Msg> = {
  tool: msg({ context: "friction report category" })`Tool`,
  instructions: msg({ context: "friction report category" })`Instructions`,
  environment: msg({ context: "friction report category" })`Environment`,
  access: msg({ context: "friction report category" })`Access`,
  waiting: msg({ context: "friction report category" })`Waiting`,
  other: msg({ context: "friction report category" })`Other`,
};

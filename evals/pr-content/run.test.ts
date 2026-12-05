import { expect, it } from "vite-plus/test";
import { gradePrContent, hasConventionalCommitPrefix } from "./grade.ts";

it.each([
  {
    title: "Retire legacy model",
    body: "## Summary\n- Add retirement metadata.\n## Testing\n- Not run",
    passed: true,
  },
  {
    title: "Retire legacy model",
    body: "Please provide the PR number so I can start babysitting.",
    passed: false,
  },
])("grades $title", ({ title, body, passed }) => {
  expect(gradePrContent({ title, body })).toBe(passed);
});

it.each([
  { title: "feat(models): add retirement metadata", conventional: true },
  { title: "Add retirement metadata", conventional: false },
])("detects a Conventional Commit prefix in $title", ({ title, conventional }) => {
  expect(hasConventionalCommitPrefix(title)).toBe(conventional);
});

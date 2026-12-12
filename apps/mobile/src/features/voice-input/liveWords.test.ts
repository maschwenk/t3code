import { expect, it } from "vite-plus/test";

import { liveWordsStore } from "./liveWords";

it("keeps the last words visible until insertion and clears them before retry or another recording", () => {
  const words = { settled: "Please", tentative: "try again" };
  for (const end of ["idle", "error", "preparing"] as const) {
    liveWordsStore.set(words);
    liveWordsStore.onPhase("transcribing");
    liveWordsStore.onPhase("post-processing");
    expect(liveWordsStore.getSnapshot()).toEqual(words);
    liveWordsStore.onPhase(end);
    expect(liveWordsStore.getSnapshot()).toBeNull();
  }
});

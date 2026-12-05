import { describe, expect, it } from "vite-plus/test";

import { definition, parsePullRequestUrl } from "./definition.ts";

describe("TanStack Source definition", () => {
  it("reads pull requests and commits only on its own host", () => {
    expect(
      definition.parseCommitUrl?.(
        new URL(
          "https://source.tanstack.com/@TanStack/router/commit/cebaf84a4fe3776f27359ef1d978f0650d6b0e51",
        ),
      ),
    ).toMatchObject({ repository: "tanstack/router" });
    for (const url of [
      "https://github.com/TanStack/router/pull/1",
      "https://source.tanstack.com.evil.test/@TanStack/router/pull/1",
      "https://source.tanstack.com/@TanStack/router/pull/0",
    ])
      expect(parsePullRequestUrl(url), url).toBeNull();
    // Some clients send the owner's `@` percent-encoded.
    expect(
      definition.parseIssueUrl?.(new URL("https://source.tanstack.com/%40TanStack/ai/issues/12")),
    ).toEqual({ host: "source.tanstack.com", scope: "tanstack/ai", key: "12" });
  });

  it.each(["@tanstack/router"])("keys %s as the API's owner/name", (repository) => {
    expect(definition.canonicalRepositoryKey?.(`source.tanstack.com/${repository}`)).toBe(
      "source.tanstack.com/tanstack/router",
    );
    expect(definition.canonicalRepositoryKey?.(`github.com/${repository}`)).toBeNull();
  });

  it("claims repository assets on its own host, so private ones load through the server", () => {
    const media = (url: string) => definition.mediaUrl?.(new URL(url)) ?? null;
    const expected = {
      fetchUrl: "https://source.tanstack.com/acme/app.private/assets/shots/home.png",
      fileName: "home.png",
    };
    expect(media("https://source.tanstack.com/@acme/app.private/assets/shots/home.png")).toEqual(
      expected,
    );
    expect(media("https://SOURCE.tanstack.com/%40acme/app.private/assets/shots/home.png")).toEqual(
      expected,
    );
    expect(media("https://source.tanstack.com/acme/app/assets/hero.png?v=3&x=1")).toEqual({
      fetchUrl: "https://source.tanstack.com/acme/app/assets/hero.png?v=3",
      fileName: "hero.png",
    });
    for (const url of [
      "http://source.tanstack.com/acme/app/assets/hero.png",
      "https://source.tanstack.com:8443/acme/app/assets/hero.png",
      "https://source.tanstack.com.evil.test/acme/app/assets/hero.png",
      "https://github.com/acme/app/assets/hero.png",
      "https://source.tanstack.com/acme/app/blob/main/hero.png",
      "https://source.tanstack.com/acme/app/assets/",
    ])
      expect(media(url), url).toBeNull();
  });
});

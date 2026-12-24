import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { it } from "@effect/vitest";
import * as SecretResolver from "@t3tools/secret-provider-core/server/SecretResolver";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { expect, vi } from "vite-plus/test";

import * as ServerConfig from "../config.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as CloudSpeech from "./CloudSpeech.ts";
import * as SpeechModelStore from "./SpeechModelStore.ts";
import * as SpeechSynthesis from "./SpeechSynthesis.ts";

it.effect("reads aloud with ElevenLabs as 24 kHz WAV without fetching the local voice", () =>
  Effect.gen(function* () {
    const upstream = vi.fn<typeof fetch>(
      async () => new Response(new Uint8Array([1, 0, 255, 127])),
    );
    const synthesis = yield* SpeechSynthesis.SpeechSynthesis;
    const wav = yield* synthesis
      .speak({ text: "Ready for review.", nextText: "Open it?" })
      .pipe(Effect.provideService(FetchHttpClient.Fetch, upstream));
    expect(upstream).toHaveBeenCalledOnce();
    const [url, init] = upstream.mock.calls[0]!;
    expect(String(url)).toContain("https://api.elevenlabs.io/v1/text-to-speech/");
    expect(JSON.parse(yield* Effect.promise(() => new Response(init?.body).text()))).toMatchObject({
      text: "Ready for review.",
      next_text: "Open it?",
    });
    const view = new DataView(wav.buffer, wav.byteOffset, wav.byteLength);
    expect(new TextDecoder().decode(wav.subarray(0, 4))).toBe("RIFF");
    expect(view.getUint32(24, true)).toBe(24_000);
    expect(view.getUint32(40, true)).toBe(4);
    expect([...wav.subarray(44)]).toEqual([1, 0, 255, 127]);
  }).pipe(
    Effect.provide(
      SpeechSynthesis.layer.pipe(
        Layer.provide(CloudSpeech.layer),
        Layer.provide(SpeechModelStore.layer),
        Layer.provide(
          ServerSettings.layerTest({ cloudSpeechCredentials: { elevenlabs: "voice-key" } }),
        ),
        Layer.provide(SecretResolver.layer({ drivers: [], secretProviders: Effect.succeed({}) })),
        Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "t3-speech-synthesis-" })),
        Layer.provide(FetchHttpClient.layer),
        Layer.provide(NodeCrypto.layerSecureRandom),
        Layer.provide(NodeServices.layer),
      ),
    ),
  ),
);

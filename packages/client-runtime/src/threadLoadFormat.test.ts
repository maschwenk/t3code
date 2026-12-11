import { describe, expect, it } from "vite-plus/test";

import {
  formatThreadLoadCores,
  formatThreadLoadMemory,
  formatThreadLoadUsd,
} from "./threadLoadFormat.ts";

const MB = 1024 ** 2;
const GB = 1024 ** 3;

describe("thread load numbers", () => {
  it.each([
    [formatThreadLoadCores, 0.8, "0.8"],
    [formatThreadLoadCores, 2, "2.0"],
    [formatThreadLoadMemory, 800 * MB, "800 MB"],
    // Rounds into the next unit rather than reading 1024 MB or 10.0 GB.
    [formatThreadLoadMemory, 1023.6 * MB, "1.0 GB"],
    [formatThreadLoadMemory, 9.2 * GB, "9.2 GB"],
    [formatThreadLoadMemory, 9.96 * GB, "10 GB"],
    [formatThreadLoadMemory, 22.4 * GB, "22 GB"],
    [formatThreadLoadUsd, 4.24, "$4.2"],
    [formatThreadLoadUsd, 9.96, "$10"],
    [formatThreadLoadUsd, 31.4, "$31"],
  ] as const)("%o(%d) reads %s", (format, value, text) => {
    expect(format(value)).toBe(text);
  });
});

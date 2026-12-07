import { describe, expect, it } from "vite-plus/test";

import { parseUsagePriceForm, usagePriceForm } from "./usagePriceForm.ts";

describe("model price entry", () => {
  it("keeps free cache tokens distinct from blank cache prices", () => {
    const parsed = parseUsagePriceForm({
      ...usagePriceForm(),
      model: "example-model",
      inputCostPerMillionTokens: "2",
      outputCostPerMillionTokens: "8",
      cacheReadCostPerMillionTokens: "0",
      cacheWriteCostPerMillionTokens: " ",
    });
    expect(parsed?.price).toEqual({
      inputCostPerMillionTokens: 2,
      outputCostPerMillionTokens: 8,
      cacheReadCostPerMillionTokens: 0,
    });
  });

  it.each(["", "$2"])("rejects invalid required prices: %j", (inputCostPerMillionTokens) => {
    expect(
      parseUsagePriceForm({
        ...usagePriceForm("example-model", {
          inputCostPerMillionTokens: 2,
          outputCostPerMillionTokens: 8,
        }),
        inputCostPerMillionTokens,
      }),
    ).toBeNull();
  });
});

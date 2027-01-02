// not Bend: count host set probes during a batch.
import { it, expect, vi } from "vitest";
import { allocateSheetTitles } from "../src/lib/sheet-title.ts";
it("probes once per distinct title and stops on the first free suffix", () => {
  function probes(titles: string[]) {
    const spy = vi.spyOn(Set.prototype, "has");
    try {
      allocateSheetTitles(titles, 1, []);
      return spy.mock.calls.length;
    } finally {
      spy.mockRestore();
    }
  }
  expect(probes(Array.from({ length: 256 }, (_, i) => `Data${i}`))).toBe(256);
  expect(probes(Array<string>(256).fill("Data"))).toBe(511);
});

// not Bend: exercise isolate state, runtime codecs and async scheduling.
import { expect, it, vi } from "vite-plus/test";
import { withImportCapacity } from "../src/lib/import-capacity.ts";
import { pinExportEncoding } from "../src/lib/html-sanitize.ts";
import { cellsJson } from "../src/lib/cells-json.ts";
import { encodeGridJSON } from "../src/lib/export-writer.ts";
import { encodeCSV, encodeSafeCSV } from "../src/lib/csv-encode.ts";
import { renderMarkdownTable } from "../src/lib/md.ts";
import { tsvToSocialCalc } from "../src/lib/csv.ts";
import { InputQueue, MAX_RUNNING_INPUTS } from "../src/lib/input-queue.ts";

it("declines overlap before reading, releases after errors and supports older runtimes", async () => {
  const read = vi.fn(async () => {});
  await expect(
    withImportCapacity(async () => {
      const busy = await withImportCapacity(read);
      expect(busy?.status).toBe(503);
      expect(read).not.toHaveBeenCalled();
      throw new Error("cancelled");
    }),
  ).rejects.toThrow("cancelled");
  vi.stubGlobal("WeakRef", undefined);
  try {
    await withImportCapacity(read);
  } finally {
    vi.unstubAllGlobals();
  }
  expect(read).toHaveBeenCalledTimes(1);
});

it("reclaims an abandoned conversion ticket", async () => {
  vi.stubGlobal(
    "WeakRef",
    class {
      deref() {
        return undefined;
      }
    },
  );
  try {
    await withImportCapacity(async () => {});
  } finally {
    vi.unstubAllGlobals();
  }
  const next = vi.fn(async () => {});
  await withImportCapacity(next);
  expect(next).toHaveBeenCalledOnce();
});

it("measures string cells exactly as JSON UTF-8 across the Unicode range", () => {
  const text = 'one\t\r\n\b\f\u0000\u000b\u001e"\\é字🌐\ud800';
  const bytes = new TextEncoder().encode(JSON.stringify(text)).length;
  expect(cellsJson(text, bytes)).toBe(JSON.stringify(text));
  expect(cellsJson(text, bytes - 1)).toBeNull();
  expect(cellsJson([1, true, null, text], 1024)).toBe(JSON.stringify([1, true, null, text]));
  expect(cellsJson([1, 2], 1)).toBeNull();
  expect(new TextDecoder().decode(encodeGridJSON([[text]])[0])).toBe(JSON.stringify([[text]]));
});

it("preserves ordinary multilingual table text and fills missing columns", () => {
  expect(encodeCSV([])).toBe("");
  expect(tsvToSocialCalc("one\ttwo")).toContain("one");
  const decode = (chunks: Uint8Array[]) => chunks.map((c) => new TextDecoder().decode(c)).join("");
  expect(decode(encodeSafeCSV([["長文", "備註,值", "end"]]))).toBe('長文,"備註,值",end\n');
  expect(decode(renderMarkdownTable([["a", "b"], ["\u0001"]]))).toContain("| � |  |");
});

it("shares input turns, releases pending work in order, and drains the timer", async () => {
  vi.useFakeTimers();
  try {
    const a = new InputQueue();
    const b = new InputQueue();
    let finish!: () => void;
    const ready = new Promise<void>((r) => {
      finish = r;
    });
    const run = vi.fn(async () => 7);
    const all = Array.from({ length: MAX_RUNNING_INPUTS }, (_, i) =>
      (i % 2 ? a : b).admit(1000, () => ready),
    );
    const waiting = a.admit(1000, run);
    expect(run).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    finish();
    await Promise.all(all);
    expect(await waiting).toBe(7);
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    vi.useRealTimers();
  }
});

it("permits three overlapping CSV appends without queuing a fourth or a workbook", async () => {
  const read = vi.fn(async () => {});
  await withImportCapacity(async () => {
    expect((await withImportCapacity(read))?.status).toBe(503);
    await withImportCapacity(async () => {
      await withImportCapacity(async () => {
        expect((await withImportCapacity(read, "csv"))?.status).toBe(503);
      }, "csv");
    }, "csv");
  }, "csv");
  expect(read).not.toHaveBeenCalled();
  await withImportCapacity(read);
  expect(read).toHaveBeenCalledOnce();
});

it("pins HTML exports to UTF-8 without modifying the source", () => {
  const bytes = new TextEncoder().encode("文字\u001b");
  const encoded = pinExportEncoding(bytes);
  expect([...encoded.slice(0, 3)]).toEqual([239, 187, 191]);
  expect(new TextDecoder().decode(encoded)).toBe("文字?");
  expect(bytes.at(-1)).toBe(27);
});

it("admits two workbook appends but refuses a third before reading it", async () => {
  const read = vi.fn(async () => {});
  await withImportCapacity(async () => {
    await withImportCapacity(async () => {
      expect((await withImportCapacity(read, "append"))?.status).toBe(503);
      expect((await withImportCapacity(read, "csv"))?.status).toBe(503);
    }, "append");
  }, "append");
  expect(read).not.toHaveBeenCalled();
});
it("uses the import reservation for migrations and template copies before buffering", async () => {
  const { default: worker } = await import("../src/index.ts");
  await withImportCapacity(async () => {
    for (const [method, path] of [
      ["PUT", "/_migrate/seed/test"],
      ["GET", "/_from/test"],
      ["POST", "/_from/test/private"],
    ] as const) {
      const response = await worker.fetch(
        new Request("https://example.test" + path, { method }),
        {} as never,
      );
      expect(response.status).toBe(503);
      expect(response.headers.get("Retry-After")).toBe("5");
    }
  });
});

it('upgrades the original conversion hold in place until the final write settles',async()=>{
  const {reserveConversion}=await import('../src/lib/import-capacity.ts');
  const MiB=1024*1024;
  expect(reserveConversion(20*MiB)).toBeUndefined();
  await withImportCapacity(async()=>{
    expect(reserveConversion(4*MiB)).toBeUndefined();
    expect(reserveConversion(5*MiB)).toBeUndefined();
    await withImportCapacity(async()=>{
      expect(reserveConversion(6*MiB)?.status).toBe(503);
    },'csv');
    expect(reserveConversion(13*MiB)).toBeUndefined();
    expect(reserveConversion(20*MiB)).toBeUndefined();
    await Promise.resolve();
    expect((await withImportCapacity(async()=>{},'csv'))?.status).toBe(503);
  },'csv');
  expect(await withImportCapacity(async()=>{})).toBeUndefined();
});

// not Bend: browser field vocabulary, JSON and CBOR serialization compatibility.
import { expect, it } from "vite-plus/test";
import { isUnsafeCbor, isUnsafeClientData, parseAuthBody } from "../src/lib/webauthn-input.ts";

it("retains standard request members and filters unrelated metadata", () => {
  const fields =
    "response uid challenge session id rawId type clientDataJSON attestationObject transports authenticatorData signature userHandle".split(
      " ",
    );
  const body = Object.fromEntries(fields.map((k) => [k, '文\\"' + k]));
  expect(parseAuthBody(JSON.stringify({ ...body, extra: 0, other: "text" }))).toStrictEqual(body);
  const list = (count: number) => Array.from({ length: count }, () => ({ uid: "a" }));
  expect(parseAuthBody(JSON.stringify(list(24)))).toStrictEqual(list(24));
  expect(() => parseAuthBody(JSON.stringify(list(25)))).toThrow("Too many JSON members");
});

it("counts browser client data names separately from long values", () => {
  const check = (data: unknown) =>
    isUnsafeClientData(
      btoa(JSON.stringify(data)).replace(/=/g, "").replace(/\+/g, "-").replace(/\//g, "_"),
    );
  const names =
    "type challenge origin crossOrigin topOrigin tokenBinding status present supported id androidPackageName hashAlgorithm SHA-256 clientExtensions authenticatorExtensions other_keys_can_be_added_here extra_keys_may_be_added_here new_keys_may_be_added_here".split(
      " ",
    );
  const data = Object.fromEntries(names.map((name) => [name, true]));
  expect(check({ ...data, custom: "0123456789", origin: "https://example.test" })).toBe(false);
  expect(check({ ...data, custom: "0123456789", extraName: true })).toBe(true);
  expect(check({ ...data, custom: "01234567890", extraName: true })).toBe(false);
  expect(check(Array(24).fill("id"))).toBe(false);
  expect(check(Array(25).fill("id"))).toBe(true);
});

it("reads standard CBOR labels in lists, maps, and tagged containers", () => {
  const text = (name: string) => [0x60 + name.length, ...new TextEncoder().encode(name)];
  const ok = (...bytes: number[]) => !isUnsafeCbor(Uint8Array.from(bytes));
  for (const name of "fmt attStmt authData none packed alg sig x5c OKP Ed25519 credProtect credBlob credProps rk hmac-secret hmac-secret-mc largeBlobKey minPinLength pinComplexityPolicy thirdPartyPayment uvi uvm".split(
    " ",
  )) {
    expect(ok(...text(name))).toBe(true);
  }
  expect(ok(0x82, 23, ...text("custom"))).toBe(false);
  expect(ok(0xa1, ...text("fmt"), ...text("custom"))).toBe(false);
  expect(ok(0xc0, ...text("custom"))).toBe(false);
  expect(ok(0x17, ...text("custom"))).toBe(true);
  expect(ok(0x18, 24)).toBe(true);
  expect(ok(0x19, 1, 0)).toBe(true);
  expect(ok(0x1a, 0, 1, 0, 0)).toBe(true);
  expect(ok(0x1b, 0, 0, 0, 1, 0, 0, 0, 0)).toBe(false);
  expect(ok(0xfa, 63, 128, 0, 0)).toBe(false);
  for (const n of [24, 25]) expect(ok(0x98, n, ...Array(n).fill(text("rk")).flat())).toBe(n === 24);
});

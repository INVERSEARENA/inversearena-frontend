// eslint-disable-next-line @typescript-eslint/no-require-imports
const nodeCrypto = require("crypto") as typeof import("crypto");
import { readdirSync, readFileSync } from "fs";
import { join } from "path";
import { isId, isUuidV7, isValidRequestId, newId, uuidv7 } from "../../src/utils/id";

describe("uuidv7 / newId (#1975)", () => {
  afterEach(() => jest.restoreAllMocks());

  it("produces RFC 9562 version-7, variant-1 UUIDs", () => {
    expect(uuidv7()).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  });

  it("embeds the millisecond timestamp in the first 48 bits", () => {
    const ms = Date.now() + 10_000;
    expect(parseInt(uuidv7(ms).replace(/-/g, "").slice(0, 12), 16)).toBe(ms);
  });

  it("is strictly increasing across 20k ids, including within one millisecond and a clock step back", () => {
    const base = Date.now() + 100_000;
    const ids = Array.from({ length: 20_000 }, (_, i) => uuidv7(i === 10_000 ? base - 5_000 : base));
    for (let i = 1; i < ids.length; i++) expect(ids[i] > ids[i - 1]).toBe(true);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it("draws entropy from the CSPRNG and never from Math.random", () => {
    const randomBytes = jest.spyOn(nodeCrypto, "randomBytes");
    const mathRandom = jest.spyOn(Math, "random");
    uuidv7();
    expect(randomBytes).toHaveBeenCalledTimes(1);
    expect(mathRandom).not.toHaveBeenCalled();
  });

  it("prefixes ids and validates them", () => {
    const id = newId("fse");
    expect(id.startsWith("fse_")).toBe(true);
    expect(isId(id, "fse")).toBe(true);
    expect(isId(id, "req")).toBe(false);
    expect(isUuidV7(id.slice(4))).toBe(true);
  });

  it.each(["", "A", "x", "has_underscore", "with space", "9lead", "waytoolongprefixvalue"])(
    "rejects invalid prefix %p",
    (prefix) => expect(() => newId(prefix)).toThrow("Invalid id prefix"),
  );

  it("only trusts short, log-safe request ids", () => {
    expect(isValidRequestId("req_0190-abc.DEF:1")).toBe(true);
    for (const bad of [undefined, "", "a b", "x\ny", "é", "a".repeat(129), ["a"]]) {
      expect(isValidRequestId(bad)).toBe(false);
    }
  });

  it("leaves no Date.now()+Math.random() id construction in src", () => {
    const offenders: string[] = [];
    const walk = (dir: string) => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const path = join(dir, entry.name);
        if (entry.isDirectory()) walk(path);
        else if (entry.name.endsWith(".ts") && /Date\.now\(\)[^\n]*Math\.random|Math\.random[^\n]*Date\.now\(\)/.test(readFileSync(path, "utf8"))) {
          offenders.push(path);
        }
      }
    };
    walk(join(__dirname, "../../src"));
    expect(offenders).toEqual([]);
  });
});

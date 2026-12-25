import { describe, it, expect } from "vitest";
import { diagnose } from "../src/lib/crashDoctor";

describe("Crash Doctor", () => {
  it("explains known failures once each", () => {
    const r = diagnose(["java.lang.OutOfMemoryError: Java heap space", "\x1b[31m**** FAILED TO BIND TO PORT!\x1b[0m", "java.lang.OutOfMemoryError"]);
    expect(r.map((f) => f.id)).toEqual(["memory", "port"]);
  });
  it("stays quiet for healthy logs and player chat", () => {
    expect(diagnose(["Done (3.2s)!", "[12:00:00 INFO]: <Steve> OutOfMemoryError lol"])).toEqual([]);
  });
});

import { describe, it, expect } from "vitest";
import { percentile, summarize } from "../scripts/lib/loadStats";

describe("percentile (nearest rank)", () => {
  const v = Array.from({ length: 100 }, (_, i) => i + 1); // 1..100
  it("matches the textbook values", () => {
    expect(percentile(v, 50)).toBe(50);
    expect(percentile(v, 90)).toBe(90);
    expect(percentile(v, 99)).toBe(99);
    expect(percentile(v, 100)).toBe(100);
    expect(percentile(v, 0)).toBe(1);
  });
  it("does not depend on input order and does not mutate it", () => {
    const shuffled = [5, 1, 9, 3, 7];
    expect(percentile(shuffled, 50)).toBe(5);
    expect(shuffled).toEqual([5, 1, 9, 3, 7]);
  });
  it("handles tiny and empty inputs", () => {
    expect(percentile([], 99)).toBe(0);
    expect(percentile([42], 99)).toBe(42);
    expect(percentile([1, 2], 150)).toBe(2);
  });
});

describe("summarize", () => {
  it("separates ok / rate-limited / client / server / network and computes rps", () => {
    const samples = [
      ...Array(80).fill(0).map(() => ({ ms: 10, status: 200 })),
      ...Array(10).fill(0).map(() => ({ ms: 5, status: 429 })),
      ...Array(5).fill(0).map(() => ({ ms: 5, status: 401 })),
      { ms: 900, status: 500 }, { ms: 30000, status: 0 },
    ];
    const s = summarize(samples, 2000);
    expect(s).toMatchObject({ total: 97, ok: 80, rateLimited: 10, clientErrors: 5, serverErrors: 1, networkErrors: 1, max: 30000, rps: 48.5 });
    expect(s.errorRate).toBeCloseTo(2 / 97, 6);       // 429 and 401 are NOT counted as errors
    expect(s.statuses).toEqual({ "200": 80, "429": 10, "401": 5, "500": 1, "0": 1 });
    expect(s.p50).toBe(10);
  });
  it("is safe on empty input", () => {
    expect(summarize([], 0)).toMatchObject({ total: 0, rps: 0, errorRate: 0, p99: 0 });
  });
});

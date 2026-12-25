/* Pure statistics for scripts/load-test.ts. */

/** Nearest-rank percentile on an unsorted list (p in 0..100). Returns 0 for an empty list. */
export function percentile(values: number[], p: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const rank = Math.ceil((Math.min(100, Math.max(0, p)) / 100) * sorted.length);
  return sorted[Math.max(0, rank - 1)];
}

export interface Sample { ms: number; status: number } // status 0 = network error / timeout

export interface Summary {
  total: number; rps: number; ok: number; clientErrors: number; serverErrors: number; networkErrors: number;
  rateLimited: number; p50: number; p90: number; p99: number; max: number; errorRate: number;
  statuses: Record<string, number>;
}

/** 2xx/3xx = ok, 429 = rate limited (reported separately, expected for abuse tests), other 4xx = client errors,
 *  5xx = server errors, status 0 = network errors. errorRate counts only server + network errors. */
export function summarize(samples: Sample[], elapsedMs: number): Summary {
  const statuses: Record<string, number> = {};
  let ok = 0, clientErrors = 0, serverErrors = 0, networkErrors = 0, rateLimited = 0;
  for (const s of samples) {
    statuses[String(s.status)] = (statuses[String(s.status)] || 0) + 1;
    if (s.status === 0) networkErrors++;
    else if (s.status >= 500) serverErrors++;
    else if (s.status === 429) rateLimited++;
    else if (s.status >= 400) clientErrors++;
    else ok++;
  }
  const lat = samples.map((s) => s.ms);
  const total = samples.length;
  return {
    total, rps: elapsedMs > 0 ? Math.round((total / elapsedMs) * 1000 * 10) / 10 : 0,
    ok, clientErrors, serverErrors, networkErrors, rateLimited,
    p50: percentile(lat, 50), p90: percentile(lat, 90), p99: percentile(lat, 99), max: lat.length ? Math.max(...lat) : 0,
    errorRate: total ? (serverErrors + networkErrors) / total : 0,
    statuses,
  };
}

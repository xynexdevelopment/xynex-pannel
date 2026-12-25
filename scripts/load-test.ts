/* Load test for the panel's HTTP API (no extra dependencies: Node's built-in fetch).

     npm run load-test -- --url http://127.0.0.1:6767 --duration 20 --concurrency 50
     npm run load-test -- --scenario api --token xynex-...        # authenticated endpoint (API key)
     npm run load-test -- --scenario abuse --allow-abuse           # prove the brute-force protection kicks in

   Scenarios
     health   GET /api/health          unauthenticated, cheapest endpoint (baseline for the Express stack + disk probe)
     api      GET /api/servers         authenticated with --token / LOAD_TEST_TOKEN (an API key from the panel UI)
     abuse    POST /api/auth/login     wrong passwords from ONE client; passes only if throttling answers 429 (needs --allow-abuse)
     all      health, plus api when a token is given (default)

   IMPORTANT - read before interpreting numbers
     * The panel rate-limits every client IP (300 requests/min on /api, 8 failed logins/15 min). A single machine
       therefore hits 429 almost immediately BY DESIGN. 429s are reported separately and are not errors.
       To measure raw capacity against a TEST instance, add --spoof-ip: every request then carries a random
       X-Forwarded-For. That only works because the default TRUST_PROXY=loopback trusts a proxy on the same machine;
       a production panel reached from the internet will not honour it (and must not).
     * Results depend on the machine, the network and the data size. Run it from a different host than the panel for
       realistic numbers, and never against a server you do not own: non-local targets need --i-own-this-target.
     * A "pass" means: no 5xx/network errors above --max-error-rate (default 1%), the health probe stayed responsive
       under load, and (abuse) throttling engaged. It is not a capacity guarantee.

   Exit code: 0 pass | 1 fail | 2 bad usage */
import fs from "fs";
import { Sample, Summary, percentile, summarize } from "./lib/loadStats";

const argv = process.argv.slice(2);
const flag = (n: string) => argv.includes(`--${n}`);
const opt = (n: string, d = "") => { const i = argv.indexOf(`--${n}`); return i >= 0 && argv[i + 1] && !argv[i + 1].startsWith("--") ? argv[i + 1] : d; };
const num = (n: string, d: number) => { const v = Number(opt(n, String(d))); return Number.isFinite(v) && v > 0 ? v : d; };

const BASE = opt("url", "http://127.0.0.1:6767").replace(/\/+$/, "");
const DURATION_S = num("duration", 15);
const CONCURRENCY = Math.min(1000, Math.floor(num("concurrency", 25)));
const TOKEN = opt("token", process.env.LOAD_TEST_TOKEN || "");
const SCENARIO = opt("scenario", "all");
const SPOOF = flag("spoof-ip");
const PID = opt("pid", "");
const MAX_ERR = Number(opt("max-error-rate", "0.01"));
const MAX_P99 = Number(opt("max-p99-ms", "0")); // 0 = not enforced
const JSON_OUT = flag("json");
const TIMEOUT_MS = 10_000;

function usageError(msg: string): never { console.error(`load-test: ${msg}`); process.exit(2); }

let host: string;
try { host = new URL(BASE).hostname; } catch { usageError(`invalid --url "${BASE}"`); }
const isLocal = /^(localhost|127\.|\[?::1\]?$|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(host);
if (!isLocal && !flag("i-own-this-target")) usageError(`"${host}" is not a local/private address. Only load-test servers you own; pass --i-own-this-target to confirm.`);
if (!["health", "api", "abuse", "all"].includes(SCENARIO)) usageError(`unknown --scenario "${SCENARIO}"`);
if (SCENARIO === "api" && !TOKEN) usageError("--scenario api needs --token (or LOAD_TEST_TOKEN)");
if (SCENARIO === "abuse" && !flag("allow-abuse")) usageError("--scenario abuse sends many failed logins and will lock/throttle this client; pass --allow-abuse to confirm");

const randomIp = () => `198.18.${Math.floor(Math.random() * 256)}.${1 + Math.floor(Math.random() * 254)}`; // RFC 2544 benchmark range

type Req = () => { path: string; init: RequestInit };
const health: Req = () => ({ path: "/api/health", init: { method: "GET" } });
const servers: Req = () => ({ path: "/api/servers", init: { method: "GET", headers: { Authorization: `Bearer ${TOKEN}` } } });
const abuse: Req = () => ({
  path: "/api/auth/login",
  init: { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ username: "load-test-nobody", password: `wrong-${Math.random()}` }) },
});

async function one(req: Req, spoof: string | null): Promise<Sample> {
  const { path, init } = req();
  const headers = new Headers(init.headers as any);
  if (spoof) headers.set("X-Forwarded-For", spoof);
  const t0 = performance.now();
  try {
    const res = await fetch(BASE + path, { ...init, headers, signal: AbortSignal.timeout(TIMEOUT_MS) });
    await res.arrayBuffer(); // drain so keep-alive connections are reused and the body time is counted
    return { ms: performance.now() - t0, status: res.status };
  } catch {
    return { ms: performance.now() - t0, status: 0 };
  }
}

const rssKb = (): number | null => {
  if (!PID) return null;
  try { const m = /VmRSS:\s+(\d+)/.exec(fs.readFileSync(`/proc/${PID}/status`, "utf8")); return m ? Number(m[1]) : null; } catch { return null; }
};

interface Result { name: string; summary: Summary; probe: { p50: number; p99: number; max: number; failed: number; n: number }; rssBeforeMb: number | null; rssAfterMb: number | null; verdicts: string[]; pass: boolean }

async function runScenario(name: string, req: Req): Promise<Result> {
  const samples: Sample[] = [];
  const probeSamples: Sample[] = [];
  const verdicts: string[] = [];
  let pass = true;
  const fail = (m: string) => { pass = false; verdicts.push(`FAIL ${m}`); };
  const ok = (m: string) => verdicts.push(`PASS ${m}`);

  // The abuse test must come from ONE client so the per-client limits are what we observe. With --spoof-ip it is a
  // fresh random address (so state left over from an earlier run cannot distort the result).
  const abuseIp = SPOOF ? randomIp() : null;
  if (name === "abuse") {
    const pre = await one(health, abuseIp);
    if (pre.status === 429) {
      fail("this client was ALREADY rate-limited before the test started (state from an earlier run), so the result would prove nothing. " +
        "Wait ~15 minutes, or use --spoof-ip against a test instance to get a fresh client address.");
      return { name, summary: summarize([], 1), probe: { p50: 0, p99: 0, max: 0, failed: 0, n: 0 }, rssBeforeMb: null, rssAfterMb: null, verdicts, pass };
    }
  }
  const deadline = Date.now() + DURATION_S * 1000;
  const before = rssKb();
  const started = performance.now();

  // Independent probe: is the server still answering a trivial request while the workers hammer it?
  const probeIp = "198.19.0.1";
  const probe = (async () => { while (Date.now() < deadline) { probeSamples.push(await one(health, probeIp)); await new Promise((r) => setTimeout(r, 500)); } })();

  const workers = Array.from({ length: CONCURRENCY }, async () => {
    while (Date.now() < deadline) samples.push(await one(req, name === "abuse" ? abuseIp : SPOOF ? randomIp() : null));
  });
  await Promise.all([...workers, probe]);

  const summary = summarize(samples, performance.now() - started);
  const probeLat = probeSamples.map((s) => s.ms);
  const probeFailed = probeSamples.filter((s) => s.status === 0 || s.status >= 500).length;
  const after = rssKb();

  if (summary.errorRate > MAX_ERR) fail(`error rate ${(summary.errorRate * 100).toFixed(2)}% (5xx + network) is above ${(MAX_ERR * 100).toFixed(2)}%`);
  else ok(`error rate ${(summary.errorRate * 100).toFixed(2)}% (5xx + network)`);
  if (MAX_P99 > 0) { if (summary.p99 > MAX_P99) fail(`p99 ${summary.p99.toFixed(0)} ms is above ${MAX_P99} ms`); else ok(`p99 ${summary.p99.toFixed(0)} ms <= ${MAX_P99} ms`); }
  if (probeFailed > 0) fail(`health probe failed ${probeFailed}/${probeSamples.length} times during the run`);
  else ok(`health probe answered all ${probeSamples.length} checks (p99 ${percentile(probeLat, 99).toFixed(0)} ms)`);
  if (name === "abuse") {
    // Throttling is only proven if wrong-password attempts were processed first and 429s began after a few of them.
    const first = samples.findIndex((x) => x.status === 429);
    const allowed = first === -1 ? samples.length : first;
    if (first === -1) fail(`no 429 at all after ${samples.length} wrong-password attempts - brute-force throttling did not engage`);
    else if (first === 0) fail("the very first attempt was already 429 - inconclusive (client was throttled before the test)");
    else if (allowed > 60) fail(`${allowed} wrong-password attempts went through before throttling started (expected roughly <= 8-20)`);
    else ok(`throttling engaged after ${allowed} wrong-password attempts (${summary.rateLimited} x 429 out of ${summary.total})`);
  } else if (summary.ok === 0 && summary.rateLimited > 0) {
    verdicts.push("WARN every request was rate-limited (429). Use --spoof-ip against a test instance to measure raw capacity.");
  }
  if (summary.total === 0) fail("no requests completed");

  return {
    name, summary,
    probe: { p50: percentile(probeLat, 50), p99: percentile(probeLat, 99), max: probeLat.length ? Math.max(...probeLat) : 0, failed: probeFailed, n: probeSamples.length },
    rssBeforeMb: before === null ? null : Math.round(before / 1024), rssAfterMb: after === null ? null : Math.round(after / 1024),
    verdicts, pass,
  };
}

function print(r: Result) {
  const s = r.summary;
  console.log(`\n== ${r.name}  (${CONCURRENCY} workers, ${DURATION_S}s${SPOOF ? ", spoofed client IPs" : ""})`);
  console.log(`   requests ${s.total}   throughput ${s.rps} req/s`);
  console.log(`   latency  p50 ${s.p50.toFixed(1)} ms   p90 ${s.p90.toFixed(1)} ms   p99 ${s.p99.toFixed(1)} ms   max ${s.max.toFixed(1)} ms`);
  console.log(`   outcome  ok ${s.ok}   rate-limited(429) ${s.rateLimited}   4xx ${s.clientErrors}   5xx ${s.serverErrors}   network ${s.networkErrors}`);
  console.log(`   statuses ${JSON.stringify(s.statuses)}`);
  if (r.rssBeforeMb !== null) {
    console.log(`   panel RSS ${r.rssBeforeMb} MB -> ${r.rssAfterMb} MB` + ((r.rssBeforeMb ?? 0) < 30 ? "   (suspiciously small - is --pid the node process and not a launcher such as tsx/npx?)" : ""));
  }
  for (const v of r.verdicts) console.log(`   ${v}`);
}

async function main() {
  try {
    const res = await fetch(BASE + "/api/health", { signal: AbortSignal.timeout(5000) });
    if (!res.ok) console.error(`warning: /api/health answered ${res.status} before the test started`);
  } catch (e: any) { usageError(`cannot reach ${BASE} (${e?.message || e})`); }

  const plan: Array<[string, Req]> = [];
  if (SCENARIO === "health" || SCENARIO === "all") plan.push(["health", health]);
  if (SCENARIO === "api" || (SCENARIO === "all" && TOKEN)) plan.push(["api", servers]);
  if (SCENARIO === "abuse") plan.push(["abuse", abuse]);

  const results: Result[] = [];
  for (const [name, req] of plan) { results.push(await runScenario(name, req)); if (!JSON_OUT) print(results[results.length - 1]); }
  if (JSON_OUT) console.log(JSON.stringify(results, null, 2));
  const pass = results.every((r) => r.pass);
  if (!JSON_OUT) console.log(`\n${pass ? "RESULT: PASS" : "RESULT: FAIL"}`);
  process.exit(pass ? 0 : 1);
}
main();

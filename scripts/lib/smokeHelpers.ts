/* Pure helpers for scripts/docker-smoke.ts (kept separate so they can be unit-tested without a Docker daemon). */

// Linux capability numbers (include/uapi/linux/capability.h).
export const CAP_NAMES: Record<number, string> = {
  0: "CHOWN", 1: "DAC_OVERRIDE", 2: "DAC_READ_SEARCH", 3: "FOWNER", 4: "FSETID", 5: "KILL", 6: "SETGID", 7: "SETUID",
  8: "SETPCAP", 9: "LINUX_IMMUTABLE", 10: "NET_BIND_SERVICE", 11: "NET_BROADCAST", 12: "NET_ADMIN", 13: "NET_RAW",
  14: "IPC_LOCK", 15: "IPC_OWNER", 16: "SYS_MODULE", 17: "SYS_RAWIO", 18: "SYS_CHROOT", 19: "SYS_PTRACE", 20: "SYS_PACCT",
  21: "SYS_ADMIN", 22: "SYS_BOOT", 23: "SYS_NICE", 24: "SYS_RESOURCE", 25: "SYS_TIME", 26: "SYS_TTY_CONFIG", 27: "MKNOD",
  28: "LEASE", 29: "AUDIT_WRITE", 30: "AUDIT_CONTROL", 31: "SETFCAP", 32: "MAC_OVERRIDE", 33: "MAC_ADMIN", 34: "SYSLOG",
  35: "WAKE_ALARM", 36: "BLOCK_SUSPEND", 37: "AUDIT_READ", 38: "PERFMON", 39: "BPF", 40: "CHECKPOINT_RESTORE",
};

/** "00000000a80425fb" (the CapEff line of /proc/<pid>/status) -> set of capability names. */
export function decodeCaps(hex: string): Set<string> {
  const clean = hex.trim().toLowerCase();
  if (!/^[0-9a-f]{1,16}$/.test(clean)) throw new Error(`not a capability mask: ${hex}`);
  const mask = BigInt("0x" + clean);
  const out = new Set<string>();
  for (let bit = 0; bit < 64; bit++) {
    if ((mask >> BigInt(bit)) & 1n) out.add(CAP_NAMES[bit] ?? `CAP_${bit}`);
  }
  return out;
}

/** Pulls CapEff / NoNewPrivs out of a /proc/self/status dump. */
export function parseProcStatus(text: string): { capEff: string | null; noNewPrivs: number | null } {
  const cap = /^CapEff:\s*([0-9a-fA-F]+)\s*$/m.exec(text);
  const nnp = /^NoNewPrivs:\s*(\d+)\s*$/m.exec(text);
  return { capEff: cap ? cap[1] : null, noNewPrivs: nnp ? Number(nnp[1]) : null };
}

/** Compares the capabilities a container really has with what the panel intended. */
export function checkCapabilities(effective: Set<string>, dropped: string[], mustKeep: string[]): { ok: boolean; problems: string[] } {
  const problems: string[] = [];
  for (const d of dropped) if (effective.has(d.toUpperCase())) problems.push(`${d} should have been dropped but is still present`);
  for (const k of mustKeep) if (!effective.has(k)) problems.push(`${k} is missing - standard images need it to chown their data folder / drop privileges`);
  return { ok: problems.length === 0, problems };
}

export type Status = "PASS" | "FAIL" | "WARN" | "SKIP" | "INFO";
export interface Row { name: string; status: Status; detail: string }

export function formatReport(rows: Row[]): string {
  const w = Math.max(...rows.map((r) => r.name.length), 10);
  const lines = rows.map((r) => `${r.status.padEnd(4)}  ${r.name.padEnd(w)}  ${r.detail}`);
  const count = (s: Status) => rows.filter((r) => r.status === s).length;
  lines.push("", `${count("PASS")} passed, ${count("FAIL")} failed, ${count("WARN")} warnings, ${count("SKIP")} skipped`);
  return lines.join("\n");
}

/** 0 = all good, 1 = at least one failure. Warnings do not fail the run but are called out. */
export const exitCodeFor = (rows: Row[]): number => (rows.some((r) => r.status === "FAIL") ? 1 : 0);

/** Reads a cgroup limit that may be "max" (unlimited) or a number. */
export function parseCgroupNumber(raw: string): number | "max" | null {
  const v = raw.trim();
  if (v === "max") return "max";
  return /^\d+$/.test(v) ? Number(v) : null;
}

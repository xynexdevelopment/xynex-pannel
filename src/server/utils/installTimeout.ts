export function installTimeoutMs(env: Record<string, string | undefined> = process.env): number {
  const n = Number(env.INSTALL_TIMEOUT_MINUTES);
  return (Number.isFinite(n) && n >= 1 && n <= 1440 ? n : 30) * 60_000;
}

/** Start and wait for ONE install container. That exact handle is always removed
 *  (force = kill if still running); bind-mounted server data is never touched. */
export async function runInstallContainer(
  container: any,
  whileRunning: () => Promise<void>,
  ms = installTimeoutMs(),
): Promise<any> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`Installation timed out after ${Math.round(ms / 60_000)} minute(s).`)), ms);
  });
  try {
    return await Promise.race([
      (async () => {
        await container.start();
        void whileRunning().catch((e) => console.warn("Could not stream install container logs:", e));
        return container.wait();
      })(),
      timeout,
    ]);
  } finally {
    clearTimeout(timer);
    await container.remove({ force: true }).catch((e: any) => console.error("[install] could not remove install container:", e?.message || e));
  }
}

export function pullTimeoutMs(env: Record<string, string | undefined> = process.env): number {
  const n = Number(env.IMAGE_PULL_TIMEOUT_MINUTES);
  return (Number.isFinite(n) && n >= 1 && n <= 1440 ? n : 15) * 60_000;
}

export async function withTimeout<T>(work: Promise<T>, ms: number, what: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const limit = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${what} timed out after ${Math.round(ms / 60_000)} minute(s).`)), ms);
  });
  try {
    return await Promise.race([work, limit]);
  } finally {
    clearTimeout(timer);
  }
}

/** Remove install containers left behind by an earlier panel process. Only touches containers that
 *  are named like ours, were created before this process started, AND mount a folder inside this
 *  panel's own server directory (another panel may share the Docker host). Data is never deleted. */
export async function sweepOrphanInstallContainers(docker: any, serversDir: string, startedAt: number): Promise<number> {
  const root = serversDir.replace(/\/+$/, "") + "/";
  let removed = 0;
  for (const c of await docker.listContainers({ all: true })) {
    const ours = (c.Names || []).some((n: string) => /^\/?xynex-install-/.test(n))
      && (c.Mounts || []).some((m: any) => String(m.Source || "").startsWith(root));
    if (!ours || c.Created * 1000 >= startedAt - 1000) continue;
    try {
      await docker.getContainer(c.Id).remove({ force: true });
      removed++;
    } catch (e: any) {
      console.error("[install] could not remove orphaned install container:", e?.message || e);
    }
  }
  return removed;
}

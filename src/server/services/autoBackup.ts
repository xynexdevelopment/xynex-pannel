import fs from "fs-extra";
import path from "path";
import { backupData } from "../utils/dataBackup.js";

const OURS = /^xynex-data-[0-9TZ-]+\.zip$/;
const num = (v: string | undefined, fallback: number, min: number) => {
  const n = Number(v);
  return v?.trim() && Number.isFinite(n) && n >= min ? n : fallback;
};

/** Back up panel data if the newest automatic backup is older than the interval, then keep the newest N.
 *  Only files in the automatic folder are ever pruned; manual backups are left alone. */
export async function autoBackupOnce(dataDir: string, outDir: string, env: Record<string, string | undefined> = process.env): Promise<string | null> {
  const hours = num(env.PANEL_BACKUP_HOURS, 24, 0);
  if (hours === 0) return null;
  const keep = Math.floor(num(env.PANEL_BACKUP_KEEP, 14, 1));
  await fs.ensureDir(outDir);
  const list = async () => (await fs.readdir(outDir)).filter((f) => OURS.test(f)).sort();
  const newest = (await list()).pop();
  if (newest && Date.now() - (await fs.stat(path.join(outDir, newest))).mtimeMs < hours * 3_600_000) return null;

  // Write into a staging folder first, so a half-written zip never counts as a backup.
  const stage = path.join(outDir, ".partial");
  await fs.emptyDir(stage);
  const { file } = await backupData(dataDir, stage);
  const final = path.join(outDir, path.basename(file));
  await fs.rename(file, final);
  for (const old of (await list()).slice(0, -keep)) await fs.remove(path.join(outDir, old));
  return final;
}

export function startAutoBackup(): void {
  const run = () => void autoBackupOnce(path.join(process.cwd(), ".data"), path.join(process.cwd(), "backups", "panel-data-auto"))
    .then((f) => f && console.log(`[backup] panel data saved to ${f}`))
    .catch((e) => console.error("[backup] automatic panel backup failed:", e?.message || e));
  run();
  setInterval(run, 15 * 60_000).unref();
}

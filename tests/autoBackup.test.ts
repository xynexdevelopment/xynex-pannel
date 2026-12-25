import { describe, it, expect } from "vitest";
import fs from "fs-extra";
import os from "os";
import path from "path";
import { autoBackupOnce } from "../src/server/services/autoBackup";

describe("automatic panel backup", () => {
  it("backs up, skips when fresh, prunes only its own old files", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "ab-"));
    const data = path.join(root, "data"), out = path.join(root, "out");
    await fs.outputJson(path.join(data, "users.json"), []);
    await fs.outputFile(path.join(out, "xynex-data-2000-01-01T00-00-00-000Z.zip"), "old");
    await fs.utimes(path.join(out, "xynex-data-2000-01-01T00-00-00-000Z.zip"), 0, 0);
    await fs.outputFile(path.join(out, "mine.zip"), "keep");
    const file = await autoBackupOnce(data, out, { PANEL_BACKUP_KEEP: "1" });
    expect(file && fs.existsSync(file)).toBe(true);
    expect((await fs.readdir(out)).filter((f) => f.endsWith(".zip")).sort()).toEqual(["mine.zip", path.basename(file!)].sort());
    expect(await autoBackupOnce(data, out, {})).toBeNull();
    expect(await autoBackupOnce(data, out, { PANEL_BACKUP_HOURS: "0" })).toBeNull();
    await fs.remove(root);
  });
});

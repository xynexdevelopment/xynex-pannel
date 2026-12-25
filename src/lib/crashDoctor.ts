export interface Finding { id: string; title: string; fix: string; line: string }

const RULES: [string, RegExp, string, string][] = [
  ["eula", /you need to agree to the eula/i, "Minecraft EULA not accepted", "Read the Minecraft EULA. If you agree, set eula=true in eula.txt and start again."],
  ["java", /UnsupportedClassVersionError|compiled by a more recent version of the Java|requires (running the server with )?Java \d+/i, "Wrong Java version", "Pick a newer Java image for this server. 1.20.5 and later need Java 21 or newer."],
  ["port", /address already in use|failed to bind to port|EADDRINUSE/i, "Port already in use", "Stop the other program on this port, or give this server a different port."],
  ["memory", /OutOfMemoryError|insufficient memory for the java runtime/i, "Out of memory", "Raise the server's RAM, or remove heavy plugins and mods."],
  ["disk", /no space left on device|disk quota exceeded/i, "Disk is full", "Delete old logs, worlds or backups, or raise the disk limit."],
  ["depend", /unknown(\/missing)? dependency|missing or unsupported mandatory dependencies|requires .* which is missing/i, "A plugin or mod is missing a dependency", "Install the dependency named in the log, matching your server version."],
  ["jar", /invalid or corrupt jarfile|unable to access jarfile/i, "Server file is missing or broken", "Check the jar name on the Startup tab, or reinstall the server version."],
  ["node", /Cannot find (module|package) /, "Node.js package missing", "Add it to package.json and run npm install. If the path is your own file, check the file name."],
  ["python", /ModuleNotFoundError: No module named/, "Python package missing", "Add the package to requirements.txt and reinstall."],
  ["token", /TokenInvalid|An invalid token was provided|LoginFailure: Improper token/i, "Discord bot token rejected", "Create a new token in the Discord developer portal and update the bot's variable. Never post it anywhere."],
  ["perm", /EACCES|AccessDeniedException|permission denied/i, "Permission denied on a file", "Check that the server's files are owned by the user the server runs as."],
];

/** Looks for known failure messages in the most recent console lines. Read-only; newest match wins. */
export function diagnose(logs: string[]): Finding[] {
  const found = new Map<string, Finding>();
  const recent = logs.slice(-500).join("\n").replace(/\x1b\[[0-9;]*m/g, "").split("\n");
  for (const line of recent) {
    // Player chat must not be able to trigger advice.
    if (/\]:? <[^>]+> /.test(line) || /^<[^>]+> /.test(line)) continue;
    for (const [id, re, title, fix] of RULES) {
      if (re.test(line)) found.set(id, { id, title, fix, line: line.trim().slice(0, 200) });
    }
  }
  return [...found.values()];
}

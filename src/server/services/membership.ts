import { updateJSON } from "./db.js";

/** The only writer allowed to change who owns or can access a server (see db.ts). */
export async function updateMembership<T>(serverId: string, mutate: (server: any) => T): Promise<T | null> {
  let result: T | null = null;
  await updateJSON<any[]>("servers.json", [], (servers) => {
    const server = servers.find((s: any) => s.id === serverId);
    if (server) result = mutate(server);
    return servers;
  }, { membership: true });
  return result;
}

import { getIO } from "./socket.js";

/* server.ts registers how to re-check one socket. Anything that revokes access calls revalidateSockets()
   so the change applies to live connections at once; a periodic sweep in server.ts is the backstop. */
type Check = (socket: any) => Promise<void>;
let check: Check | null = null;
export const setSocketCheck = (fn: Check) => { check = fn; };

export async function revalidateSockets(): Promise<void> {
  const io = getIO();
  if (!io || !check) return;
  for (const socket of [...io.sockets.sockets.values()]) {
    try { await check(socket); }
    catch (e) { console.error("[socket] revalidation failed, disconnecting:", e); socket.disconnect(true); }
  }
}

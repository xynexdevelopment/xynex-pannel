import { updateJSON } from "./db.js";

/** Aborts a users.json update (nothing is written) and carries the HTTP answer. */
export class HttpError extends Error {
  constructor(public status: number, message: string, public retryAfter?: number) { super(message); }
}

/** Serialised read-modify-write of users.json. EVERY writer must use this: a plain read/…/write could put
 *  back an old password hash or passwordVersion and silently undo a revocation. Throw to write nothing. */
export async function updateUsers<T>(mutate: (users: any[]) => T | Promise<T>): Promise<T> {
  let result!: T;
  await updateJSON<any[]>("users.json", [], async (users) => { result = await mutate(users); return users; });
  return result;
}

export function findUser(users: any[], id: unknown): any {
  const user = users.find((u) => u.id === id);
  if (!user) throw new HttpError(404, "User not found");
  return user;
}

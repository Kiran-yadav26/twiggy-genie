import type { Queryable } from "../db.js";
import { newSession, type Session } from "./agent.js";

export interface SessionStore {
  load(userId: string): Promise<Session>;
  save(userId: string, session: Session): Promise<void>;
  delete(userId: string): Promise<void>;
}

/** For a single long-running server. Drops the least recently used beyond `max`. */
export function memorySessions(max = 1000): SessionStore {
  const sessions = new Map<string, Session>();
  return {
    async load(userId) {
      const session = sessions.get(userId) ?? newSession();
      sessions.delete(userId);
      if (sessions.size >= max) sessions.delete(sessions.keys().next().value!);
      sessions.set(userId, session);
      return session;
    },
    async save() {}, // the loaded object is the stored one
    async delete(userId) {
      sessions.delete(userId);
    },
  };
}

/** For serverless: the "yes" to a preview may be handled by a different instance. */
export function databaseSessions(db: Queryable): SessionStore {
  return {
    async load(userId) {
      const [row] = await db.query<{ data: string }>("SELECT data FROM chat_sessions WHERE user_id=$1", [userId]);
      return row ? (JSON.parse(row.data) as Session) : newSession();
    },
    async save(userId, session) {
      await db.query(
        `INSERT INTO chat_sessions (user_id, data, updated_at) VALUES ($1, $2, now())
         ON CONFLICT (user_id) DO UPDATE SET data=excluded.data, updated_at=now()`,
        [userId, JSON.stringify(session)]);
    },
    async delete(userId) {
      await db.query("DELETE FROM chat_sessions WHERE user_id=$1", [userId]);
    },
  };
}

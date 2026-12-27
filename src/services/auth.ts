import { createHash, randomBytes, randomUUID, scrypt, timingSafeEqual } from "node:crypto";
import { promisify } from "node:util";
import { z } from "zod";
import { TOKEN_TTL_MS } from "../config.js";
import type { Database } from "../db.js";
import { ALLERGENS, AppError, CITIES, CITY_CENTERS, DIETS, type Profile } from "../domain/types.js";

const scryptAsync = promisify(scrypt) as (pw: string, salt: Buffer, len: number) => Promise<Buffer>;

const profileFields = {
  name: z.string().trim().min(1).max(80),
  address: z.string().trim().min(3).max(200),
  city: z.enum(CITIES),
  lat: z.number().min(-90).max(90).optional(),
  lng: z.number().min(-180).max(180).optional(),
  diet: z.enum(DIETS),
  allergens: z.array(z.enum(ALLERGENS)).default([]),
  budget: z.number().int().positive().max(100000).nullable().default(null),
};
export const signupSchema = z.object({
  email: z.string().trim().toLowerCase().email(),
  password: z.string().min(8).max(200),
  ...profileFields,
});
export const loginSchema = z.object({ email: z.string().trim().toLowerCase(), password: z.string().max(200) });
export const profileUpdateSchema = z.object(profileFields);
export const evalProfileSchema = z.object({
  diet: z.enum(DIETS).default("nonveg"),
  allergens: z.array(z.enum(ALLERGENS)).default([]),
  city: z.enum(CITIES).default("Bengaluru"),
  budget: z.number().finite().positive().max(100000).nullable().default(null),
});

const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");

async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(16);
  return `${salt.toString("hex")}:${(await scryptAsync(password, salt, 32)).toString("hex")}`;
}

export function authService(db: Database) {
  async function issueToken(userId: string): Promise<string> {
    const token = `twg_${randomBytes(32).toString("base64url")}`;
    await db.query("INSERT INTO tokens (token_hash, user_id, expires_at) VALUES ($1,$2,$3)", [
      sha256(token),
      userId,
      new Date(Date.now() + TOKEN_TTL_MS).toISOString(),
    ]);
    return token;
  }

  async function signup(input: z.infer<typeof signupSchema>) {
    const id = randomUUID();
    const center = CITY_CENTERS[input.city];
    const rows = await db.query(
      `INSERT INTO users (id,email,password_hash,name,address,city,lat,lng,diet,allergens,budget)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) ON CONFLICT (email) DO NOTHING RETURNING id`,
      [id, input.email, await hashPassword(input.password), input.name, input.address, input.city,
        input.lat ?? center.lat, input.lng ?? center.lng, input.diet, JSON.stringify(input.allergens), input.budget],
    );
    if (!rows.length) throw new AppError("EMAIL_TAKEN", "An account with this email already exists", 409);
    return { userId: id, token: await issueToken(id) };
  }

  async function profile(userId: string): Promise<Profile> {
    const [u] = await db.query("SELECT * FROM users WHERE id=$1", [userId]);
    if (!u) throw new AppError("NOT_FOUND", "User not found", 404);
    return {
      userId: u.id, name: u.name, address: u.address, city: u.city, lat: u.lat, lng: u.lng,
      diet: u.diet, allergens: u.allergens, budget: u.budget,
    };
  }

  return {
    signup,
    profile,
    issueToken,
    async login({ email, password }: z.infer<typeof loginSchema>) {
      const [u] = await db.query("SELECT id, password_hash FROM users WHERE email=$1", [email]);
      // Hash even for unknown emails so response time doesn't reveal which accounts exist.
      const [salt, expected] = (u?.password_hash ?? `${"0".repeat(32)}:${"0".repeat(64)}`).split(":");
      const saltBuf = Buffer.from(salt ?? "", "hex");
      const expectedBuf = Buffer.from(expected ?? "", "hex");
      const actual = await scryptAsync(password, saltBuf.length ? saltBuf : Buffer.alloc(16), 32);
      if (!u || expectedBuf.length !== actual.length || !timingSafeEqual(actual, expectedBuf))
        throw new AppError("BAD_CREDENTIALS", "Wrong email or password", 401);
      await db.query("DELETE FROM tokens WHERE user_id=$1 AND expires_at <= now()", [u.id]);
      return { userId: u.id as string, token: await issueToken(u.id) };
    },
    async authenticate(token: string): Promise<string | null> {
      const [row] = await db.query("SELECT user_id FROM tokens WHERE token_hash=$1 AND expires_at > now()", [sha256(token)]);
      return row?.user_id ?? null;
    },
    async revoke(token: string) {
      await db.query("DELETE FROM tokens WHERE token_hash=$1", [sha256(token)]);
    },
    async updateProfile(userId: string, p: z.infer<typeof profileUpdateSchema>) {
      const center = CITY_CENTERS[p.city];
      await db.query(
        `UPDATE users SET name=$2,address=$3,city=$4,lat=$5,lng=$6,diet=$7,allergens=$8,budget=$9 WHERE id=$1`,
        [userId, p.name, p.address, p.city, p.lat ?? center.lat, p.lng ?? center.lng, p.diet,
          JSON.stringify(p.allergens), p.budget],
      );
      return profile(userId);
    },
    async cleanupExpired() {
      await db.query("DELETE FROM tokens WHERE expires_at <= now()");
      await db.query("DELETE FROM confirmations WHERE expires_at <= now()");
    },
    /** A fresh throwaway user for automated tests (POST /api/eval/token). */
    async createEvalUser(p: z.infer<typeof evalProfileSchema>) {
      const { userId, token } = await signup({
        email: `eval-${randomUUID()}@eval.invalid`, password: randomBytes(24).toString("hex"),
        name: "Eval User", address: `Test address, ${p.city} city centre`, city: p.city,
        diet: p.diet, allergens: p.allergens, budget: p.budget === null ? null : Math.max(1, Math.round(p.budget)),
      });
      return { userId, token };
    },
  };
}
export type AuthService = ReturnType<typeof authService>;

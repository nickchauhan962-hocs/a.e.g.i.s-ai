import crypto from "node:crypto";
import type { IncomingMessage } from "node:http";

export interface AuthenticatedUser {
  id: string;
  email: string;
  name: string;
  provider: "supabase" | "session";
}

export interface AuthConfig {
  supabaseUrl?: string;
  supabaseAnonKey?: string;
  authSecret: string;
  ownerEmail: string;
  ownerName: string;
  ownerPasscode?: string;
  isProduction: boolean;
}

export const SESSION_COOKIE_NAME = "aegis_session";
const SESSION_TTL_SEC = 60 * 60 * 12; // 12 hours

const EPHEMERAL_BOOT_SECRET = crypto.randomBytes(32).toString("hex");

export function loadAuthConfig(env: Record<string, string | undefined>): AuthConfig {
  const supabaseUrl = env.SUPABASE_URL?.trim() || undefined;
  const supabaseAnonKey = env.SUPABASE_ANON_KEY?.trim() || undefined;
  const explicitSecret = env.AEGIS_AUTH_SECRET?.trim();
  const isProduction = env.NODE_ENV === "production";
  const ownerEmail = env.AEGIS_OWNER_EMAIL?.trim() || "nick@aegis.local";
  const ownerName = env.AEGIS_OWNER_NAME?.trim() || "Nick";
  const ownerPasscode = env.AEGIS_OWNER_PASSCODE?.trim() || undefined;

  if (isProduction && !explicitSecret && (!supabaseUrl || ownerPasscode)) {
    throw new Error(
      "PRODUCTION_AUTH_UNCONFIGURED: AEGIS_AUTH_SECRET is required in production for session signing."
    );
  }

  const authSecret = explicitSecret || EPHEMERAL_BOOT_SECRET;

  return {
    supabaseUrl,
    supabaseAnonKey,
    authSecret,
    ownerEmail,
    ownerName,
    ownerPasscode,
    isProduction,
  };
}

interface SignedSessionPayload {
  sub: string;
  email: string;
  name: string;
  iat: number;
  exp: number;
}

function base64UrlEncode(input: Buffer | string): string {
  return Buffer.from(input)
    .toString("base64")
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/g, "");
}

function base64UrlDecode(input: string): Buffer {
  const padded = input.replace(/-/g, "+").replace(/_/g, "/");
  const mod = padded.length % 4;
  const normalized = mod === 0 ? padded : padded + "=".repeat(4 - mod);
  return Buffer.from(normalized, "base64");
}

export function signSessionToken(
  user: Pick<AuthenticatedUser, "id" | "email" | "name">,
  secret: string,
  ttlSec = SESSION_TTL_SEC
): string {
  const now = Math.floor(Date.now() / 1000);
  const payload: SignedSessionPayload = {
    sub: user.id,
    email: user.email,
    name: user.name,
    iat: now,
    exp: now + ttlSec,
  };
  const encodedPayload = base64UrlEncode(JSON.stringify(payload));
  const sig = crypto
    .createHmac("sha256", secret)
    .update(encodedPayload)
    .digest();
  return `${encodedPayload}.${base64UrlEncode(sig)}`;
}

export function verifySignedSessionToken(
  token: string,
  secret: string
): AuthenticatedUser | null {
  const parts = token.split(".");
  if (parts.length !== 2) return null;
  const [encodedPayload, encodedSig] = parts;
  if (!encodedPayload || !encodedSig) return null;

  const expectedSig = crypto
    .createHmac("sha256", secret)
    .update(encodedPayload)
    .digest();
  const actualSig = base64UrlDecode(encodedSig);
  if (
    expectedSig.length !== actualSig.length ||
    !crypto.timingSafeEqual(expectedSig, actualSig)
  ) {
    return null;
  }

  try {
    const parsed = JSON.parse(
      base64UrlDecode(encodedPayload).toString("utf-8")
    ) as Partial<SignedSessionPayload>;
    if (
      typeof parsed.sub !== "string" ||
      typeof parsed.email !== "string" ||
      typeof parsed.exp !== "number"
    ) {
      return null;
    }
    if (parsed.exp <= Math.floor(Date.now() / 1000)) {
      return null;
    }
    return {
      id: parsed.sub,
      email: parsed.email,
      name: typeof parsed.name === "string" ? parsed.name : "Owner",
      provider: "session",
    };
  } catch {
    return null;
  }
}

export function extractCookies(req: IncomingMessage): Record<string, string> {
  const raw = req.headers.cookie;
  if (!raw) return {};
  const out: Record<string, string> = {};
  for (const part of raw.split(";")) {
    const idx = part.indexOf("=");
    if (idx <= 0) continue;
    const k = part.slice(0, idx).trim();
    const v = part.slice(idx + 1).trim();
    if (k) {
      try {
        out[k] = decodeURIComponent(v);
      } catch {
        out[k] = v;
      }
    }
  }
  return out;
}

export function extractBearerOrCookieToken(req: IncomingMessage): string | null {
  const auth = req.headers.authorization;
  if (auth && auth.toLowerCase().startsWith("bearer ")) {
    const token = auth.slice(7).trim();
    if (token) return token;
  }
  const cookies = extractCookies(req);
  return cookies[SESSION_COOKIE_NAME] || null;
}

export function buildSessionCookieHeader(
  token: string,
  isSecure: boolean,
  maxAgeSec = SESSION_TTL_SEC
): string {
  const attrs = [
    `${SESSION_COOKIE_NAME}=${encodeURIComponent(token)}`,
    "HttpOnly",
    "SameSite=Lax",
    "Path=/",
    `Max-Age=${maxAgeSec}`,
  ];
  if (isSecure) {
    attrs.push("Secure");
  }
  return attrs.join("; ");
}

export function buildLogoutCookieHeader(isSecure: boolean): string {
  const attrs = [
    `${SESSION_COOKIE_NAME}=`,
    "HttpOnly",
    "SameSite=Lax",
    "Path=/",
    "Max-Age=0",
  ];
  if (isSecure) {
    attrs.push("Secure");
  }
  return attrs.join("; ");
}

export async function authenticateRequest(
  req: IncomingMessage,
  config: AuthConfig
): Promise<AuthenticatedUser | null> {
  const token = extractBearerOrCookieToken(req);
  if (!token) return null;

  // 1. Verify HMAC-signed session token first
  const localUser = verifySignedSessionToken(token, config.authSecret);
  if (localUser) {
    return localUser;
  }

  // 2. Verify Supabase Auth JWT if configured
  if (config.supabaseUrl && config.supabaseAnonKey) {
    try {
      const resp = await fetch(`${config.supabaseUrl}/auth/v1/user`, {
        headers: {
          Authorization: `Bearer ${token}`,
          apikey: config.supabaseAnonKey,
        },
        signal: AbortSignal.timeout(8000),
      });
      if (!resp.ok) return null;
      const data = (await resp.json()) as {
        id?: string;
        email?: string;
        user_metadata?: { name?: string };
      };
      if (!data.id) return null;
      return {
        id: data.id,
        email: data.email || "user@aegis.cloud",
        name: data.user_metadata?.name || "Owner",
        provider: "supabase",
      };
    } catch {
      return null;
    }
  }

  return null;
}

export function verifyPasscode(input: string, expected: string): boolean {
  const a = Buffer.from(input.trim(), "utf-8");
  const b = Buffer.from(expected.trim(), "utf-8");
  if (a.length !== b.length || a.length === 0) return false;
  return crypto.timingSafeEqual(a, b);
}

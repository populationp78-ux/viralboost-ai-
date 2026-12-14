import crypto from "node:crypto";

const SECRET = process.env.SESSION_SECRET || crypto.randomBytes(32).toString("hex");
if (!process.env.SESSION_SECRET)
  console.warn("⚠ SESSION_SECRET absent : les connexions seront perdues à chaque redémarrage.");

export function hashPassword(pw) {
  const salt = crypto.randomBytes(16);
  return salt.toString("hex") + ":" + crypto.scryptSync(pw, salt, 64).toString("hex");
}
export function verifyPassword(pw, stored) {
  const [s, h] = String(stored).split(":");
  if (!s || !h) return false;
  const a = crypto.scryptSync(pw, Buffer.from(s, "hex"), 64);
  const b = Buffer.from(h, "hex");
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

const mac = (v) => crypto.createHmac("sha256", SECRET).update(v).digest("hex");
const MAX_AGE = 30 * 86400;
export function signSession(userId, sv = 0) {
  const v = `${userId}.${sv}.${Math.floor(Date.now() / 1000) + MAX_AGE}`;
  return `${v}.${mac(v)}`;
}
export function readSession(token) {
  const parts = String(token || "").split(".");
  if (parts.length !== 4) return null;
  const good = mac(parts.slice(0, 3).join(".")), got = parts[3];
  if (good.length !== got.length || !crypto.timingSafeEqual(Buffer.from(good), Buffer.from(got))) return null;
  if (Number(parts[2]) < Date.now() / 1000) return null;
  return { id: Number(parts[0]), sv: Number(parts[1]) };
}
export function cookieOf(req, name) {
  for (const p of String(req.headers.cookie || "").split(";")) {
    const i = p.indexOf("=");
    if (i > 0 && p.slice(0, i).trim() === name) return decodeURIComponent(p.slice(i + 1).trim());
  }
  return null;
}
export const setCookie = (res, token) =>
  res.setHeader("Set-Cookie",
    `vb=${token}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${token ? MAX_AGE : 0}` +
    (process.env.NODE_ENV === "production" ? "; Secure" : ""));

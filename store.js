import { DatabaseSync } from "node:sqlite";
import fs from "node:fs";
import crypto from "node:crypto";
import path from "node:path";
import { PLANS, TRIAL, PERIOD_DAYS } from "./plans.js";

const file = process.env.DB_PATH || "./data/viralboost.db";
if (file !== ":memory:") fs.mkdirSync(path.dirname(file), { recursive: true });
const db = new DatabaseSync(file);
db.exec(`
PRAGMA journal_mode=WAL;
CREATE TABLE IF NOT EXISTS users(
  id INTEGER PRIMARY KEY, email TEXT UNIQUE NOT NULL, pass TEXT NOT NULL,
  plan TEXT, plan_until INTEGER NOT NULL DEFAULT 0, sv INTEGER NOT NULL DEFAULT 0, verified INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS usage(
  user_id INTEGER NOT NULL, ym TEXT NOT NULL, n INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY(user_id, ym));
CREATE TABLE IF NOT EXISTS payments(
  id INTEGER PRIMARY KEY, user_id INTEGER NOT NULL, plan TEXT NOT NULL,
  provider TEXT NOT NULL, reference TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'pending',
  created_at INTEGER NOT NULL, UNIQUE(provider, reference));
`);

db.exec("CREATE TABLE IF NOT EXISTS resets(hash TEXT PRIMARY KEY, user_id INTEGER NOT NULL, expires_at INTEGER NOT NULL)");
try { db.exec("ALTER TABLE users ADD COLUMN sv INTEGER NOT NULL DEFAULT 0"); } catch { /* déjà présent */ }

db.exec("CREATE TABLE IF NOT EXISTS verifs(hash TEXT PRIMARY KEY, user_id INTEGER NOT NULL, expires_at INTEGER NOT NULL)");
// Base existante sans la colonne : les comptes déjà créés sont considérés comme vérifiés
try { db.exec("ALTER TABLE users ADD COLUMN verified INTEGER NOT NULL DEFAULT 0"); db.exec("UPDATE users SET verified=1"); } catch { /* déjà présent */ }

const sha = (t) => crypto.createHash("sha256").update(t).digest("hex");
export function createReset(userId, ttlMs = 3600000) {
  const token = crypto.randomBytes(32).toString("hex");
  db.prepare("DELETE FROM resets WHERE user_id=? OR expires_at<?").run(userId, Date.now());
  db.prepare("INSERT INTO resets(hash,user_id,expires_at) VALUES(?,?,?)").run(sha(token), userId, Date.now() + ttlMs);
  return token;
}
export const setVerified = (userId) => db.prepare("UPDATE users SET verified=1 WHERE id=?").run(userId);
export function createVerify(userId, ttlMs = 86400000) {
  const token = crypto.randomBytes(32).toString("hex");
  db.prepare("DELETE FROM verifs WHERE user_id=? OR expires_at<?").run(userId, Date.now());
  db.prepare("INSERT INTO verifs(hash,user_id,expires_at) VALUES(?,?,?)").run(sha(token), userId, Date.now() + ttlMs);
  return token;
}
export function useVerify(token) {
  const r = db.prepare("SELECT * FROM verifs WHERE hash=?").get(sha(String(token)));
  if (!r || r.expires_at < Date.now()) return null;
  setVerified(r.user_id);
  db.prepare("DELETE FROM verifs WHERE user_id=?").run(r.user_id);
  return r.user_id;
}

// Change le mot de passe et invalide toutes les sessions existantes (sv + 1)
export function useReset(token, newPassHash) {
  const r = db.prepare("SELECT * FROM resets WHERE hash=?").get(sha(String(token)));
  if (!r || r.expires_at < Date.now()) return null;
  db.exec("BEGIN");
  try {
    db.prepare("UPDATE users SET pass=?, sv=sv+1, verified=1 WHERE id=?").run(newPassHash, r.user_id);
    db.prepare("DELETE FROM resets WHERE user_id=?").run(r.user_id);
    db.exec("COMMIT");
  } catch (e) { db.exec("ROLLBACK"); throw e; }
  return r.user_id;
}

const ym = () => new Date().toISOString().slice(0, 7);

export function createUser(email, passHash) {
  const r = db.prepare("INSERT INTO users(email,pass,created_at) VALUES(?,?,?)").run(email, passHash, Date.now());
  return Number(r.lastInsertRowid);
}
export const userByEmail = (email) => db.prepare("SELECT * FROM users WHERE email=?").get(email);
export const userById = (id) => db.prepare("SELECT * FROM users WHERE id=?").get(id);

// Emails qui reçoivent l'offre Pro à vie (variable LIFETIME_PRO_EMAILS, séparés par des virgules).
// Le pass ne s'applique qu'une fois l'email confirmé.
export const isLifetime = (email) =>
  (process.env.LIFETIME_PRO_EMAILS || "").split(",").map((x) => x.trim().toLowerCase()).filter(Boolean).includes(email);

export function entitlement(u) {
  if (u.verified && isLifetime(u.email))
    return { key: "pro", ...PLANS.pro, trial: false, until: 0, lifetime: true };
  if (u.plan && PLANS[u.plan] && u.plan_until > Date.now())
    return { key: u.plan, ...PLANS[u.plan], trial: false, until: u.plan_until };
  return { key: "trial", ...TRIAL, trial: true, until: 0 };
}
export function used(u, ent) {
  const row = db.prepare("SELECT COALESCE(SUM(n),0) AS n FROM usage WHERE user_id=? AND ym=?")
    .get(u.id, ent.trial ? "trial" : ym());
  return Number(row.n);
}
export function addUsage(userId, trial = false) {
  db.prepare(
    "INSERT INTO usage(user_id,ym,n) VALUES(?,?,1) ON CONFLICT(user_id,ym) DO UPDATE SET n=n+1"
  ).run(userId, trial ? "trial" : ym());
}

export function createPayment(userId, plan, provider, reference) {
  const pending = db.prepare("SELECT COUNT(*) AS n FROM payments WHERE user_id=? AND status='pending'").get(userId);
  if (Number(pending.n) >= 3) throw new Error("TOO_MANY");
  const r = db.prepare("INSERT INTO payments(user_id,plan,provider,reference,created_at) VALUES(?,?,?,?,?)")
    .run(userId, plan, provider, reference, Date.now());
  return Number(r.lastInsertRowid);
}
export const paymentsOf = (userId) =>
  db.prepare("SELECT id,plan,provider,reference,status,created_at FROM payments WHERE user_id=? ORDER BY id DESC LIMIT 10").all(userId);
export const allPayments = () =>
  db.prepare(`SELECT p.id,p.plan,p.provider,p.reference,p.status,p.created_at,u.email
    FROM payments p JOIN users u ON u.id=p.user_id
    ORDER BY (p.status='pending') DESC, p.id DESC LIMIT 100`).all();

export function decidePayment(id, approve) {
  const p = db.prepare("SELECT * FROM payments WHERE id=?").get(id);
  if (!p) throw new Error("NOT_FOUND");
  if (p.status !== "pending") throw new Error("DONE");
  const u = userById(p.user_id);
  let until = u.plan_until;
  db.exec("BEGIN");
  try {
    if (approve) {
      const base = u.plan_until > Date.now() ? u.plan_until : Date.now();
      until = base + PERIOD_DAYS * 86400000;
      db.prepare("UPDATE users SET plan=?, plan_until=? WHERE id=?").run(p.plan, until, u.id);
    }
    db.prepare("UPDATE payments SET status=? WHERE id=?").run(approve ? "approved" : "rejected", id);
    db.exec("COMMIT");
  } catch (e) { db.exec("ROLLBACK"); throw e; }
  return { email: u.email, plan: p.plan, approved: Boolean(approve), until };
}

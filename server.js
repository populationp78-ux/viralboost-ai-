import "dotenv/config";
import express from "express";
import OpenAI from "openai";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { PLANS } from "./plans.js";
import * as store from "./store.js";
import { mail, mailEnabled } from "./mail.js";
import { hashPassword, verifyPassword, signSession, readSession, cookieOf, setCookie } from "./auth.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const app = express();
app.set("trust proxy", 1);
app.use(express.json({ limit: "20kb" }));
app.use(express.static(path.join(__dirname, "public")));

const MODEL = process.env.OPENAI_MODEL || "gpt-4o-mini";
const client = process.env.OPENAI_API_KEY ? new OpenAI({ apiKey: process.env.OPENAI_API_KEY }) : null;
const ADMIN = (process.env.ADMIN_EMAIL || "").trim().toLowerCase();

// ---------- Limites de débit ----------
function makeLimiter(max, windowMs = 60000) {
  const hits = new Map();
  setInterval(() => {
    const now = Date.now();
    for (const [k, t] of hits) if (t.every((x) => now - x > windowMs)) hits.delete(k);
  }, windowMs).unref();
  return (req, res, next) => {
    const now = Date.now();
    const recent = (hits.get(req.ip) || []).filter((t) => now - t < windowMs);
    if (recent.length >= max) return res.status(429).json({ error: "Trop de demandes. Réessayez dans une minute." });
    recent.push(now);
    hits.set(req.ip, recent);
    next();
  };
}
const authLimit = makeLimiter(8), genLimit = makeLimiter(10), payLimit = makeLimiter(10);

// ---------- Session ----------
function loadUser(req, _res, next) {
  const s = readSession(cookieOf(req, "vb"));
  const u = s ? store.userById(s.id) : null;
  req.user = u && u.sv === s.sv ? u : null;
  next();
}
app.use(loadUser);
const needUser = (req, res, next) =>
  req.user ? next() : res.status(401).json({ error: "Connectez-vous pour continuer." });
const isAdmin = (u) => Boolean(u && u.verified && ADMIN && u.email === ADMIN);
const needAdmin = (req, res, next) =>
  isAdmin(req.user) ? next() : res.status(403).json({ error: "Accès réservé." });

const emailOk = (e) => /^[^\s@]{1,64}@[^\s@]{1,190}\.[^\s@]{2,}$/.test(e) && e.length <= 254;

function profile(u) {
  const ent = store.entitlement(u);
  return {
    email: u.email, admin: isAdmin(u), verified: Boolean(u.verified),
    plan: { key: ent.key, name: ent.name, trial: ent.trial, until: ent.until, lifetime: Boolean(ent.lifetime) },
    used: store.used(u, ent), quota: ent.quota, tools: ent.tools,
  };
}

// ---------- Comptes ----------
app.post("/api/register", authLimit, (req, res) => {
  const email = String(req.body?.email || "").trim().toLowerCase();
  const pw = String(req.body?.password || "");
  if (!emailOk(email)) return res.status(400).json({ error: "Adresse email invalide." });
  if (pw.length < 8 || pw.length > 100) return res.status(400).json({ error: "Le mot de passe doit avoir au moins 8 caractères." });
  if (req.body?.accept !== true)
    return res.status(400).json({ error: "Vous devez accepter les conditions d'utilisation." });
  try {
    const id = store.createUser(email, hashPassword(pw));
    const u = store.userById(id);
    setCookie(res, signSession(u.id, u.sv));
    if (mailEnabled()) mail.verify(u.email, store.createVerify(u.id));
    else {
      // Sans SMTP, pas de vérification possible. En production, les comptes privilégiés
      // (admin, pass à vie) restent non vérifiés pour que personne ne puisse les usurper.
      const privileged = u.email === ADMIN || store.isLifetime(u.email);
      if (!privileged || process.env.NODE_ENV !== "production") store.setVerified(u.id);
      mail.welcome(u.email);
    }
    res.json(profile(store.userById(id)));
  } catch (e) {
    if (String(e.message).includes("UNIQUE")) return res.status(409).json({ error: "Cet email a déjà un compte. Connectez-vous." });
    console.error(e); res.status(500).json({ error: "Erreur serveur." });
  }
});
app.post("/api/login", authLimit, (req, res) => {
  const email = String(req.body?.email || "").trim().toLowerCase();
  const u = store.userByEmail(email);
  if (!u || !verifyPassword(String(req.body?.password || ""), u.pass))
    return res.status(401).json({ error: "Email ou mot de passe incorrect." });
  setCookie(res, signSession(u.id, u.sv));
  res.json(profile(u));
});
app.post("/api/logout", (_req, res) => { setCookie(res, ""); res.json({ ok: true }); });

// Mot de passe oublié : réponse identique que le compte existe ou non
app.post("/api/forgot", authLimit, (req, res) => {
  const u = store.userByEmail(String(req.body?.email || "").trim().toLowerCase());
  if (u) mail.reset(u.email, store.createReset(u.id));
  res.json({ ok: true });
});
// Confirmation de l'adresse email
app.post("/api/verify", authLimit, (req, res) => {
  if (!store.useVerify(String(req.body?.token || "")))
    return res.status(400).json({ error: "Lien invalide ou expiré. Connectez-vous pour en recevoir un nouveau." });
  res.json({ ok: true });
});
app.post("/api/resend-verification", makeLimiter(3), needUser, (req, res) => {
  if (!req.user.verified && mailEnabled()) mail.verify(req.user.email, store.createVerify(req.user.id));
  res.json({ ok: true });
});

app.post("/api/reset", authLimit, (req, res) => {
  const pw = String(req.body?.password || "");
  if (pw.length < 8 || pw.length > 100) return res.status(400).json({ error: "Le mot de passe doit avoir au moins 8 caractères." });
  const id = store.useReset(String(req.body?.token || ""), hashPassword(pw));
  if (!id) return res.status(400).json({ error: "Lien invalide ou expiré. Refaites une demande." });
  const u = store.userById(id);
  setCookie(res, signSession(u.id, u.sv));
  res.json(profile(u));
});
app.get("/api/me", (req, res) => res.json({ user: req.user ? profile(req.user) : null }));

app.get("/api/config", (_req, res) =>
  res.json({
    ai: Boolean(client), plans: PLANS,
    wave: process.env.WAVE_NUMBER || "", orange: process.env.ORANGE_NUMBER || "",
  }));

// ---------- IA ----------
const SYSTEM =
  "Tu es ViralBoost AI, un expert en marketing pour les petits commerçants et entrepreneurs " +
  "d'Afrique francophone. Tu écris en français simple, concret et vendeur, sans jargon. " +
  "Tu n'inventes jamais de prix, de promotions ni de caractéristiques que l'utilisateur n'a pas donnés.";
const clean = (v, n = 400) => String(v ?? "").trim().slice(0, n);
const PROMPTS = {
  ad: (f) =>
    `Crée 3 variantes de publicité pour ${clean(f.plateforme, 40)}.\nProduit : ${clean(f.produit)}\n` +
    `Client visé : ${clean(f.cible)}\nTon : ${clean(f.ton, 40)}\n` +
    `Pour chaque variante : une accroche courte, le texte (3 à 5 lignes) et un appel à l'action clair.`,
  social: (f) =>
    clean(f.plateforme, 20) === "TikTok"
      ? `Écris un script TikTok de 20 à 30 secondes.\nSujet : ${clean(f.sujet)}\nTon : ${clean(f.ton, 40)}\n` +
        `Donne : l'accroche des 3 premières secondes, les scènes à filmer, la phrase finale, 5 hashtags.`
      : `Écris une publication Instagram.\nSujet : ${clean(f.sujet)}\nTon : ${clean(f.ton, 40)}\n` +
        `Donne : la légende avec emojis, 8 hashtags, et une idée de photo ou vidéo à publier.`,
  product: (f) =>
    `Rédige une fiche produit.\nNom : ${clean(f.nom)}\nCaractéristiques : ${clean(f.details)}\nClient visé : ${clean(f.cible)}\n` +
    `Donne : un titre accrocheur, une description courte (2 phrases), une description complète, 4 points forts.`,
};
const NEEDS = { ad: "Démarrage", product: "Démarrage", social: "Croissance", assistant: "Pro" };

app.post("/api/generate", genLimit, needUser, async (req, res) => {
  if (!req.user.verified)
    return res.status(403).json({ error: "Confirmez d'abord votre email : un lien vous a été envoyé.", code: "unverified" });
  if (!client) return res.status(503).json({ error: "L'IA n'est pas encore activée sur ce serveur." });
  const { tool, fields, messages } = req.body || {};
  if (tool !== "assistant" && !PROMPTS[tool]) return res.status(400).json({ error: "Demande invalide." });

  const ent = store.entitlement(req.user);
  if (!ent.tools.includes(tool))
    return res.status(403).json({ error: `Cet outil est inclus à partir de l'offre ${NEEDS[tool]}.` });
  if (store.used(req.user, ent) >= ent.quota)
    return res.status(402).json({
      error: ent.trial ? "Vos 5 essais gratuits sont terminés. Choisissez une offre pour continuer."
                       : "Vous avez atteint la limite de ce mois pour votre offre.",
    });

  try {
    let chat;
    if (tool === "assistant") {
      if (!Array.isArray(messages) || !messages.length) return res.status(400).json({ error: "Demande invalide." });
      chat = messages.slice(-10).map((m) => ({
        role: m?.role === "assistant" ? "assistant" : "user", content: clean(m?.content, 1000),
      }));
    } else chat = [{ role: "user", content: PROMPTS[tool](fields || {}) }];

    const r = await client.chat.completions.create({
      model: MODEL, temperature: 0.8, max_tokens: 900,
      messages: [{ role: "system", content: SYSTEM }, ...chat],
    });
    store.addUsage(req.user.id, ent.trial);
    res.json({ text: r.choices[0]?.message?.content?.trim() || "", used: store.used(req.user, ent) });
  } catch (e) {
    console.error("OpenAI:", e.status || "", e.message);
    res.status(502).json({ error: "Le service IA ne répond pas. Réessayez dans un instant." });
  }
});

// ---------- Paiements (validation manuelle) ----------
app.post("/api/payments", payLimit, needUser, (req, res) => {
  if (!req.user.verified)
    return res.status(403).json({ error: "Confirmez d'abord votre email : un lien vous a été envoyé.", code: "unverified" });
  const { plan, provider } = req.body || {};
  const reference = String(req.body?.reference || "").trim().toUpperCase();
  if (!PLANS[plan] || !["wave", "orange"].includes(provider)) return res.status(400).json({ error: "Demande invalide." });
  if (!/^[A-Z0-9_-]{4,40}$/.test(reference))
    return res.status(400).json({ error: "Identifiant de transaction invalide (4 à 40 lettres ou chiffres)." });
  try {
    store.createPayment(req.user.id, plan, provider, reference);
    mail.paymentReceived(req.user.email, plan, provider, reference);
    mail.adminNewPayment(plan, req.user.email, provider, reference);
    res.json({ ok: true });
  } catch (e) {
    if (e.message === "TOO_MANY") return res.status(429).json({ error: "Vous avez déjà 3 paiements en attente de vérification." });
    if (String(e.message).includes("UNIQUE")) return res.status(409).json({ error: "Cet identifiant de transaction a déjà été déclaré." });
    console.error(e); res.status(500).json({ error: "Erreur serveur." });
  }
});
app.get("/api/payments", needUser, (req, res) => res.json({ payments: store.paymentsOf(req.user.id) }));

app.get("/api/admin/payments", needUser, needAdmin, (_req, res) => res.json({ payments: store.allPayments() }));
app.post("/api/admin/payments/:id", needUser, needAdmin, (req, res) => {
  const action = req.body?.action;
  if (!["approve", "reject"].includes(action)) return res.status(400).json({ error: "Action invalide." });
  try { mail.paymentDecision(store.decidePayment(Number(req.params.id), action === "approve")); res.json({ ok: true }); }
  catch (e) {
    const m = { NOT_FOUND: [404, "Paiement introuvable."], DONE: [409, "Ce paiement est déjà traité."] }[e.message];
    if (m) return res.status(m[0]).json({ error: m[1] });
    console.error(e); res.status(500).json({ error: "Erreur serveur." });
  }
});

app.use((err, _req, res, _next) => { console.error(err); res.status(400).json({ error: "Demande invalide." }); });

app.listen(process.env.PORT || 3000, () =>
  console.log(`ViralBoost AI prêt — IA ${client ? "activée" : "désactivée (clé manquante)"}`));

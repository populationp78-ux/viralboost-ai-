process.env.DB_PATH = ":memory:";
process.env.SESSION_SECRET = "test-secret";
process.env.LIFETIME_PRO_EMAILS = " VIP@x.co , autre@x.co ";
const assert = (await import("node:assert/strict")).default;
const { hashPassword, verifyPassword, signSession, readSession } = await import("./auth.js");
const s = await import("./store.js");
const { sendMail } = await import("./mail.js");

const h = hashPassword("motdepasse1");
assert(verifyPassword("motdepasse1", h)); assert(!verifyPassword("autre", h));
const t = signSession(7, 2);
assert.deepEqual(readSession(t), { id: 7, sv: 2 });
assert.equal(readSession(t.slice(0, -1) + (t.endsWith("0") ? "1" : "0")), null);
assert.equal(readSession("7.0.9999999999.abc"), null);
assert.equal(readSession("n'importe quoi"), null);

const id = s.createUser("a@b.co", h);
assert.throws(() => s.createUser("a@b.co", h), /UNIQUE/);
let u = s.userById(id), e = s.entitlement(u);
assert(e.trial && e.quota === 5 && !e.tools.includes("assistant"));
for (let i = 0; i < 5; i++) s.addUsage(id, true);
assert.equal(s.used(u, e), 5);

const p = s.createPayment(id, "growth", "wave", "TX1234");
assert.throws(() => s.createPayment(id, "growth", "wave", "TX1234"), /UNIQUE/);
const d = s.decidePayment(p, true);
assert(d.approved && d.email === "a@b.co" && d.plan === "growth" && d.until > Date.now());
assert.throws(() => s.decidePayment(p, true), /DONE/);
u = s.userById(id); e = s.entitlement(u);
assert(!e.trial && e.key === "growth" && e.quota === 200 && s.used(u, e) === 0);
const first = u.plan_until;
s.decidePayment(s.createPayment(id, "growth", "orange", "OM9999"), true);
assert(s.userById(id).plan_until - first === 30 * 86400000, "renouvellement cumulé");
const r = s.createPayment(id, "pro", "wave", "TX5555");
assert.equal(s.decidePayment(r, false).approved, false);
assert.equal(s.userById(id).plan, "growth");

// Confirmation email
let uu = s.userById(id);
assert.equal(uu.verified, 0);
assert.equal(s.useVerify("faux"), null);
assert.equal(s.useVerify(s.createVerify(id, -1000)), null, "jeton expiré refusé");
const vt = s.createVerify(id);
assert.equal(s.useVerify(vt), id);
assert.equal(s.userById(id).verified, 1);
assert.equal(s.useVerify(vt), null, "jeton à usage unique");
const id2 = s.createUser("c@d.co", h);
assert.equal(s.userById(id2).verified, 0);
s.useReset(s.createReset(id2), h);
assert.equal(s.userById(id2).verified, 1, "reset confirme aussi l'email");

// Mot de passe oublié
const newHash = hashPassword("nouveau-mdp1");
assert.equal(s.useReset("faux-jeton", newHash), null);
assert.equal(s.useReset(s.createReset(id, -1000), newHash), null, "jeton expiré refusé");
const tok = s.createReset(id);
assert.equal(s.useReset(tok, newHash), id);
assert.equal(s.useReset(tok, newHash), null, "jeton à usage unique");
assert(verifyPassword("nouveau-mdp1", s.userById(id).pass));
assert.equal(s.userById(id).sv, 1, "anciennes sessions invalidées");

// Pass à vie
const vip = s.createUser("vip@x.co", h);
assert(s.entitlement(s.userById(vip)).trial, "non confirmé : pas de pass");
s.setVerified(vip);
const ve = s.entitlement(s.userById(vip));
assert(!ve.trial && ve.key === "pro" && ve.lifetime && ve.until === 0 && ve.tools.includes("assistant"));
assert(s.isLifetime("autre@x.co") && !s.isLifetime("a@b.co"));

assert.equal(await sendMail("x@y.z", "Sujet", "Texte"), false); // sans SMTP : ne plante pas
console.log("TOUS LES TESTS PASSENT");

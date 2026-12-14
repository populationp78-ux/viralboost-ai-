import { PLANS } from "./plans.js";

const base = () => (process.env.BASE_URL || `http://localhost:${process.env.PORT || 3000}`).replace(/\/$/, "");
let transport;
async function getTransport() {
  if (transport !== undefined) return transport;
  if (!process.env.SMTP_HOST) return (transport = null);
  const { default: nodemailer } = await import("nodemailer");
  transport = nodemailer.createTransport({
    host: process.env.SMTP_HOST,
    port: Number(process.env.SMTP_PORT || 587),
    secure: process.env.SMTP_SECURE === "true",
    auth: process.env.SMTP_USER ? { user: process.env.SMTP_USER, pass: process.env.SMTP_PASS } : undefined,
  });
  return transport;
}

// Ne lève jamais d'erreur : un email raté ne doit pas bloquer l'utilisateur.
export async function sendMail(to, subject, text) {
  try {
    const t = await getTransport();
    if (!t) {
      const dev = process.env.NODE_ENV !== "production";
      console.log(`[email non envoyé : SMTP non configuré] À : ${to} | ${subject}` + (dev ? `\n${text}\n` : ""));
      return false;
    }
    await t.sendMail({ from: process.env.MAIL_FROM || process.env.SMTP_USER, to, subject, text });
    return true;
  } catch (e) {
    console.error("Email :", e.message);
    return false;
  }
}

export const mailEnabled = () => Boolean(process.env.SMTP_HOST);

const SIGN = "\n\nL'équipe ViralBoost AI";
const planName = (k) => PLANS[k]?.name || k;
const prov = (p) => (p === "wave" ? "Wave" : "Orange Money");
const day = (ms) => new Date(ms).toLocaleDateString("fr-FR");

export const mail = {
  verify: (to, token) =>
    sendMail(to, "Confirmez votre email — ViralBoost AI",
      `Bonjour,\n\nBienvenue sur ViralBoost AI ! Confirmez votre adresse email pour activer vos 5 essais gratuits :\n${base()}/?verify=${token}\n\nLe lien est valable 24 heures.${SIGN}`),
  welcome: (to) =>
    sendMail(to, "Bienvenue sur ViralBoost AI",
      `Bonjour,\n\nVotre compte est créé. Vous avez 5 essais gratuits pour générer vos premières publicités et publications.\n\nCommencez ici : ${base()}${SIGN}`),
  reset: (to, token) =>
    sendMail(to, "Réinitialisation de votre mot de passe",
      `Bonjour,\n\nPour choisir un nouveau mot de passe, ouvrez ce lien (valable 1 heure) :\n${base()}/?reset=${token}\n\nSi vous n'avez rien demandé, ignorez ce message : votre mot de passe reste inchangé.${SIGN}`),
  paymentReceived: (to, plan, provider, ref) =>
    sendMail(to, "Paiement bien reçu",
      `Bonjour,\n\nNous avons reçu votre déclaration de paiement (${prov(provider)}, référence ${ref}) pour l'offre ${planName(plan)}.\nNous la vérifions et activons votre offre très vite. Vous recevrez un email de confirmation.${SIGN}`),
  adminNewPayment: (plan, email, provider, ref) =>
    process.env.ADMIN_EMAIL
      ? sendMail(process.env.ADMIN_EMAIL, "Nouveau paiement à vérifier",
          `${email} déclare un paiement ${prov(provider)} pour l'offre ${planName(plan)}.\nRéférence : ${ref}\n\nValider ou refuser : ${base()}/admin.html`)
      : false,
  paymentDecision: (d) =>
    d.approved
      ? sendMail(d.email, "Votre offre est activée",
          `Bonjour,\n\nVotre paiement est validé : l'offre ${planName(d.plan)} est active jusqu'au ${day(d.until)}.\n\nBonne création : ${base()}${SIGN}`)
      : sendMail(d.email, "Paiement non validé",
          `Bonjour,\n\nNous n'avons pas pu valider votre paiement pour l'offre ${planName(d.plan)}. Vérifiez l'identifiant de transaction et redéclarez-le depuis le site, ou répondez à cet email pour que nous regardions ensemble.${SIGN}`),
};

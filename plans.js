// Taux fixe officiel : 1 € = 655,957 FCFA (montants arrondis à 10 FCFA)
export const PLANS = {
  start:  { name: "Démarrage", eur: 15, fcfa: 9840,  quota: 50,   tools: ["ad", "product"] },
  growth: { name: "Croissance", eur: 29, fcfa: 19020, quota: 200,  tools: ["ad", "product", "social"] },
  pro:    { name: "Pro",        eur: 49, fcfa: 32140, quota: 1000, tools: ["ad", "product", "social", "assistant"] },
};
export const TRIAL = { name: "Essai gratuit", quota: 5, tools: ["ad", "product", "social"] };
export const PERIOD_DAYS = 30;

const { onRequest } = require("firebase-functions/v2/https");
const { setGlobalOptions } = require("firebase-functions/v2");
const admin = require("firebase-admin");
const Stripe = require("stripe");
const XLSX = require("xlsx");


admin.initializeApp();
setGlobalOptions({ region: "europe-west9", maxInstances: 10 });

const PRICE_SOLO_99 = "price_1UKfKqEr1ODH6SbgVW5Bd3l7";
const PRICE_EXPERT_149 = "price_1UKfKoEr1ODH6SbgIQUQ5NvB";
const PRICE_CABINET_399 = "price_1UKfKkEr1ODH6SbgPTXwVivz";
const PRICE_EXTRA_COLLAB_129 = "price_1UKfKYEr1ODH6Sbgo3zbgWtZ";
const ALLOWED_ORIGIN = "https://compta.axe-dossier.fr";

function setCors(res, headers = "Content-Type, Authorization") {
  res.set("Access-Control-Allow-Origin", ALLOWED_ORIGIN);
  res.set("Access-Control-Allow-Methods", "POST, OPTIONS");
  res.set("Access-Control-Allow-Headers", headers);
}

exports.createCheckoutSession = onRequest(
  { secrets: ["STRIPE_SECRET_KEY"] },
  async (req, res) => {
    setCors(res);

    if (req.method === "OPTIONS") return res.status(204).send("");
    if (req.method !== "POST") return res.status(405).send("Method not allowed");

    try {
      const stripe = new Stripe(process.env.STRIPE_SECRET_KEY);
      const { uid, closureId, plan, email, purchaseFlow } = req.body || {};

      if (!uid || !plan || !email) {
        return res.status(400).json({ error: "Paramètres manquants." });
      }

      const allowedPlans = ["solo", "expert", "cabinet", "extra-collab"];
      if (!allowedPlans.includes(plan)) {
        return res.status(400).json({ error: "Plan invalide." });
      }

      if (plan === "solo" && !closureId) {
        return res.status(400).json({ error: "closureId manquant." });
      }

      const priceMap = {
        solo: PRICE_SOLO_99,
        expert: PRICE_EXPERT_149,
        cabinet: PRICE_CABINET_399,
        "extra-collab": PRICE_EXTRA_COLLAB_129,
      };

      const mode = plan === "solo" ? "payment" : "subscription";

      const userSnap = await admin.firestore().collection("users").doc(uid).get();
      const userData = userSnap.exists ? userSnap.data() || {} : {};
      const existingCustomerId = userData.stripeCustomerId || null;

      const session = await stripe.checkout.sessions.create({
        mode,
        payment_method_types: ["card"],
        customer: existingCustomerId || undefined,
        customer_email: existingCustomerId ? undefined : email,
        customer_creation: !existingCustomerId && plan === "solo" ? "always" : undefined,
        line_items: [{ price: priceMap[plan], quantity: 1 }],
        success_url:
          plan === "solo" && purchaseFlow === "new_closure"
            ? `${ALLOWED_ORIGIN}/nouvelle-cloture.html?paidClosureId=${encodeURIComponent(closureId || "")}`
            : `${ALLOWED_ORIGIN}/merci.html`,
        cancel_url:
          plan === "solo" && purchaseFlow === "new_closure"
            ? `${ALLOWED_ORIGIN}/tableau-de-bord.html?cancelSoloClosure=${encodeURIComponent(closureId || "")}`
            : plan === "solo"
              ? `${ALLOWED_ORIGIN}/cloture-resultat.html?id=${encodeURIComponent(closureId || "")}`
              : `${ALLOWED_ORIGIN}/tableau-de-bord.html`,
        metadata: {
          uid,
          closureId: closureId || "",
          plan,
          purchaseFlow: purchaseFlow || "",
        },
      });

      return res.json({ url: session.url });
    } catch (error) {
      console.error("createCheckoutSession error:", error);
      return res.status(500).json({ error: "Erreur création paiement Stripe." });
    }
  }
);

exports.stripeWebhook = onRequest(
  { secrets: ["STRIPE_SECRET_KEY", "STRIPE_WEBHOOK_SECRET"] },
  async (req, res) => {
    const stripe = new Stripe(process.env.STRIPE_SECRET_KEY);
    const sig = req.headers["stripe-signature"];

    let event;

    try {
      event = stripe.webhooks.constructEvent(
        req.rawBody,
        sig,
        process.env.STRIPE_WEBHOOK_SECRET
      );
    } catch (error) {
      console.error("Webhook signature error:", error.message);
      return res.status(400).send(`Webhook Error: ${error.message}`);
    }

    const db = admin.firestore();

    function planFromSubscription(subscription) {
      const items = subscription.items?.data || [];
      const priceIds = items.map(item => item.price?.id).filter(Boolean);

      if (priceIds.includes(PRICE_CABINET_399)) return "cabinet";
      if (priceIds.includes(PRICE_EXPERT_149)) return "expert";
      if (priceIds.includes(PRICE_EXTRA_COLLAB_129)) return "extra-collab";

      return "";
    }

async function findUserBySubscription(subscriptionId) {
  if (!subscriptionId) return null;

  let snap = await db
    .collection("users")
    .where("stripeSubscriptionId", "==", subscriptionId)
    .limit(1)
    .get();

  if (!snap.empty) return snap.docs[0];

  snap = await db
    .collection("users")
    .where("lastExtraCollabSubscriptionId", "==", subscriptionId)
    .limit(1)
    .get();

  if (!snap.empty) return snap.docs[0];

  return null;
}

    async function findUserByCustomer(customerId) {
      if (!customerId) return null;

      const snap = await db
        .collection("users")
        .where("stripeCustomerId", "==", customerId)
        .limit(1)
        .get();

      if (snap.empty) return null;
      return snap.docs[0];
    }

    try {
      switch (event.type) {
        case "checkout.session.completed": {
          const session = event.data.object;
          const uid = session.metadata?.uid;
          const closureId = session.metadata?.closureId;
          const plan = session.metadata?.plan;

          if (!uid || !plan) return res.status(400).send("Missing metadata");

          if (plan === "solo") {
            if (!closureId) return res.status(400).send("Missing closureId");

            await db.collection("users").doc(uid).collection("closures").doc(closureId).set(
              {
                paid: true,
                status: "paid",
                paidAt: admin.firestore.FieldValue.serverTimestamp(),
                stripeSessionId: session.id,
                paymentMode: "solo",
                plan: "solo",
              },
              { merge: true }
            );

            await db.collection("users").doc(uid).set(
              {
                active: true,
                plan: "solo",
                hasSoloPurchase: true,
                subscriptionActive: false,
                paymentStatus: "paid",
                cancelAtPeriodEnd: false,
                stripeCustomerId: session.customer || null,
                lastPaymentAt: admin.firestore.FieldValue.serverTimestamp(),
              },
              { merge: true }
            );
          }

          if (["expert", "cabinet", "extra-collab"].includes(plan)) {
            const userRef = db.collection("users").doc(uid);
            const userSnap = await userRef.get();
            const userData = userSnap.exists ? userSnap.data() || {} : {};

            const updateData = {
              active: true,
              paymentStatus: "paid",
              stripeCustomerId: session.customer || userData.stripeCustomerId || null,
              lastPaymentAt: admin.firestore.FieldValue.serverTimestamp(),
            };

            if (plan === "expert") {
              updateData.plan = "expert";
              updateData.subscriptionActive = true;
              updateData.stripeSubscriptionId = session.subscription || null;
            }

            if (plan === "cabinet") {
              updateData.plan = "cabinet";
              updateData.subscriptionActive = true;
              updateData.cabinetOwner = true;
              updateData.cabinetMember = false;
              updateData.role = "owner";
              updateData.stripeSubscriptionId = session.subscription || null;
              updateData["cabinetSetup.status"] = "active";
              updateData["cabinetSetup.includedLicenses"] = userData.cabinetSetup?.includedLicenses || 3;
            }

            if (plan === "extra-collab") {
  updateData.plan = "cabinet";
  updateData.subscriptionActive = true;
  updateData.active = true;
  updateData.cabinetOwner = true;
  updateData.extraCollabSubscriptionActive = true;
  updateData.cabinetExtraLicensesPaid = true;
  updateData.cabinetExtraLicenses = admin.firestore.FieldValue.increment(1);
  updateData.lastExtraCollabSubscriptionId = session.subscription || null;
}

            await userRef.set(updateData, { merge: true });
          }

          if(session.payment_status === "paid") {
            const marker=db.collection("marketingPayments").doc(session.id);
            const acquisition=db.collection("marketingAcquisitions").doc(uid);
            const client=db.collection("marketingPaidClients").doc(uid);
            await db.runTransaction(async tx=>{
              const [m,a,c]=await Promise.all([tx.get(marker),tx.get(acquisition),tx.get(client)]);
              if(m.exists)return;
              const {source="unknown",campaign="unknown",internal=false}=a.data()||{};
              const ref=db.collection("marketingStats").doc(`${internal?"internal__":""}${source}__${campaign}`.slice(0,220));
              const field={solo:"soloSales",expert:"expertSales",cabinet:"cabinetSales","extra-collab":"extraSales"}[plan];
              if(!field)return;
              const first=!c.exists && plan!=="extra-collab";
              tx.set(marker,{uid,plan});if(first)tx.set(client,{plan});
              tx.set(ref,{source,campaign,internal,[field]:admin.firestore.FieldValue.increment(1),...(first?{paidClients:admin.firestore.FieldValue.increment(1)}:{}),lastActivity:admin.firestore.FieldValue.serverTimestamp()},{merge:true});
            });
          }
          break;
        }

        case "customer.subscription.updated": {
  const subscription = event.data.object;
  const userDoc = await findUserBySubscription(subscription.id);

  if (!userDoc) {
    console.warn("No user found for subscription:", subscription.id);
    break;
  }

  const plan = planFromSubscription(subscription);
  const isActive = ["active", "trialing"].includes(subscription.status);
  const cancelAtPeriodEnd = subscription.cancel_at_period_end === true || !!subscription.cancel_at;
  const subscriptionEndsAt = subscription.cancel_at ? new Date(subscription.cancel_at * 1000) : null;
  const userData = userDoc.data() || {};

  const updatePayload = {
    paymentStatus: cancelAtPeriodEnd ? "cancel_at_period_end" : subscription.status,
    cancelAtPeriodEnd,
    subscriptionEndsAt,
    stripeCustomerId: subscription.customer || userData.stripeCustomerId || null,
    subscriptionUpdatedAt: admin.firestore.FieldValue.serverTimestamp(),
  };

  if (plan === "extra-collab") {
    updatePayload.plan = "cabinet";
    updatePayload.cabinetOwner = true;
    updatePayload.extraCollabSubscriptionActive = isActive;
    updatePayload.cabinetExtraLicensesPaid = isActive;
    updatePayload.lastExtraCollabSubscriptionId = subscription.id;
  } else {
    updatePayload.active = isActive;
    updatePayload.subscriptionActive = isActive;
    updatePayload.plan = plan || userData.plan || "";
    updatePayload.cabinetOwner = (plan || userData.plan) === "cabinet" ? true : userData.cabinetOwner || false;
    updatePayload.stripeSubscriptionId = subscription.id;
  }

  await userDoc.ref.set(updatePayload, { merge: true });

  break;
}

        case "customer.subscription.deleted": {
          const subscription = event.data.object;
          const userDoc = await findUserBySubscription(subscription.id);

          if (!userDoc) {
            console.warn("No user found for deleted subscription:", subscription.id);
            break;
          }

          const userData = userDoc.data() || {};
          const deletedPlan = planFromSubscription(subscription);

         if (deletedPlan === "extra-collab") {
  await userDoc.ref.set(
    {
      cabinetExtraLicenses: admin.firestore.FieldValue.increment(-1),
      extraCollabSubscriptionActive: false,
      cabinetExtraLicensesPaid: false,
      lastExtraCollabCanceledAt: admin.firestore.FieldValue.serverTimestamp(),
    },
    { merge: true }
  );
  break;
}

          const fallbackPlan = userData.hasSoloPurchase === true ? "solo" : "";

          await userDoc.ref.set(
            {
              active: fallbackPlan === "solo",
              subscriptionActive: false,
              paymentStatus: "canceled",
              plan: fallbackPlan,
              cabinetOwner: false,
              cancelAtPeriodEnd: false,
              subscriptionEndsAt: null,
              subscriptionCanceledAt: admin.firestore.FieldValue.serverTimestamp(),
            },
            { merge: true }
          );

          break;
        }

        case "invoice.payment_failed": {
          const invoice = event.data.object;
          const subscriptionId = invoice.subscription;
          const customerId = invoice.customer;

          let userDoc = await findUserBySubscription(subscriptionId);
          if (!userDoc) userDoc = await findUserByCustomer(customerId);

          if (!userDoc) {
            console.warn("No user found for failed invoice:", invoice.id);
            break;
          }

          await userDoc.ref.set(
            {
              active: false,
              subscriptionActive: false,
              paymentStatus: "failed",
              paymentFailedAt: admin.firestore.FieldValue.serverTimestamp(),
              lastFailedInvoiceId: invoice.id || "",
            },
            { merge: true }
          );

          break;
        }

        default:
          console.log("Unhandled Stripe event:", event.type);
      }

      return res.status(200).send("ok");
    } catch (error) {
      console.error("Webhook processing error:", error);
      return res.status(500).send("Webhook processing error");
    }
  }
);

function normalizeText(value) {
  return String(value || "")
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "");
}

function getRowText(row) {
  return normalizeText(Object.values(row || {}).join(" "));
}

function getLegalForm(closure = {}) {
  return String(
    closure.legalForm ||
    closure.formeJuridique ||
    closure.companyLegalForm ||
    closure.juridicalForm ||
    ""
  ).trim();
}

function isGroupementLegalForm(closure = {}) {
  const legalForm = normalizeText(getLegalForm(closure));
  return (
    legalForm === "gip" ||
    legalForm === "gie" ||
    legalForm.includes("groupement") ||
    legalForm.includes("groupement d'interet public") ||
    legalForm.includes("groupement d interet public")
  );
}

function normalizeAccountCode(value) {
  if (value === null || value === undefined || value === "") return "";

  let s = String(value)
    .trim()
    .replace(/\u00a0/g, "")
    .replace(/\s+/g, "")
    .replace(/^'+/, "");

  // Certains exports Excel restituent un compte numérique sous la forme 401000.0
  if (/^\d+[.,]0+$/.test(s)) s = s.replace(/[.,]0+$/, "");

  return s;
}

function getCompte(row) {
  return normalizeAccountCode(row?.Compte || row?.compte || row?.CompteNum || row?.compteNum || "");
}

function getLibelle(row) {
  return String(
    row?.["Libellé opération"] || row?.["Libelle operation"] ||
    row?.Libellé || row?.libelle || row?.Libelle ||
    row?.["Intitulé compte"] || row?.["Intitule compte"] ||
    row?.Intitulé || row?.intitule ||
    "ligne grand livre"
  ).trim();
}

function toNumber(value) {
  if (value === null || value === undefined || value === "") return 0;
  if (typeof value === "number") return value;

  let raw = String(value)
    .replace(/\u00a0/g, " ")
    .trim();

  if (!raw) return 0;

  raw = raw.replace(/\s/g, "");

  if (raw.includes(",") && raw.includes(".")) {
    raw = raw.replace(/\./g, "").replace(",", ".");
  } else if (raw.includes(",")) {
    raw = raw.replace(",", ".");
  }

  raw = raw.replace(/[^0-9.\-]/g, "");

  const n = Number(raw);
  return Number.isNaN(n) ? 0 : n;
}

function getAmount(row) {
  if (!row) return 0;

  const keys = Object.keys(row);

  const findKey = names => keys.find(k => {
    const nk = normalizeText(k);
    return names.some(name => nk === normalizeText(name) || nk.includes(normalizeText(name)));
  });

  const montantKey = findKey(["montant"]);
  if (montantKey) {
    const n = toNumber(row[montantKey]);
    if (n !== 0) return Math.abs(n);
  }

  const soldeKey = findKey(["solde"]);
  if (soldeKey) {
    const n = toNumber(row[soldeKey]);
    if (n !== 0) return Math.abs(n);
  }

  const debitKey = findKey(["debit", "débit"]);
  const creditKey = findKey(["credit", "crédit"]);

  const debit = debitKey ? toNumber(row[debitKey]) : 0;
  const credit = creditKey ? toNumber(row[creditKey]) : 0;

  if (debit || credit) return Math.abs(debit || credit);

  return 0;
}

// Montant d'un mouvement du grand livre : ne jamais utiliser la colonne Solde,
// qui est cumulative ligne après ligne dans certains logiciels (notamment Memsoft/Oxygène).
function getMovementAmount(row) {
  if (!row) return 0;
  const keys = Object.keys(row);
  const findKey = names => keys.find(k => {
    const nk = normalizeText(k);
    return names.some(name => nk === normalizeText(name));
  });

  const debitKey = findKey(["debit", "débit"]);
  const creditKey = findKey(["credit", "crédit"]);
  const debit = debitKey ? toNumber(row[debitKey]) : 0;
  const credit = creditKey ? toNumber(row[creditKey]) : 0;
  if (debit || credit) return Math.abs(debit - credit);

  const montantKey = findKey(["montant"]);
  if (montantKey) return Math.abs(toNumber(row[montantKey]));
  return 0;
}

// Solde de clôture d'une ligne de balance. On privilégie explicitement
// Solde Débit / Solde Crédit au lieu des à-nouveaux ou mouvements cumulés.
function getClosingBalanceAmount(row) {
  if (!row) return 0;
  const keys = Object.keys(row);
  const normalized = k => normalizeText(k).replace(/\s+/g, " ").trim();
  const debitKey = keys.find(k => {
    const nk = normalized(k);
    return nk.includes("solde") && nk.includes("debit");
  });
  const creditKey = keys.find(k => {
    const nk = normalized(k);
    return nk.includes("solde") && nk.includes("credit");
  });
  if (debitKey || creditKey) {
    const debit = debitKey ? toNumber(row[debitKey]) : 0;
    const credit = creditKey ? toNumber(row[creditKey]) : 0;
    return Math.abs(debit - credit);
  }
  return getAmount(row);
}

function accountStarts(row, prefixes) {
  const compte = getCompte(row);
  return prefixes.some(prefix => compte.startsWith(prefix));
}

function hasAccount(rows, prefixes) {
  return rows.some(row => accountStarts(row, prefixes));
}

function findBalanceRow(balanceRows, prefixes) {
  return balanceRows.find(row => accountStarts(row, prefixes));
}

function findFirstRowByPrefixes(rows, prefixes) {
  return rows.find(row => accountStarts(row, prefixes));
}

function findLedgerRowsByPrefixes(rows, prefixes) {
  return rows.filter(row => accountStarts(row, prefixes));
}

function uniqueRows(rows) {
  const seen = new Set();
  return rows.filter(row => {
    const key = [getCompte(row), getLibelle(row), getAmount(row)].join("|").toLowerCase();
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function amountByPrefixes(rows, prefixes) {
  return rows.filter(row => accountStarts(row, prefixes)).reduce((sum, row) => sum + (getAmount(row) || 0), 0);
}

function cleanEntryLabel(prefix, row) {
  const raw = getLibelle(row);
  let label = raw
    .replace(/\bfnp\b/gi, "")
    .replace(/\bcca\b/gi, "")
    .replace(/\bpca\b/gi, "")
    .replace(/\bfae\b/gi, "")
    .replace(/\bpar\b/gi, "")
    .replace(/\bcap\b/gi, "")
    .replace(/facture non parvenue/gi, "")
    .replace(/facture non recue/gi, "")
    .replace(/facture à établir/gi, "")
    .replace(/facture a etablir/gi, "")
    .replace(/produit à recevoir/gi, "")
    .replace(/produit a recevoir/gi, "")
    .replace(/charge à payer/gi, "")
    .replace(/charge a payer/gi, "")
    .replace(/charges à payer/gi, "")
    .replace(/charges a payer/gi, "")
    .replace(/dotation amortissement/gi, "")
    .replace(/dotation aux amortissements/gi, "")
    .replace(/extourne/gi, "")
    .replace(/période suivante/gi, "")
    .replace(/periode suivante/gi, "")
    .replace(/période 2023/gi, "")
    .replace(/periode 2023/gi, "")
    .replace(/sortie immobilisation/gi, "")
    .replace(/sortie immo/gi, "")
    .replace(/cession immobilisation/gi, "")
    .replace(/vente immobilisation/gi, "")
    .replace(/mise au rebut/gi, "")
    .replace(/valeur nette comptable/gi, "")
    .replace(/vnc/gi, "")
    .replace(/variation stock matières premières/gi, "")
    .replace(/variation stock matieres premieres/gi, "")
    .replace(/variation stock marchandises/gi, "")
    .replace(/production stockée travaux en cours/gi, "")
    .replace(/production stockee travaux en cours/gi, "")
    .replace(/production stockée produits finis/gi, "")
    .replace(/production stockee produits finis/gi, "")
    .replace(/\s+/g, " ")
    .replace(/^[-–—:\s]+/, "")
    .trim();

  if (!label) label = raw || "ligne grand livre";
  return `${prefix} - ${label}`;
}

function makeEntryFromRow(row, config) {
  const entry = {
    journal: config.journal || "OD",
    label: cleanEntryLabel(config.label, row),
    debit: normalizeAccountCode(config.debit),
    credit: normalizeAccountCode(config.credit),
    amount: config.amount !== undefined ? config.amount : (getAmount(row) || "À contrôler"),
    justification: config.justification,
    confidence: config.confidence || 0.9,
    source: config.source || "grandLivre",
    status: config.status || "Proposée",
  };

  if (config.details !== undefined) entry.details = config.details;
  return entry;
}

function normalizeAnalysisAccountDisplay(value, fallback = "—") {
  if (value === null || value === undefined || value === "") return fallback;

  const raw = String(value).trim();

  // Les libellés métier doivent rester lisibles.
  if (raw === "Compte à déterminer" || raw === "—") return raw;

  // Seuls les vrais numéros de compte sont normalisés.
  return normalizeAccountCode(raw);
}

function makeAnalysisEntry(config) {
  const entry = {
    journal: "ANALYSE",
    label: config.label,
    debit: normalizeAnalysisAccountDisplay(
      config.debit !== undefined ? config.debit : "Compte à déterminer",
      "Compte à déterminer"
    ),
    credit: normalizeAnalysisAccountDisplay(
      config.credit !== undefined ? config.credit : "—",
      "—"
    ),
    amount: config.amount !== undefined ? config.amount : "À contrôler",
    justification: config.justification,
    confidence: config.confidence || 0.75,
    source: config.source || "analyse",
    status: config.status || "À examiner",
  };

  if (config.details !== undefined) entry.details = config.details;
  return entry;
}

function dedupeEntries(entries) {
  const seen = new Set();
  return entries.filter(e => {
    const key = [e.journal || "OD", e.label || "", e.debit || "", e.credit || "", e.amount || ""].join("|").toLowerCase();
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function cleanFirestoreObject(value) {
  if (Array.isArray(value)) return value.map(item => cleanFirestoreObject(item));
  if (value && typeof value === "object") {
    const clean = {};
    Object.keys(value).forEach(key => {
      if (value[key] !== undefined) clean[key] = cleanFirestoreObject(value[key]);
    });
    return clean;
  }
  return value;
}

function getCell(row, names) {
  const keys = Object.keys(row || {});
  for (const key of keys) {
    const normalizedKey = normalizeText(key);
    if (names.some(name => normalizedKey.includes(normalizeText(name)))) return row[key];
  }
  return "";
}

function parseExcelDate(value) {
  if (!value) return null;
  if (value instanceof Date && !Number.isNaN(value.getTime())) return value;

  if (typeof value === "number") {
    const parsed = XLSX.SSF.parse_date_code(value);
    if (parsed) return new Date(parsed.y, parsed.m - 1, parsed.d);
  }

  const raw = String(value).trim();
  const fr = raw.match(/^(\d{2})\/(\d{2})\/(\d{4})$/);
  if (fr) return new Date(Number(fr[3]), Number(fr[2]) - 1, Number(fr[1]));

  const iso = new Date(raw);
  return Number.isNaN(iso.getTime()) ? null : iso;
}

function daysBetween(start, end) {
  const ms = end.getTime() - start.getTime();
  return Math.round(ms / (1000 * 60 * 60 * 24));
}

function findLoanIcne(empruntRows, closureEndDate) {
  const endDate = parseExcelDate(closureEndDate);
  if (!endDate || !empruntRows.length) return null;

  for (const row of empruntRows) {
    const start = parseExcelDate(getCell(row, ["date début période", "date debut periode", "début période", "debut periode"]));
    const due = parseExcelDate(getCell(row, ["date échéance", "date echeance", "échéance", "echeance"]));
    const interest = getAmount({ Montant: getCell(row, ["intérêts", "interets", "intérêt", "interet"]) });

    if (!start || !due || !interest) continue;

    if (start <= endDate && due >= endDate) {
      const periodDays = daysBetween(start, due);
      const elapsedDaysRaw = daysBetween(start, endDate) + 1;
      const elapsedDays = Math.min(elapsedDaysRaw, periodDays);
      if (periodDays <= 0 || elapsedDays <= 0) return null;

      const prorata = Math.min(elapsedDays / periodDays, 1);
      const icne = +(interest * prorata).toFixed(2);

      return {
        icne,
        interest,
        start,
        due,
        periodDays,
        elapsedDays,
        bank: getCell(row, ["banque"]) || "",
        reference: getCell(row, ["référence", "reference"]) || "",
        capitalRemaining: getAmount({ Montant: getCell(row, ["capital restant dû", "capital restant du"]) }),
      };
    }
  }

  return null;
}

function getAssetNameFromText(row) {
  const raw = getLibelle(row);
  const label = raw
    .replace(/cession immobilisation/gi, "")
    .replace(/vente immobilisation/gi, "")
    .replace(/sortie immobilisation/gi, "")
    .replace(/vnc sortie immobilisation/gi, "")
    .replace(/vnc/gi, "")
    .replace(/mise au rebut/gi, "")
    .replace(/^[-–—:\s]+/, "")
    .replace(/\s+/g, " ")
    .trim();
  return label || "immobilisation à identifier";
}

function findAssetRow(amortissementRows, assetName) {
  const needle = normalizeText(assetName);
  return amortissementRows.find(row => needle && getRowText(row).includes(needle));
}

function getAssetValue(row, keywords) {
  if (!row) return 0;
  for (const key of Object.keys(row)) {
    const nk = normalizeText(key);
    if (keywords.some(k => nk.includes(normalizeText(k)))) {
      const n = toNumber(row[key]);
      if (!Number.isNaN(n) && n !== 0) return Math.abs(n);
    }
  }
  return 0;
}

function detectPayrollRate(balanceRows, grandLivreRows) {
  const rows = [...balanceRows, ...grandLivreRows];
  const salaries = amountByPrefixes(rows, ["641"]);
  const socialCharges = amountByPrefixes(rows, ["645"]);
  if (!salaries || !socialCharges) return null;
  const rate = socialCharges / salaries;
  return rate > 0 && rate <= 1 ? rate : null;
}

function formatEuro(value) {
  if (typeof value !== "number") return value || "?";
  return `${value.toLocaleString("fr-FR", { minimumFractionDigits: 2, maximumFractionDigits: 2 })} €`;
}

function getUserContext(details, usefulInfo, keys = []) {
  const parts = [];

  keys.forEach(key => {
    if (details[key] && details[key].trim()) {
      parts.push(`Précision utilisateur (${key}) :\n${details[key].trim()}`);
    }
  });

  if (!parts.length) return "";

  return "\n\nInformations fournies par l'utilisateur :\n\n" + parts.join("\n\n");
}
function answerYes(answers, key) {
  return answers?.[key] === "yes" || answers?.[key] === true;
}

function isLeasingRow(row) {
  const compte = getCompte(row);
  const text = getRowText(row);
  return (
    compte.startsWith("612") ||
    text.includes("credit bail") ||
    text.includes("crédit bail") ||
    text.includes("leasing") ||
    text.includes("loyer vehicule") ||
    text.includes("loyer véhicule") ||
    text.includes("photocopieur") ||
    text.includes("location materiel") ||
    text.includes("location matériel")
  );
}

function detectPayroll(balanceRows, grandLivreRows, entries, controls, answers = {}, details = {}) {
  const allRows = [...balanceRows, ...grandLivreRows];
  const hasPayrollAccounts = hasAccount(allRows, ["421", "428", "431", "437", "438", "641", "645"]);
  if (!hasPayrollAccounts && answers.paie !== "yes") return;

  const payrollRows = uniqueRows(allRows.filter(row => {
    const compte = getCompte(row);
    const text = getRowText(row);
    return ["421","428","431","437","438","641","645"].some(p => compte.startsWith(p)) ||
      text.includes("paie") || text.includes("salaire") || text.includes("conges payes") ||
      text.includes("congés payés") || text.includes("urssaf");
  }));

  // Priorité à la balance : un solde 428/438 présent à la clôture est une écriture déjà comptabilisée,
  // pas une OD à recréer. Le grand livre n'est utilisé ici que pour le détail du contrôle.
  const amount428 = amountByPrefixes(balanceRows, ["428"]);
  const amount438 = amountByPrefixes(balanceRows, ["438"]);
  const salaries = amountByPrefixes(balanceRows, ["641"]) || amountByPrefixes(grandLivreRows, ["641"]);
  const socialCharges = amountByPrefixes(balanceRows, ["645"]) || amountByPrefixes(grandLivreRows, ["645"]);

  entries.push(makeAnalysisEntry({
    label: "Analyse paie / charges sociales",
    amount: (amount428 || 0) + (amount438 || 0) || "À contrôler",
    justification:
`Paie et charges sociales détectées.

Salaires / compte 641 : ${formatEuro(salaries)}
Charges sociales / compte 645 : ${formatEuro(socialCharges)}
Personnel - charges à payer / compte 428 : ${formatEuro(amount428)}
Organismes sociaux - charges à payer / compte 438 : ${formatEuro(amount438)}

${amount428 || amount438
  ? "Les comptes 428/438 sont déjà présents dans la balance de clôture : aucune OD 641/428 ou 645/438 supplémentaire n'est générée afin d'éviter un doublon."
  : "Aucun solde 428/438 exploitable n'est détecté dans la balance. Aucune OD automatique n'est générée sans détail de paie ou calcul de congés payés fiable."}

Contrôles : rapprocher journal de paie, DSN, provision de congés payés et charges sociales associées.`,
    confidence: 0.9,
    source: "balance/grandLivre",
    details: payrollRows.map(row => ({ compte: getCompte(row), libelle: getLibelle(row), amount: getAmount(row) || 0 })),
  }));

  controls.push({ type: "payroll_detected", label: "Paie et charges sociales détectées", level: "info" });
}

function detectSubventions(balanceRows, grandLivreRows, entries, controls, details = {}, usefulInfo = "") {
  const userContext = getUserContext(details, "", []);
  const allRows = [...balanceRows, ...grandLivreRows];
  if (!hasAccount(allRows, ["131", "139", "777"])) return;

  const subventionRows = uniqueRows(allRows.filter(row => accountStarts(row, ["131"])));
  const repriseRows = uniqueRows(allRows.filter(row => accountStarts(row, ["139"])));
  const quotePartRows = uniqueRows(allRows.filter(row => accountStarts(row, ["777"])));

  const subventionAmount = subventionRows.reduce((s, r) => s + getAmount(r), 0);
  const repriseAmount = repriseRows.reduce((s, r) => s + getAmount(r), 0);
  const quotePartAmount = quotePartRows.reduce((s, r) => s + getAmount(r), 0);
  const diff = Math.abs((repriseAmount || 0) - (quotePartAmount || 0));

  let statusText = "Subvention d'investissement détectée.";
  let recommendation = "Vérifier le plan de reprise de la subvention et la cohérence avec l'amortissement de l'immobilisation financée.";
  let retainedAmount = quotePartAmount || repriseAmount || "À calculer";
  let confidence = 0.75;

  if (repriseAmount && quotePartAmount && diff <= 1) {
    statusText = "Quote-part de subvention déjà comptabilisée et cohérente.";
    recommendation = "Aucune écriture automatique supplémentaire n'est proposée. Contrôler uniquement le plan de reprise et l'annexe si nécessaire.";
    confidence = 0.9;
  } else if (repriseAmount && !quotePartAmount) {
    statusText = "Compte 139 détecté sans compte 777 correspondant.";
    recommendation = "Une quote-part au résultat semble à compléter : écriture proposée 139 / 777.";
    entries.push({
      journal: "OD",
      label: "Quote-part subvention à virer au résultat",
      debit: "139000",
      credit: "777000",
      amount: repriseAmount,
      justification: `Compte 139 détecté sans compte 777 correspondant. Proposition de comptabilisation de la quote-part de subvention au résultat.${userContext}`,
      confidence: 0.75,
      source: "analyse",
      status: "À valider",
    });
  } else if (!repriseAmount && quotePartAmount) {
    statusText = "Compte 777 détecté sans reprise 139 correspondante.";
    recommendation = "Une reprise de subvention doit être rapprochée du compte 139. Écriture proposée 139 / 777 à valider avec le plan de reprise.";
    entries.push({
      journal: "OD",
      label: "Reprise subvention à rapprocher du 777",
      debit: "139000",
      credit: "777000",
      amount: quotePartAmount,
      justification: `Compte 777 détecté sans compte 139 correspondant. Proposition à valider avec le plan de reprise de la subvention.${userContext}`,
      confidence: 0.7,
      source: "analyse",
      status: "À valider",
    });
  } else if (subventionAmount && !repriseAmount && !quotePartAmount) {
    statusText = "Subvention inscrite en 131 sans quote-part détectée.";
    recommendation = "Aucune écriture chiffrée fiable ne peut être générée sans plan de reprise. Calculer la quote-part selon le rythme d'amortissement du bien financé.";
    confidence = 0.6;
  } else if (repriseAmount && quotePartAmount && diff > 1) {
    statusText = "Écart détecté entre 139 et 777.";
    recommendation = `Écart à contrôler : ${formatEuro(diff)}. Vérifier le plan de reprise et les mouvements comptabilisés.`;
    retainedAmount = Math.max(repriseAmount, quotePartAmount);
    confidence = 0.65;
  }

  entries.push(makeAnalysisEntry({
    label: "Analyse subvention d'investissement",
    amount: retainedAmount,
    justification:
`Subvention d'investissement détectée.

Compte 131 - Subvention d'investissement : ${formatEuro(subventionAmount)}
Compte 139 - Subvention inscrite au résultat : ${formatEuro(repriseAmount)}
Compte 777 - Quote-part virée au résultat : ${formatEuro(quotePartAmount)}

Diagnostic : ${statusText}

Recommandation : ${recommendation}${userContext}`,
    confidence,
    source: "balance/grandLivre",
    details: [
      ...subventionRows.map(r => ({ compte: getCompte(r), libelle: getLibelle(r), amount: getAmount(r) })),
      ...repriseRows.map(r => ({ compte: getCompte(r), libelle: getLibelle(r), amount: getAmount(r) })),
      ...quotePartRows.map(r => ({ compte: getCompte(r), libelle: getLibelle(r), amount: getAmount(r) })),
    ],
  }));

  controls.push({ type: "subvention_detected", label: "Subvention d'investissement détectée", level: "info" });
}

function detectLeasing(balanceRows, grandLivreRows, entries, controls, details = {}, usefulInfo = "") {
  const userContext = getUserContext(details, "", ["immo", "cca"]);
  const allRows = [...balanceRows, ...grandLivreRows];

  const leasingRows = uniqueRows(allRows.filter(row => {
    const compte = getCompte(row);
    const text = getRowText(row);

 const leasingKeyword =
    text.includes("credit bail") ||
    text.includes("crédit bail") ||
    text.includes("leasing") ||
    text.includes("loyer vehicule") ||
    text.includes("loyer véhicule") ||
    text.includes("photocopieur") ||
    text.includes("location materiel") ||
    text.includes("location matériel") ||
    text.includes("levee option") ||
    text.includes("levée option") ||
    text.includes("rachat option");

     return leasingKeyword && (
    compte.startsWith("612") ||
    compte.startsWith("486") ||
    compte.startsWith("408") ||
    compte.startsWith("218") ||
    compte.startsWith("404")
  );
}));
   

  if (!leasingRows.length) return;

  const leasingDetails = [];

  leasingRows.forEach(row => {
    const compte = getCompte(row);
    const text = getRowText(row);
    const amount = getAmount(row) || "À contrôler";
    let caseLabel = "Loyer de crédit-bail / leasing constaté en charge";
    let recommendation = "Aucune écriture de clôture automatique n'est proposée si le loyer concerne uniquement l'exercice. Contrôler le contrat, la période couverte et l'annexe.";

    const hasCca = compte.startsWith("486") || text.includes("cca") || text.includes("charge constatee") || text.includes("periode suivante");
    const hasFnp = compte.startsWith("408") || text.includes("fnp") || text.includes("facture non parvenue") || text.includes("loyer non facture");
    const hasOption = text.includes("levee option") || text.includes("levée option") || text.includes("rachat option") || text.includes("option achat");

    if (hasCca) {
      caseLabel = "Crédit-bail avec charge constatée d'avance";
      recommendation = "Écriture proposée : débit 486 / crédit 612 pour la part de loyer concernant l'exercice suivant.";
      entries.push(makeEntryFromRow(row, {
        label: "CCA crédit-bail",
        debit: "486000",
        credit: "612000",
        justification: `Loyer de crédit-bail couvrant une période postérieure à la clôture : charge constatée d'avance à comptabiliser.${userContext}`,
        confidence: 0.85,
      }));
    } else if (hasFnp) {
      caseLabel = "Crédit-bail avec facture non parvenue";
      recommendation = "Écriture proposée : débit 612 / crédit 408 pour rattacher le loyer à l'exercice.";
      entries.push(makeEntryFromRow(row, {
        label: "FNP crédit-bail",
        debit: "612000",
        credit: "408100",
        justification: `Loyer de crédit-bail relatif à l'exercice, mais facture non parvenue : charge à rattacher à la clôture.${userContext}`,
        confidence: 0.85,
      }));
    } else if (hasOption) {
      caseLabel = "Levée d'option de crédit-bail";
      recommendation = "Écriture proposée : débit 218 / crédit 404 pour immobiliser le bien acquis à la levée d'option.";
      entries.push(makeEntryFromRow(row, {
        label: "Levée option crédit-bail",
        debit: "218000",
        credit: "404000",
        justification: `Levée d'option détectée : le bien doit être immobilisé au prix de rachat, sous réserve du justificatif.${userContext}`,
        confidence: 0.8,
      }));
    }

    leasingDetails.push({ compte, libelle: getLibelle(row), amount, caseLabel, recommendation });
  });

  entries.push(makeAnalysisEntry({
    label: "Analyse crédit-bail / leasing",
    amount: leasingDetails.reduce((s, d) => s + (typeof d.amount === "number" ? d.amount : 0), 0) || "À contrôler",
    justification:
`Crédit-bail / leasing détecté.

Diagnostic automatisé :
${leasingDetails.map(d => `- ${d.compte || "?"} | ${d.libelle} | ${formatEuro(d.amount)} | ${d.caseLabel}`).join("\n")}

Règles appliquées :
- loyer simple en 612 : aucune écriture de clôture si la période est correctement rattachée ;
- CCA : débit 486 / crédit 612 ;
- FNP : débit 612 / crédit 408 ;
- levée d'option : débit 218 / crédit 404.

Contrôler le contrat, la période couverte, l'option d'achat et les informations à mentionner en annexe.${userContext}`,
    confidence: 0.8,
    source: "balance/grandLivre",
    details: leasingDetails,
  }));

  controls.push({ type: "leasing_detected", label: "Crédit-bail ou leasing détecté", level: "info" });
}

function detectExchangeDifferences(balanceRows, grandLivreRows, entries, controls, details = {}, usefulInfo = "") {
  const userContext = "";
  const allRows = [...balanceRows, ...grandLivreRows];
  if (!hasAccount(allRows, ["476", "477", "666", "766"])) return;

  const rows476 = uniqueRows(allRows.filter(row => accountStarts(row, ["476"])));
  const rows477 = uniqueRows(allRows.filter(row => accountStarts(row, ["477"])));
  const rows666 = uniqueRows(allRows.filter(row => accountStarts(row, ["666"])));
  const rows766 = uniqueRows(allRows.filter(row => accountStarts(row, ["766"])));

  const amount476 = rows476.reduce((s, r) => s + getAmount(r), 0);
  const amount477 = rows477.reduce((s, r) => s + getAmount(r), 0);
  const amount666 = rows666.reduce((s, r) => s + getAmount(r), 0);
  const amount766 = rows766.reduce((s, r) => s + getAmount(r), 0);

  const hasProvisionExchangeLoss = hasAccount(allRows, ["1515", "6865"]);

  if (amount476 && !hasProvisionExchangeLoss) {
    entries.push({
      journal: "OD",
      label: "Provision pour perte de change latente",
      debit: "686500",
      credit: "151500",
      amount: amount476,
      justification: `Différence de conversion actif détectée en 476 : une provision pour perte de change latente doit être contrôlée et éventuellement comptabilisée.${userContext}`,
      confidence: 0.75,
      source: "analyse",
      status: "À valider",
    });
  }

  entries.push(makeAnalysisEntry({
    label: "Analyse écarts de change",
    amount: (amount476 || 0) + (amount477 || 0) + (amount666 || 0) + (amount766 || 0) || "À contrôler",
    justification:
`Écarts de change détectés.

Compte 476 - Différences de conversion actif : ${formatEuro(amount476)}
Compte 477 - Différences de conversion passif : ${formatEuro(amount477)}
Compte 666 - Pertes de change réalisées : ${formatEuro(amount666)}
Compte 766 - Gains de change réalisés : ${formatEuro(amount766)}

Analyse :
${amount476 ? "- Perte latente détectée : provision 6865 / 1515 à contrôler si elle n'est pas déjà comptabilisée.\n" : ""}${amount477 ? "- Gain latent détecté : en principe pas de produit à constater, contrôle de l'extourne N+1.\n" : ""}${amount666 || amount766 ? "- Écart de change réalisé détecté : contrôler le rattachement et les justificatifs bancaires/fournisseurs/clients.\n" : ""}
Axe Compta IA propose uniquement les écritures nécessaires lorsque l'information est suffisamment exploitable.${userContext}`,
    confidence: amount476 || amount477 ? 0.8 : 0.75,
    source: "balance/grandLivre",
    details: [
      ...rows476.map(r => ({ compte: getCompte(r), libelle: getLibelle(r), amount: getAmount(r) })),
      ...rows477.map(r => ({ compte: getCompte(r), libelle: getLibelle(r), amount: getAmount(r) })),
      ...rows666.map(r => ({ compte: getCompte(r), libelle: getLibelle(r), amount: getAmount(r) })),
      ...rows766.map(r => ({ compte: getCompte(r), libelle: getLibelle(r), amount: getAmount(r) })),
    ],
  }));

  controls.push({ type: "exchange_difference_detected", label: "Écart de change détecté", level: amount476 ? "warning" : "info" });
}

function detectAccountingEntries(balanceRows, grandLivreRows, amortissementRows = [], empruntRows = [], closure = {}) {
  const entries = [];
  const controls = [];
  const anomalies = [];
  const answers = closure.answers || {};
  const details = closure.details || {};
  const usefulInfo = closure.notes || "";
  const userContext = "";
  const activity = normalizeText(closure.activity || closure.activite || "");
  const legalForm = getLegalForm(closure);
  const isGroupement = isGroupementLegalForm(closure);
  const allRows = [...balanceRows, ...grandLivreRows];

  const hasAcc = prefixes => hasAccount(allRows, prefixes);
  const getBalanceAmount = prefixes => {
    const row = findBalanceRow(balanceRows, prefixes);
    return row ? getAmount(row) : 0;
  };

  if (hasAcc(["21", "28"])) controls.push({ type: "immobilisation_detected", label: "Immobilisation ou amortissement détecté", level: "info" });
  if (hasAcc(["164", "661"])) controls.push({ type: "loan_detected", label: "Emprunt ou intérêts détectés", level: "info" });
  if (hasAcc(["706", "707"])) controls.push({ type: "revenue_detected", label: "Chiffre d'affaires détecté", level: "info" });

  // CUT-OFF : FNP / CCA / PCA / FAE / PAR / CAP
  // Toujours informer le client sur les 6 cycles de cut-off.
  // Une OD n'est proposée que si la contrepartie est identifiée de façon univoque.
  // Aucun compte de charge/produit n'est inventé.
  const cutoffConfigs = [
    { key: "FNP", reg: ["408"], counterpart: ["6"], debitReg: false, label: "Factures non parvenues" },
    { key: "CCA", reg: ["486"], counterpart: ["6"], debitReg: true, label: "Charges constatées d'avance" },
    { key: "PCA", reg: ["487"], counterpart: ["7"], debitReg: false, label: "Produits constatés d'avance" },
    { key: "FAE", reg: ["4181"], counterpart: ["7"], debitReg: true, label: "Factures à établir" },
    { key: "PAR", reg: ["4187", "4687"], counterpart: ["7"], debitReg: true, label: "Produits à recevoir" },
    { key: "CAP", reg: ["448", "4686"], counterpart: ["6"], debitReg: false, label: "Charges à payer" },
  ];

  const rowMeta = row => ({
    date: String(getCell(row, ["date", "ecrituredate", "écriture date"]) || "").trim(),
    journal: String(getCell(row, ["journal", "journalcode", "code journal"]) || "").trim(),
    piece: String(getCell(row, ["piece", "pièce", "pieceref", "reference piece", "référence pièce"]) || "").trim(),
  });

  const sameOperation = (a, b) => {
    const ma = rowMeta(a), mb = rowMeta(b);
    if (ma.piece && mb.piece && ma.piece === mb.piece) return true;
    if (ma.date && mb.date && ma.date === mb.date && ma.journal && mb.journal && ma.journal === mb.journal) return true;
    return false;
  };

  const findExplicitCounterpart = (regRow, prefixes) => {
    const amount = getAmount(regRow);
    if (!amount) return null;

    const candidates = grandLivreRows.filter(r => {
      if (r === regRow) return false;
      const c = getCompte(r);
      if (!prefixes.some(p => c.startsWith(p))) return false;
      if (Math.abs((getAmount(r) || 0) - amount) > 0.01) return false;
      return sameOperation(regRow, r);
    });

    return candidates.length === 1 ? candidates[0] : null;
  };

  const sumRows = rows => rows.reduce((sum, row) => sum + (getAmount(row) || 0), 0);

  cutoffConfigs.forEach(cfg => {
    let regRows = grandLivreRows.filter(row => cfg.reg.some(p => getCompte(row).startsWith(p)));
    let balanceRegRows = balanceRows.filter(row => cfg.reg.some(p => getCompte(row).startsWith(p)));

    if (cfg.key === "FNP") {
      regRows = regRows.filter(row => !isLeasingRow(row));
    }

    if (cfg.key === "CAP") {
      regRows = regRows.filter(row => {
        const c = getCompte(row);
        return !c.startsWith("428") && !c.startsWith("438");
      });
      balanceRegRows = balanceRegRows.filter(row => {
        const c = getCompte(row);
        return !c.startsWith("428") && !c.startsWith("438");
      });
    }

    const detected = regRows.length > 0 || balanceRegRows.length > 0;

    // Le montant de clôture provient en priorité de la balance.
    // Cela évite de cumuler tous les mouvements historiques du grand livre.
    const balanceAmount = sumRows(balanceRegRows);
    const ledgerAmount = sumRows(uniqueRows(regRows));
    const detectedAmount = balanceAmount || ledgerAmount || 0;

    const detailsRows = [];
    let proposed = 0;

    regRows.forEach(regRow => {
      const counterpart = findExplicitCounterpart(regRow, cfg.counterpart);
      const regAccount = getCompte(regRow);
      const amount = getAmount(regRow) || "À contrôler";

      if (counterpart) {
        const counterpartAccount = getCompte(counterpart);
        const debit = cfg.debitReg ? regAccount : counterpartAccount;
        const credit = cfg.debitReg ? counterpartAccount : regAccount;

        entries.push({
          journal: "OD",
          label: cfg.key,
          debit,
          credit,
          amount,
          justification: `${cfg.label} : compte de régularisation ${regAccount} et contrepartie ${counterpartAccount} rapprochés sur la même opération. Vérifier le justificatif avant comptabilisation définitive.`,
          confidence: 0.9,
          source: "grandLivre",
          status: "Proposée",
        });

        proposed += 1;
      }

      detailsRows.push({
        compte: regAccount,
        libelle: getLibelle(regRow),
        amount,
        contrepartie: counterpart ? getCompte(counterpart) : "Compte à déterminer",
      });
    });

    if (!regRows.length && balanceRegRows.length) {
      balanceRegRows.forEach(row => detailsRows.push({
        compte: getCompte(row),
        libelle: getLibelle(row),
        amount: getAmount(row) || "À contrôler",
        contrepartie: "Compte à déterminer",
      }));
    }

    if (!detected) {
      entries.push(makeAnalysisEntry({
        label: `Analyse ${cfg.key}`,
        debit: "—",
        credit: "—",
        amount: 0,
        justification: `Aucune ${cfg.label.toLowerCase()} détectée dans la balance ou le grand livre pour cet exercice.`,
        confidence: 0.9,
        source: "balance/grandLivre",
        status: "À examiner",
        details: [],
      }));

      controls.push({
        type: `${cfg.key.toLowerCase()}_not_detected`,
        label: `${cfg.label} : aucune détectée`,
        level: "info",
      });

      return;
    }

    const regAccounts = [...new Set(
      [...regRows, ...balanceRegRows].map(getCompte).filter(Boolean)
    )];

    let analysisDebit = "Compte à déterminer";
    let analysisCredit = "Compte à déterminer";

    if (regAccounts.length === 1) {
      if (cfg.debitReg) {
        analysisDebit = regAccounts[0];
        analysisCredit = "Compte à déterminer";
      } else {
        analysisDebit = "Compte à déterminer";
        analysisCredit = regAccounts[0];
      }
    }

    entries.push(makeAnalysisEntry({
      label: `Analyse ${cfg.key}`,
      debit: analysisDebit,
      credit: analysisCredit,
      amount: detectedAmount || "À contrôler",
      justification:
        `${cfg.label} détectée(s) pour ${formatEuro(detectedAmount)}. ` +
        `${proposed
          ? `${proposed} OD proposée(s) car la contrepartie a été identifiée de façon univoque dans le grand livre.`
          : "Aucune OD automatique : la contrepartie comptable reste à vérifier."}` +
        `\n\nContrôler le justificatif, la période de rattachement et le compte de contrepartie avant comptabilisation définitive.`,
      confidence: proposed ? 0.85 : 0.75,
      source: "balance/grandLivre",
      status: "À examiner",
      details: detailsRows,
    }));

    controls.push({
      type: `${cfg.key.toLowerCase()}_detected`,
      label: `${cfg.label} détectée(s)`,
      level: proposed ? "info" : "warning",
    });
  });

  // Stocks
  if (answers.stocks === "yes") {
    const stockConfigs = [
      { prefixes: ["6031"], label: "Variation stock matières premières", debit: "310000", credit: "603100" },
      { prefixes: ["6037"], label: "Variation stock marchandises", debit: "370000", credit: "603700" },
      { prefixes: ["7133"], label: "Production stockée travaux en cours", debit: "330000", credit: "713300" },
      { prefixes: ["7135"], label: "Production stockée produits finis", debit: "350000", credit: "713500" },
    ];

    let stockFound = false;
    stockConfigs.forEach(config => {
      grandLivreRows.filter(row => config.prefixes.some(prefix => getCompte(row).startsWith(prefix))).forEach(row => {
        stockFound = true;
        entries.push({ journal: "OD", label: cleanEntryLabel(config.label, row), debit: config.debit, credit: config.credit, amount: getAmount(row) || "À contrôler", justification: `Variation de stock détectée dans le grand livre.${userContext}`, confidence: 0.9, source: "grandLivre", status: "À valider" });
      });
    });

    if (!stockFound) anomalies.push({ type: "stock_not_found", label: "Stock déclaré mais aucune variation de stock exploitable détectée", level: "warning" });
  }

  // Amortissements
  // Page Résultat = uniquement ce qui nécessite encore une action du client.
  // Les dotations déjà comptabilisées et cohérentes avec le tableau servent au rapprochement
  // en arrière-plan mais ne sont pas affichées comme OD ni comme analyse à traiter.
  if ((hasAcc(["281", "681"]) || amortissementRows.length) && answers.immo === "yes") {
    // Ne surtout pas dédupliquer les mouvements 681 du grand livre :
    // plusieurs dotations mensuelles peuvent avoir le même compte, le même libellé
    // et le même montant. uniqueRows() supprimerait alors des écritures réelles.
    const glAmortRows = grandLivreRows.filter(row => {
      const compte = getCompte(row);
      const text = getRowText(row);
      return compte.startsWith("6811") || text.includes("dotation amortissement") || text.includes("dotation aux amortissements");
    });

    const glAmortAmount = glAmortRows.reduce((sum, row) => sum + (getMovementAmount(row) || 0), 0);

    const amortTableDetails = amortissementRows.map(row => {
      const annual = getAssetValue(row, [
        "dotation exercice", "dotation de l'exercice", "dotation annuelle", "annuite", "annuité",
        "amortissement exercice", "amortissement de l'exercice", "amortissement 2013"
      ]);
      return {
        compte: normalizeAccountCode(getCell(row, ["compte amortissement", "compte d'amortissement", "compte 28"])) || "—",
        libelle: String(getCell(row, ["designation", "désignation", "libelle", "libellé", "immobilisation"]) || getLibelle(row) || "Immobilisation"),
        amount: annual || 0,
      };
    }).filter(d => d.amount);

    const tableAmortAmount = amortTableDetails.reduce((sum, d) => sum + d.amount, 0);
    const rawDifference = tableAmortAmount ? +(tableAmortAmount - glAmortAmount).toFixed(2) : 0;

    if (tableAmortAmount && Math.abs(rawDifference) <= 0.01) {
      // Contrôle satisfait : rien à passer, donc rien à afficher dans Résultat.
      controls.push({
        type: "amortisation_reconciled",
        label: "Amortissements rapprochés : aucune OD complémentaire",
        level: "info",
      });
    } else if (tableAmortAmount && rawDifference > 0.01) {
      // Un écart entre le tableau d'immobilisations et des dotations 681 déjà comptabilisées
      // n'est pas, à lui seul, la preuve qu'une OD complémentaire doit être passée.
      // Le tableau peut notamment contenir une composante fiscale/dérogatoire ou un périmètre
      // différent. On n'invente donc pas une OD à partir du seul écart.
      if (glAmortAmount > 0.01) {
        entries.push(makeAnalysisEntry({
          label: "Analyse amortissements - rapprochement à contrôler",
          amount: glAmortAmount,
          justification: `Dotations 681 comptabilisées dans le FEC / grand livre : ${formatEuro(glAmortAmount)}. Montant exploitable issu du tableau d'immobilisations : ${formatEuro(tableAmortAmount)}. Écart de rapprochement : ${formatEuro(rawDifference)}. Cet écart ne constitue pas automatiquement une dotation manquante : contrôler le périmètre du tableau (économique, fiscal/dérogatoire, cessions et acquisitions) avant toute écriture complémentaire. Aucune OD automatique n'est générée.`,
          confidence: 0.9,
          source: "tableau amortissements/grandLivre",
          status: "À examiner",
          details: amortTableDetails,
        }));
        controls.push({ type: "amortisation_difference", label: "Écart d'amortissement à rapprocher", level: "warning" });
      } else {
        // Si aucune dotation 681 n'est comptabilisée alors que le tableau fournit une dotation
        // explicite de l'exercice, le montant complet peut réellement correspondre à une OD manquante.
        entries.push({
          journal: "OD",
          label: "Dotation amortissement à comptabiliser",
          debit: "681120",
          credit: "Compte à déterminer",
          amount: tableAmortAmount,
          justification: `Aucune dotation 681 n'est détectée dans le FEC / grand livre alors que le tableau d'immobilisations fait ressortir ${formatEuro(tableAmortAmount)} de dotation de l'exercice. Ventiler le crédit sur le ou les comptes 28 correspondants à partir du tableau avant validation.`,
          confidence: 0.8,
          source: "tableau amortissements/grandLivre",
          status: "Proposée",
          details: amortTableDetails,
        });
        controls.push({ type: "amortisation_missing", label: "Dotation d'amortissement absente du grand livre", level: "warning" });
      }
    } else if (tableAmortAmount && rawDifference < -0.01) {
      // Une sur-dotations apparente ne doit jamais produire automatiquement une OD inverse.
      entries.push(makeAnalysisEntry({
        label: "Analyse amortissements - écart à contrôler",
        amount: Math.abs(rawDifference),
        justification: `Dotations 681 comptabilisées : ${formatEuro(glAmortAmount)}. Dotation issue du tableau : ${formatEuro(tableAmortAmount)}. Le grand livre dépasse le tableau de ${formatEuro(Math.abs(rawDifference))}. Aucune OD inverse n'est générée automatiquement : contrôler les écritures et le tableau d'immobilisations.`,
        confidence: 0.8,
        source: "tableau amortissements/grandLivre",
        details: amortTableDetails,
      }));
      controls.push({ type: "amortisation_excess", label: "Écart d'amortissement à contrôler", level: "warning" });
    } else {
      // Tableau absent ou inexploitable : les 681 existants ne sont pas reproposés,
      // mais le contrôle reste une action à mener.
      entries.push(makeAnalysisEntry({
        label: "Analyse amortissements",
        amount: glAmortAmount || "À contrôler",
        justification: `Dotations 681 déjà comptabilisées : ${formatEuro(glAmortAmount)}. Le tableau d'amortissement est présent mais ne fournit pas de colonne explicite de dotation de l'exercice exploitable, ou cette information est absente. Aucune OD existante n'est reproposée. Fournir ou contrôler le tableau d'immobilisations pour déterminer s'il reste une écriture à passer.`,
        confidence: 0.7,
        source: "grandLivre",
        details: glAmortRows.map(row => ({ compte: getCompte(row), libelle: getLibelle(row), amount: getMovementAmount(row) || 0 })),
      }));
      controls.push({ type: "amortisation_table_missing", label: "Tableau d'amortissement à contrôler", level: "warning" });
    }
  }

  detectSubventions(balanceRows, grandLivreRows, entries, controls, details, usefulInfo);
  detectLeasing(balanceRows, grandLivreRows, entries, controls, details, usefulInfo);
  detectExchangeDifferences(balanceRows, grandLivreRows, entries, controls, details, usefulInfo);

  // Comptes 455 — le libellé métier dépend désormais de la forme juridique,
  // jamais de l'activité. Association seule ne signifie pas GIP/GIE/groupement.
  if (hasAcc(["455"])) {
    const associateRows = uniqueRows(allRows.filter(row => getCompte(row).startsWith("455")));
    const totalAssociate = associateRows.reduce((s, r) => s + getAmount(r), 0);
    const label455 = isGroupement ? "Comptes 455 — membres du groupement" : "Comptes courants d'associés";
    const intro455 = isGroupement ? "Comptes 455 des membres du groupement détectés." : "Comptes courants d'associés détectés.";
    const controls455 = isGroupement
      ? `- identifier la nature des avances, remboursements ou autres mouvements ;
- confirmer les soldes de clôture par membre du groupement ;
- vérifier les conventions ou décisions justificatives ;
- documenter toute rémunération éventuelle.`
      : `- vérifier que le solde est justifié ;
- contrôler les apports et remboursements ;
- vérifier les intérêts éventuellement comptabilisés ;
- documenter tout solde débiteur.`;

    entries.push(makeAnalysisEntry({
      label: label455,
      amount: totalAssociate || "À contrôler",
      justification:
`${intro455}

Forme juridique : ${legalForm || "Non renseignée"}
Nombre de ligne(s) : ${associateRows.length}
Montant cumulé : ${formatEuro(totalAssociate)}

Contrôles à effectuer :
${controls455}${userContext}`,
      confidence: 0.8,
      source: "balance/grandLivre",
      details: associateRows.map(row => ({ compte: getCompte(row), libelle: getLibelle(row), amount: getAmount(row) || 0 })),
    }));
    controls.push({
      type: "associate_current_account_detected",
      label: isGroupement ? "Compte 455 de membre du groupement détecté" : "Compte courant d'associé détecté",
      level: "info"
    });
  }

  // Comptes d'attente 471/472
  if (hasAcc(["471", "472"])) {
    const waitingBalanceRows = balanceRows.filter(row => {
      const compte = getCompte(row);
      return compte.startsWith("471") || compte.startsWith("472");
    });
    const waitingLedgerRows = uniqueRows(grandLivreRows.filter(row => {
      const compte = getCompte(row);
      return compte.startsWith("471") || compte.startsWith("472");
    }));

    // Pour une clôture, le montant à traiter est le SOLDE de clôture de la balance,
    // pas la somme des soldes successifs du grand livre.
    const totalWaiting = waitingBalanceRows.reduce((total, row) => total + (getClosingBalanceAmount(row) || 0), 0);

    entries.push(makeAnalysisEntry({
      label: "Comptes d'attente",
      amount: totalWaiting || "À contrôler",
      justification:
`Comptes d'attente détectés.

Solde de clôture 471/472 : ${formatEuro(totalWaiting)}
Nombre de mouvements visibles dans le grand livre : ${waitingLedgerRows.length}

Contrôles à effectuer :
- identifier l'origine du solde de clôture ;
- régulariser avant clôture si possible ;
- vérifier l'absence d'anciens mouvements ;
- contrôler qu'il ne s'agit pas d'erreurs d'imputation.
Cliquer sur « Voir » pour afficher le solde et le détail des mouvements.`,
      confidence: 0.9,
      source: "balance/grandLivre",
      details: [
        ...waitingBalanceRows.map(row => ({
          compte: getCompte(row),
          libelle: `${getLibelle(row)} — solde de clôture`,
          amount: getClosingBalanceAmount(row) || 0
        })),
        ...waitingLedgerRows.map(row => ({
          compte: getCompte(row),
          libelle: getLibelle(row),
          amount: getMovementAmount(row) || 0
        }))
      ],
    }));
    controls.push({ type: "waiting_account_detected", label: "Compte d'attente détecté", level: "warning" });
  }

  // Immobilisations en cours 23
  if (hasAcc(["23"])) {
    const constructionRows = uniqueRows(allRows.filter(row => getCompte(row).startsWith("23")));
    const totalConstruction = constructionRows.reduce((total, row) => total + (getAmount(row) || 0), 0);

    entries.push(makeAnalysisEntry({
      label: "Immobilisations en cours",
      amount: totalConstruction || "À contrôler",
      justification:
`Immobilisations en cours détectées.

Nombre de ligne(s) : ${constructionRows.length}
Montant cumulé : ${formatEuro(totalConstruction)}

Contrôles à effectuer :
- vérifier si les immobilisations sont toujours en cours à la clôture ;
- transférer en compte 21 si le bien est mis en service ;
- vérifier l'absence d'amortissement avant mise en service ;
- rapprocher les montants des factures et situations de travaux.`,
      confidence: 0.85,
      source: "balance/grandLivre",
      details: constructionRows.map(row => ({ compte: getCompte(row), libelle: getLibelle(row), amount: getAmount(row) || 0 })),
    }));
    controls.push({ type: "construction_in_progress_detected", label: "Immobilisation en cours détectée", level: "info" });
  }

  // Sorties d'immobilisations
  if (answers.immo === "yes") {
    const cessionRows = findLedgerRowsByPrefixes(grandLivreRows, ["775"]);
    const vncRows = findLedgerRowsByPrefixes(grandLivreRows, ["675"]);

    cessionRows.forEach(cessionRow => {
      const assetName = getAssetNameFromText(cessionRow);
      const cessionAmount = getAmount(cessionRow);
      const relatedVncRow = vncRows.find(row => getRowText(row).includes(normalizeText(assetName))) || vncRows[0];
      const vncAmount = relatedVncRow ? getAmount(relatedVncRow) : 0;
      const assetRow = findAssetRow(amortissementRows, assetName);

      const bruteRow = balanceRows.find(row => accountStarts(row, ["21"]) && getRowText(row).includes(normalizeText(assetName))) || findBalanceRow(balanceRows, ["21"]);
      const amortRow = balanceRows.find(row => accountStarts(row, ["28"]) && getRowText(row).includes(normalizeText(assetName))) || findBalanceRow(balanceRows, ["28"]);

      // Sortie d'immobilisation : sécuriser la valeur brute issue du tableau.
      // Certains exports Excel contiennent des colonnes dont le nom inclut « brut »
      // mais qui ne représentent pas la valeur brute comptable du bien.
      const rawBruteAmount = getAssetValue(assetRow, ["valeur brute", "brut", "acquisition"]) || (bruteRow ? getAmount(bruteRow) : 0);
      const amortAmount = getAssetValue(assetRow, ["amortissements cumulés", "amortissement", "cumule"]) || (amortRow ? getAmount(amortRow) : 0);
      const tableVncAmount = getAssetValue(assetRow, ["vnc", "valeur nette"]);
      const retainedVnc = vncAmount || tableVncAmount ||
        (rawBruteAmount && amortAmount ? Math.max(0, rawBruteAmount - amortAmount) : 0) || "À contrôler";

      // Si VNC et amortissements sont connus, leur somme donne une valeur brute
      // comptable fiable. On l'utilise aussi pour neutraliser une valeur brute
      // manifestement aberrante provenant d'une mauvaise colonne Excel.
      const reconstructedBrute =
        typeof retainedVnc === "number" && amortAmount
          ? +(retainedVnc + amortAmount).toFixed(2)
          : 0;
      const bruteLooksWrong =
        rawBruteAmount && reconstructedBrute &&
        (rawBruteAmount > reconstructedBrute * 100 || rawBruteAmount < reconstructedBrute * 0.01);
      const bruteAmount = reconstructedBrute && (!rawBruteAmount || bruteLooksWrong)
        ? reconstructedBrute
        : rawBruteAmount;

      let resultLabel = "Plus/Moins-value à contrôler";
      let disposalResultAmount = "À contrôler";
      let diff = null;
      if (cessionAmount && typeof retainedVnc === "number") {
        diff = cessionAmount - retainedVnc;
        disposalResultAmount = Math.abs(diff);
        resultLabel = diff >= 0 ? "PLUS-VALUE" : "MOINS-VALUE";
      }

      entries.push(makeAnalysisEntry({
        label: `Analyse cession - ${assetName}`,
        amount: disposalResultAmount,
        justification:
`Immobilisation : ${assetName}

Valeur brute : ${formatEuro(bruteAmount)}
Amortissements cumulés : ${formatEuro(amortAmount)}
VNC : ${formatEuro(retainedVnc)}
Prix de cession : ${formatEuro(cessionAmount)}

Calcul : Prix de cession - VNC = ${formatEuro(diff)}
${resultLabel} ESTIMÉE : ${formatEuro(disposalResultAmount)}`,
        confidence: diff !== null ? 0.95 : 0.55,
        source: "analyse",
      }));

      entries.push({ journal: "OD", label: `Sortie immobilisation - Reprise amortissements - ${assetName}`, debit: amortRow ? getCompte(amortRow) : "28xxxx", credit: bruteRow ? getCompte(bruteRow) : "21xxxx", amount: amortAmount || "À contrôler", justification: `Amortissements cumulés repris du tableau des immobilisations. La sortie d'actif nécessite l'annulation des amortissements constatés.${userContext}`, confidence: amortAmount ? 0.8 : 0.55, source: assetRow ? "tableau amortissements" : "balance", status: "À valider" });
      entries.push({ journal: "OD", label: `Sortie immobilisation - VNC - ${assetName}`, debit: "675000", credit: bruteRow ? getCompte(bruteRow) : "21xxxx", amount: retainedVnc, justification: `Valeur brute : ${formatEuro(bruteAmount)} / Amortissements cumulés : ${formatEuro(amortAmount)} / VNC retenue : ${formatEuro(retainedVnc)}. À rapprocher du tableau des immobilisations.${userContext}`, confidence: retainedVnc !== "À contrôler" ? 0.8 : 0.55, source: assetRow ? "tableau amortissements" : "balance/grandLivre", status: "À valider" });

      controls.push({ type: "fixed_asset_disposal_detected", label: "Sortie d'immobilisation détectée", level: "warning" });
    });
  }

  // Paie / charges sociales
if (answers.paie === "yes" || hasAcc(["421", "428", "431", "437", "438", "641", "645"])) {
  detectPayroll(balanceRows, grandLivreRows, entries, controls, answers, details);
}

  // Provisions
if (answers.provisions === "yes") {
  const provisionRows = uniqueRows(allRows.filter(row => {
    const compte = getCompte(row);
    const text = getRowText(row);
    return (
      compte.startsWith("151") ||
      compte.startsWith("6815") ||
      compte.startsWith("7815") ||
      text.includes("provision") ||
      text.includes("litige") ||
      text.includes("prudhom") ||
      text.includes("prud'hom") ||
      text.includes("risque")
    );
  }));

  const dotationRows = provisionRows.filter(row => getCompte(row).startsWith("6815"));
  const provisionBalanceRows = provisionRows.filter(row => getCompte(row).startsWith("151"));

  if (dotationRows.length) {
    dotationRows.forEach(row => {
      const text = getRowText(row);
      let credit = "151000";
      if (text.includes("prudhom") || text.includes("prud'hom")) credit = "151100";
      if (text.includes("commercial") || text.includes("autre risque")) credit = "151800";
     entries.push({
  journal: "OD",
  label: getLibelle(row),
  debit: getCompte(row) || "681500",
  credit,
  amount: getAmount(row) || "À contrôler",
  justification: "Dotation aux provisions détectée dans le grand livre. À rapprocher du dossier de justification du risque.",
  confidence: 0.85,
  source: "grandLivre",
  status: "À valider",
});
    });
  } else if (provisionBalanceRows.length) {
    entries.push(makeAnalysisEntry({
      label: "Analyse provisions",
      amount: provisionBalanceRows.reduce((s, r) => s + getAmount(r), 0) || "À contrôler",
      justification:
`Provision inscrite au bilan sans dotation 6815 détectée dans le grand livre.

Conclusion : aucune OD automatique 6815 / 151 n'est proposée.
Action : vérifier si la provision est antérieure, reprise, maintenue ou à compléter avec un justificatif de risque.`,
      confidence: 0.75,
      source: "balance/grandLivre",
      details: provisionBalanceRows.map(row => ({ compte: getCompte(row), libelle: getLibelle(row), amount: getAmount(row) || 0 })),
    }));
  } else {
    entries.push(makeAnalysisEntry({
      label: "Analyse provisions",
      amount: "À contrôler",
      justification:
`L'utilisateur a indiqué un point de provision, mais aucun compte 151, 6815 ou 7815 exploitable n'a été détecté.

Aucune écriture automatique n'est proposée.
À vérifier uniquement si un litige, risque ou engagement existe réellement à la clôture.`,
      confidence: 0.55,
      source: "questionnaire",
    }));
  }

  controls.push({ type: "provision_detected", label: "Provision ou risque contrôlé", level: provisionRows.length ? "info" : "warning" });
}

  // Dépréciations
  if (answers.provisions === "yes") {
    const depreciationRows = grandLivreRows.filter(row => {
      const compte = getCompte(row);
      const text = getRowText(row);
      return compte.startsWith("6816") || compte.startsWith("6817") || text.includes("depreciation") || text.includes("dépréciation") || text.includes("client douteux") || text.includes("stock obsolete") || text.includes("stock obsolète");
    });

    depreciationRows.forEach(row => {
      const compte = getCompte(row);
      const text = getRowText(row);
      let label = "Dépréciation à contrôler";
      let debit = compte || "681600";
      let credit = "491000";
      if (compte.startsWith("68174") || text.includes("client douteux")) { label = "Dépréciation client douteux"; debit = "681740"; credit = "491000"; }
      if (compte.startsWith("68173") || text.includes("stock obsolete") || text.includes("stock obsolète")) { label = "Dépréciation stock"; debit = "681730"; credit = "397000"; }
      if (compte.startsWith("68162") || text.includes("immobilisation")) { label = "Dépréciation immobilisation"; debit = "681620"; credit = "290000"; }
      entries.push(makeEntryFromRow(row, { label, debit, credit, justification: `Dépréciation détectée dans le grand livre.${userContext}`, confidence: 0.8 }));
    });
  }

  // TVA
  // Un solde 44551 dans la balance correspond à une TVA à décaisser déjà comptabilisée :
  // il doit être contrôlé, mais ne doit pas générer automatiquement une nouvelle OD 44571 / 44551.
  if (hasAcc(["44551"])) {
    const vatRows = uniqueRows(allRows.filter(row => getCompte(row).startsWith("44551")));
    const vatDue = getBalanceAmount(["44551"]) || vatRows.reduce((s, r) => s + getAmount(r), 0);
    controls.push({ type: "vat_due_detected", label: "TVA à décaisser détectée", level: "info" });
    entries.push(makeAnalysisEntry({
      label: "Analyse TVA à décaisser",
      amount: vatDue || "À contrôler",
      justification: `Compte 44551 détecté pour ${formatEuro(vatDue)}. Ce solde est déjà comptabilisé dans la balance : aucune OD supplémentaire 44571 / 44551 n'est proposée. Rapprocher la déclaration de TVA, le compte 44571 et le paiement avant validation définitive.`,
      confidence: 0.9,
      source: "balance/grandLivre",
      details: vatRows.map(row => ({ compte: getCompte(row), libelle: getLibelle(row), amount: getAmount(row) || 0 })),
    }));
  }

  // Emprunts / ICNE
  if (hasAcc(["164", "661", "1688"]) && (answers.immo === "yes" || answers.emprunt === "yes" || answers.loans === "yes" || empruntRows.length)) {
    const loanRow = findFirstRowByPrefixes(balanceRows, ["164"]) || findFirstRowByPrefixes(grandLivreRows, ["164"]);
    const interestRow = findFirstRowByPrefixes(balanceRows, ["661"]) || findFirstRowByPrefixes(grandLivreRows, ["661"]);
    const icneRow = findFirstRowByPrefixes(balanceRows, ["1688"]) || findFirstRowByPrefixes(grandLivreRows, ["1688"]);

    // Pour les comptes de bilan (164 / 1688), utiliser le solde de clôture de la balance.
    // Ne jamais reprendre l'à-nouveau ou un solde intermédiaire du grand livre.
    const capitalBalanceRow = findFirstRowByPrefixes(balanceRows, ["164"]);
    const icneBalanceRow = findFirstRowByPrefixes(balanceRows, ["1688"]);
    const capitalAmount = capitalBalanceRow
      ? getClosingBalanceAmount(capitalBalanceRow)
      : (loanRow ? getAmount(loanRow) : 0);
    const interestAmount = interestRow ? getAmount(interestRow) : 0;
    const icneAmount = icneBalanceRow
      ? getClosingBalanceAmount(icneBalanceRow)
      : (icneRow ? getAmount(icneRow) : 0);
    const calculatedIcne = findLoanIcne(empruntRows, closure.endDate);
    const finalIcneAmount = icneAmount || calculatedIcne?.icne || 0;

    // Dans la ligne ANALYSE, le montant affiché est le montant de référence du contrôle :
    // - ICNE s'il est connu/calculé ;
    // - sinon capital restant dû au 31/12.
    // Ce montant n'est pas une OD : il sert uniquement à rendre l'analyse explicite.
    const loanEntryAmount = finalIcneAmount || capitalAmount || "À calculer";

    if (!icneAmount && calculatedIcne?.icne) {
      entries.push({ journal: "OD", label: "Intérêts courus d'emprunt à comptabiliser", debit: "661100", credit: "168800", amount: calculatedIcne.icne, justification: `ICNE calculé depuis le tableau d'emprunt : ${calculatedIcne.elapsedDays} jours courus / ${calculatedIcne.periodDays} jours de période. Aucun solde 1688 n'est déjà présent dans la balance.${userContext}`, confidence: 0.8, source: "tableau emprunt", status: "Proposée" });
    }

    entries.push(makeAnalysisEntry({
      label: "Analyse emprunt",
      amount: loanEntryAmount,
      justification: icneAmount
        ? `Emprunt détecté.\n\nCapital restant dû au ${closure.endDate ? new Date(closure.endDate).toLocaleDateString("fr-FR") : "jour de clôture"} / compte 164 : ${formatEuro(capitalAmount)}\nIntérêts comptabilisés / compte 661 : ${formatEuro(interestAmount)}\nICNE repris du compte 1688 : ${formatEuro(icneAmount)}\n\nLe compte 1688 étant présent dans la balance, ce montant est repris directement.`
        : calculatedIcne
          ? `Emprunt détecté.\n\nBanque : ${calculatedIcne.bank || "?"}\nRéférence : ${calculatedIcne.reference || "?"}\n\nPériode : ${calculatedIcne.start.toLocaleDateString("fr-FR")} → ${calculatedIcne.due.toLocaleDateString("fr-FR")}\nJours courus : ${calculatedIcne.elapsedDays}\nJours période : ${calculatedIcne.periodDays}\nIntérêts de l'échéance : ${formatEuro(calculatedIcne.interest)}\nICNE calculé : ${formatEuro(calculatedIcne.icne)}\n\nÉcriture proposée : débit 661100 / crédit 168800.${userContext}`
          : `Emprunt détecté.\n\nCapital restant dû au ${closure.endDate ? new Date(closure.endDate).toLocaleDateString("fr-FR") : "jour de clôture"} / compte 164 : ${formatEuro(capitalAmount)}\nIntérêts comptabilisés / compte 661 : ${formatEuro(interestAmount)}\n\nImpossible de calculer les ICNE automatiquement. Le tableau d'emprunt est absent ou inexploitable.`,
      confidence: icneAmount ? 0.85 : calculatedIcne ? 0.8 : 0.55,
      source: icneAmount ? "balance" : calculatedIcne ? "tableau emprunt" : "analyse",
    }));

    controls.push({ type: "loan_analysis_detected", label: "Emprunt ou intérêts d'emprunt détectés", level: "info" });
  }

  if (entries.length === 0) anomalies.push({ type: "no_entries_generated", label: "Aucune écriture générée selon les réponses fournies", level: "info" });

  const normalizedEntries = dedupeEntries(entries).map(entry => ({
    ...entry,
    debit: normalizeAccountCode(entry.debit),
    credit: normalizeAccountCode(entry.credit),
  }));

  return { entries: normalizedEntries, controls, anomalies };
}

function normalizeFecHeader(value) {
  return normalizeText(String(value || "").replace(/^\uFEFF/, ""))
    .replace(/[^a-z0-9]/g, "");
}

function detectFecSeparator(headerLine) {
  const candidates = ["\t", "|", ";"];
  let best = "\t";
  let bestCount = 0;

  for (const sep of candidates) {
    const count = String(headerLine || "").split(sep).length;
    if (count > bestCount) {
      best = sep;
      bestCount = count;
    }
  }
  return best;
}

function parseFecText(content) {
  const text = String(content || "").replace(/^\uFEFF/, "");
  const lines = text.split(/\r\n|\n|\r/).filter(line => line.trim());
  if (lines.length < 2) return [];

  const separator = detectFecSeparator(lines[0]);
  const rawHeaders = lines[0].split(separator).map(h => h.trim().replace(/^\uFEFF/, ""));
  const normalizedHeaders = rawHeaders.map(normalizeFecHeader);

  // Le FEC réglementaire comporte 18 champs obligatoires. Les logiciels peuvent
  // ajouter des colonnes et varier sur la casse/accents, mais les champs clés
  // doivent être reconnaissables. On détecte donc la structure, jamais le nom du fichier.
  const aliases = {
    journal: ["journalcode", "journal", "codejournal"],
    ecritureNum: ["ecriturenum", "numeroecriture", "numecriture"],
    date: ["ecrituredate", "dateecriture", "date"],
    compte: ["comptenum", "compte", "numerocompte", "ncompte"],
    compteLib: ["comptelib", "libellecompte", "intitulecompte"],
    auxNum: ["compauxnum", "compteauxiliaire", "numcompteauxiliaire"],
    auxLib: ["compauxlib", "libellecompteauxiliaire", "intitulecompteauxiliaire"],
    piece: ["pieceref", "referencepiece", "piece", "numeropiece"],
    libelle: ["ecriturelib", "libelleecriture", "libelle", "libelleoperation"],
    debit: ["debit", "montantdebit"],
    credit: ["credit", "montantcredit"]
  };

  const findIndex = names => normalizedHeaders.findIndex(h => names.includes(h));
  const idx = Object.fromEntries(Object.entries(aliases).map(([k, names]) => [k, findIndex(names)]));

  const missing = ["journal", "ecritureNum", "date", "compte", "debit", "credit"].filter(k => idx[k] < 0);
  if (missing.length) {
    throw new Error(`Structure FEC non reconnue. Colonnes indispensables absentes : ${missing.join(", ")}.`);
  }

  const cell = (values, key) => idx[key] >= 0 ? String(values[idx[key]] ?? "").trim() : "";
  const rows = [];

  // Aucune limite arbitraire : le FEC complet est analysé en mémoire. Le fichier brut
  // reste dans Storage et les milliers de lignes ne sont pas recopiées dans Firestore.
  for (let i = 1; i < lines.length; i++) {
    const values = lines[i].split(separator);
    const compte = normalizeAccountCode(cell(values, "compte"));
    if (!compte) continue;

    rows.push({
      Compte: compte,
      CompteLib: cell(values, "compteLib"),
      CompAuxNum: normalizeAccountCode(cell(values, "auxNum")),
      CompAuxLib: cell(values, "auxLib"),
      Libellé: cell(values, "libelle"),
      Débit: cell(values, "debit"),
      Crédit: cell(values, "credit"),
      Date: cell(values, "date"),
      Journal: cell(values, "journal"),
      Pièce: cell(values, "piece"),
      EcritureNum: cell(values, "ecritureNum")
    });
  }

  return rows;
}



function buildBalanceFromFec(fecRows = []) {
  const byAccount = new Map();

  for (const row of Array.isArray(fecRows) ? fecRows : []) {
    const compte = getCompte(row);
    if (!compte) continue;

    const debit = toNumber(row.Debit ?? row.Débit ?? getCell(row, ["debit", "débit"]));
    const credit = toNumber(row.Credit ?? row.Crédit ?? getCell(row, ["credit", "crédit"]));
    const libelle = String(
      row.CompteLib ||
      row["Intitulé compte"] ||
      row.Intitulé ||
      row.Libellé ||
      row.Libelle ||
      ""
    ).trim();

    if (!byAccount.has(compte)) {
      byAccount.set(compte, {
        Compte: compte,
        Intitulé: libelle,
        MouvementDebit: 0,
        MouvementCredit: 0,
        SoldeDebit: 0,
        SoldeCredit: 0,
      });
    }

    const acc = byAccount.get(compte);
    acc.MouvementDebit += debit;
    acc.MouvementCredit += credit;
    if (!acc.Intitulé && libelle) acc.Intitulé = libelle;
  }

  return [...byAccount.values()]
    .map(acc => {
      const net = +(acc.MouvementDebit - acc.MouvementCredit).toFixed(2);
      acc.MouvementDebit = +acc.MouvementDebit.toFixed(2);
      acc.MouvementCredit = +acc.MouvementCredit.toFixed(2);
      acc.SoldeDebit = net > 0 ? net : 0;
      acc.SoldeCredit = net < 0 ? Math.abs(net) : 0;
      acc.Débit = acc.SoldeDebit;
      acc.Crédit = acc.SoldeCredit;
      acc.Montant = Math.abs(net);
      return acc;
    })
    .sort((a, b) => String(a.Compte).localeCompare(String(b.Compte), "fr", { numeric: true }));
}


// Normalise les balances Excel à en-têtes complexes (ex. GIPSE/Oxygène)
// vers un schéma interne stable utilisé par tout Axe Compta.

function computeAccountingResultSummary(balanceRows) {
  let charges = 0;
  let products = 0;
  let found = false;

  for (const row of Array.isArray(balanceRows) ? balanceRows : []) {
    const compte = getCompte(row);
    if (!compte || (!compte.startsWith("6") && !compte.startsWith("7"))) continue;

    let net = 0;

    if (row?.SoldeDebit !== undefined || row?.SoldeCredit !== undefined) {
      const soldeNet = toNumber(row?.SoldeDebit) - toNumber(row?.SoldeCredit);
      const mouvementNet = toNumber(row?.MouvementDebit) - toNumber(row?.MouvementCredit);
      const genericSolde = toNumber(row?.Solde ?? row?.solde);

      // Si SoldeDebit/SoldeCredit ont été ajoutés à 0 sur une ancienne balance
      // simplifiée, ne pas laisser ces zéros masquer le vrai champ Solde.
      net = Math.abs(soldeNet) > 0.000001
        ? soldeNet
        : Math.abs(mouvementNet) > 0.000001
          ? mouvementNet
          : genericSolde;
    } else if (row?.MouvementDebit !== undefined || row?.MouvementCredit !== undefined) {
      net = toNumber(row?.MouvementDebit) - toNumber(row?.MouvementCredit);
    } else {
      const debit = toNumber(getCell(row, ["solde debit", "solde débiteur", "debit", "débit"]));
      const credit = toNumber(getCell(row, ["solde credit", "solde créditeur", "credit", "crédit"]));
      net = debit - credit;
    }

    if (compte.startsWith("6")) charges += net;
    else products += -net;

    found = true;
  }

  if (!found) return null;

  charges = Math.round(charges * 100) / 100;
  products = Math.round(products * 100) / 100;
  const signed = Math.round((products - charges) * 100) / 100;

  return {
    charges,
    products,
    signed,
    amount: Math.abs(signed),
    type: signed < 0 ? "loss" : signed > 0 ? "profit" : "zero",
    account: signed < 0 ? "129" : signed > 0 ? "120" : "",
    source: "balance_normalized",
  };
}

function normalizeBalanceWorksheet(sheet) {
  const matrix = XLSX.utils.sheet_to_json(sheet, { header: 1, defval: "", raw: true });
  if (!matrix.length) return [];

  const first = matrix[0] || [];
  const second = matrix[1] || [];
  const h1 = first.map(normalizeText);
  const h2 = second.map(normalizeText);

  const accountIndex = h1.findIndex(v => v.includes("compte"));
  const titleIndex = h1.findIndex(v => v.includes("intitule") || v.includes("libelle"));
  const totalPeriodIndex = h1.findIndex(v => v.includes("total periode"));
  const balancePeriodIndex = h1.findIndex(v => v.includes("solde periode"));

  // Export GIPSE/Oxygène : en-tête à deux niveaux et cellules fusionnées.
  // Les cellules fusionnées décalent visuellement les valeurs :
  // A compte, B intitulé, D débit période, E crédit période,
  // F solde débiteur, H solde créditeur.
  const isTwoLevelBalance =
    accountIndex >= 0 &&
    titleIndex >= 0 &&
    totalPeriodIndex >= 0 &&
    balancePeriodIndex >= 0 &&
    h2.some(v => v.includes("debit")) &&
    h2.some(v => v.includes("credit"));

  if (isTwoLevelBalance) {
    const rows = [];
    for (let i = 2; i < matrix.length; i++) {
      const r = matrix[i] || [];
      const compte = normalizeAccountCode(r[accountIndex]);
      if (!compte || !/^[0-9A-Za-z]/.test(compte)) continue;

      const mouvementDebit = toNumber(r[3]);
      const mouvementCredit = toNumber(r[4]);
      const soldeDebit = toNumber(r[5]);
      const soldeCredit = toNumber(r[7]);

      rows.push({
        Compte: compte,
        Intitulé: String(r[titleIndex] || "").trim(),
        MouvementDebit: mouvementDebit,
        MouvementCredit: mouvementCredit,
        SoldeDebit: soldeDebit,
        SoldeCredit: soldeCredit,
        // Compatibilité avec les moteurs existants : le montant représente
        // en priorité le solde de clôture, sinon le mouvement de période.
        Débit: soldeDebit || mouvementDebit || 0,
        Crédit: soldeCredit || mouvementCredit || 0,
        Montant: Math.abs((soldeDebit || 0) - (soldeCredit || 0)) || Math.abs((mouvementDebit || 0) - (mouvementCredit || 0)) || 0,
      });
    }
    return rows.slice(0, 2000);
  }

  // Formats standards : conservation de la lecture historique, avec ajout
  // des champs normalisés lorsque les colonnes sont identifiables.
  return XLSX.utils.sheet_to_json(sheet, { defval: "" })
    .slice(0, 2000)
    .map(row => {
      const compte = normalizeAccountCode(row.Compte || row.compte || row.CompteNum || row.compteNum || row["N° Compte"] || row["N° compte"] || "");
      const keys = Object.keys(row || {});
      const normalizedKeys = keys.map(k => normalizeText(k).replace(/[^a-z0-9]/g, ""));
      const hasDebitColumn = normalizedKeys.some(k => k.includes("debit"));
      const hasCreditColumn = normalizedKeys.some(k => k.includes("credit"));
      const normalizedRow = {
        ...row,
        Compte: compte,
        Intitulé: getLibelle(row),
      };
      // Ne pas créer artificiellement SoldeDebit/SoldeCredit à 0 sur une balance
      // simplifiée Compte / Libellé / Solde : ces champs à 0 masqueraient le vrai Solde.
      if (hasDebitColumn || hasCreditColumn) {
        normalizedRow.SoldeDebit = toNumber(getCell(row, ["solde debit", "solde débiteur", "debit", "débit"]));
        normalizedRow.SoldeCredit = toNumber(getCell(row, ["solde credit", "solde créditeur", "credit", "crédit"]));
      }
      return normalizedRow;
    });
}

exports.parseClosureFiles = onRequest(async (req, res) => {
  setCors(res, "Content-Type");

  if (req.method === "OPTIONS") return res.status(204).send("");
  if (req.method !== "POST") return res.status(405).json({ error: "Method not allowed" });

  try {
    const { uid, closureId } = req.body || {};
    if (!uid || !closureId) return res.status(400).json({ error: "uid ou closureId manquant." });

    const db = admin.firestore();
    const bucket = admin.storage().bucket();
    const closureRef = db.collection("users").doc(uid).collection("closures").doc(closureId);
    const closureSnap = await closureRef.get();

    if (!closureSnap.exists) return res.status(404).json({ error: "Clôture introuvable." });

    const closure = closureSnap.data() || {};
    const fecPath = closure.files?.fec?.storagePath;
    const balancePath = closure.files?.balance?.storagePath;
    const grandLivrePath = closure.files?.grandLivre?.storagePath;
    const amortissementsPath = closure.files?.amortissements?.storagePath;
    const empruntPath = closure.files?.emprunt?.storagePath;

   async function parseFile(storagePath, kind = "generic") {
  if (!storagePath) return [];

  const [buffer] = await bucket.file(storagePath).download();
  const ext = String(storagePath).split(".").pop().toLowerCase();

  if (["xlsx", "xls", "csv"].includes(ext)) {
    const workbook = XLSX.read(buffer, { type: "buffer", cellDates: true });
    const sheet = workbook.Sheets[workbook.SheetNames[0]];
    if (kind === "balance") return normalizeBalanceWorksheet(sheet);
    return XLSX.utils.sheet_to_json(sheet, { defval: "" })
      .slice(0, 2000)
      .map(row => ({
        ...row,
        Compte: normalizeAccountCode(row.Compte || row.compte || row.CompteNum || row.compteNum || ""),
      }));
  }

  if (["txt", "fec"].includes(ext)) {
    // Les FEC français sont fréquemment exportés en ANSI / Windows-1252.
    // buffer.toString("utf8") ne lève pas forcément d'erreur : il remplace les
    // caractères invalides par �. On bascule alors explicitement en Windows-1252.
    let content = buffer.toString("utf8");
    if (content.includes("�")) {
      try {
        content = new TextDecoder("windows-1252").decode(buffer);
      } catch (_) {
        content = buffer.toString("latin1");
      }
    }
    return parseFecText(content);
  }

  if (ext === "pdf") {
    throw new Error("PDF non exploitable automatiquement pour l'instant. Merci de fournir Excel, CSV ou FEC.");
  }

  throw new Error("Format non pris en charge : " + ext);
} 

    const fecRows = await parseFile(fecPath);
    const importedBalanceRows = await parseFile(balancePath, "balance");
    const importedGrandLivreRows = await parseFile(grandLivrePath);

    // Deux parcours exclusifs :
    // - FEC : le FEC constitue le grand livre et permet de reconstruire la balance de clôture ;
    // - sans FEC : balance + grand livre importés séparément.
    const usingFec = fecRows.length > 0;
    const balanceRows = usingFec ? buildBalanceFromFec(fecRows) : importedBalanceRows;
    const grandLivreRows = usingFec ? fecRows : importedGrandLivreRows;

    const amortissementRows = await parseFile(amortissementsPath);
    const empruntRows = await parseFile(empruntPath);

    let controls = [];
    let anomalies = [];

    if (usingFec) {
      controls.push({ type: "fec_loaded", label: "FEC chargé", count: fecRows.length });
      controls.push({ type: "balance_rebuilt_from_fec", label: "Balance reconstruite à partir du FEC", count: balanceRows.length });
    } else {
      if (balanceRows.length) controls.push({ type: "balance_loaded", label: "Balance chargée", count: balanceRows.length });
      else anomalies.push({ type: "missing_balance", label: "Balance absente ou non exploitable", level: "warning" });

      if (grandLivreRows.length) controls.push({ type: "grand_livre_loaded", label: "Grand livre chargé", count: grandLivreRows.length });
      else anomalies.push({ type: "missing_grand_livre", label: "Grand livre absent ou non exploitable", level: "warning" });
    }

    if (amortissementRows.length) controls.push({ type: "amortissements_loaded", label: "Tableau d'amortissement chargé", count: amortissementRows.length });
    if (empruntRows.length) controls.push({ type: "emprunt_loaded", label: "Tableau d'emprunt chargé", count: empruntRows.length });

    const detected = detectAccountingEntries(
  balanceRows,
  grandLivreRows,
  amortissementRows,
  empruntRows,
  closure
) || {};

    const accountingResultSummary = computeAccountingResultSummary(balanceRows);

controls = [
  ...controls,
  ...(detected.controls || [])
];

anomalies = [
  ...anomalies,
  ...(detected.anomalies || [])
];

    await closureRef.set(
      cleanFirestoreObject({
        // Le fichier FEC brut reste dans Storage (files.fec).
        // Les lignes normalisées sont stockées une seule fois dans grandLivre.
        // Ne pas recopier fecRows ici : cela doublait les données et pouvait
        // dépasser la limite de taille d'un document Firestore.
        fec: [],
        fecSummary: usingFec ? {
          rows: fecRows.length,
          fecRows: fecRows.length,
          balanceRows: balanceRows.length,
          grandLivreRows: grandLivreRows.length,
          anomaliesCount: anomalies.length,
          parsed: true
        } : null,
        importMode: usingFec ? "fec" : "balance_grand_livre",
        balance: balanceRows,
        // En mode FEC, le grand livre complet peut contenir des dizaines ou centaines
        // de milliers de lignes : il est analysé en mémoire mais reste dans Storage.
        // Firestore conserve la balance reconstruite, les contrôles et les écritures détectées.
        grandLivre: usingFec ? [] : grandLivreRows,
        amortissements: amortissementRows,
        emprunt: empruntRows,
        accountingResultSummary,
        controls,
        anomalies,
       entries: detected.entries || [],
        aiAnalysis: {
          status: "parsed",
          model: null,
          generatedAt: admin.firestore.FieldValue.serverTimestamp(),
          summary: "Fichiers lus et convertis en données exploitables.",
          warnings: anomalies,
        },
        status: "parsed",
        updatedAt: admin.firestore.FieldValue.serverTimestamp(),
      }),
      { merge: true }
    );

    return res.json({
      ok: true,
      importMode: usingFec ? "fec" : "balance_grand_livre",
      fecRows: fecRows.length,
      balanceRows: balanceRows.length,
      grandLivreRows: grandLivreRows.length,
      amortissementRows: amortissementRows.length,
      empruntRows: empruntRows.length,
      entries: (detected.entries || []).length,
      controls: controls.length,
      anomalies: anomalies.length,
    });
  } catch (error) {
    console.error("parseClosureFiles error:", error);
    return res.status(500).json({ error: "Erreur parsing fichiers." });
  }
});

exports.parseScoreCorrectionFiles = onRequest(async (req, res) => {
  setCors(res, "Content-Type");

  if (req.method === "OPTIONS") return res.status(204).send("");
  if (req.method !== "POST") return res.status(405).json({ error: "Method not allowed" });

  try {
    const { uid, closureId, correctionKey } = req.body || {};
    if (!uid || !closureId) {
      return res.status(400).json({ error: "uid ou closureId manquant." });
    }

    const db = admin.firestore();
    const bucket = admin.storage().bucket();
    const closureRef = db.collection("users").doc(uid).collection("closures").doc(closureId);
    const closureSnap = await closureRef.get();

    if (!closureSnap.exists) {
      return res.status(404).json({ error: "Clôture introuvable." });
    }

    const closure = closureSnap.data() || {};

    async function parseFile(storagePath, kind = "generic") {
      if (!storagePath) return [];
      const [buffer] = await bucket.file(storagePath).download();
      const ext = String(storagePath).split(".").pop().toLowerCase();

      if (["txt", "fec"].includes(ext)) {
        let content = buffer.toString("utf8");
        if (content.includes("�")) {
          try {
            content = new TextDecoder("windows-1252").decode(buffer);
          } catch (_) {
            content = buffer.toString("latin1");
          }
        }
        return parseFecText(content);
      }

      if (["xlsx", "xls", "csv"].includes(ext)) {
        const workbook = XLSX.read(buffer, { type: "buffer", cellDates: true });
        const sheet = workbook.Sheets[workbook.SheetNames[0]];
        if (kind === "balance") return normalizeBalanceWorksheet(sheet);
        return XLSX.utils.sheet_to_json(sheet, { defval: "" })
          .map(row => ({
            ...row,
            Compte: normalizeAccountCode(row.Compte || row.compte || row.CompteNum || row.compteNum || ""),
          }));
      }

      throw new Error("Format non pris en charge : " + ext);
    }

    const fecRows = await parseFile(closure.files?.fec?.storagePath);
    const usingFec = fecRows.length > 0;
    const balanceRows = usingFec
      ? buildBalanceFromFec(fecRows)
      : await parseFile(closure.files?.balance?.storagePath, "balance");
    const grandLivreRows = usingFec
      ? fecRows
      : await parseFile(closure.files?.grandLivre?.storagePath);

    const amortissementRowsFromFile = await parseFile(closure.files?.amortissements?.storagePath);
    const empruntRowsFromFile = await parseFile(closure.files?.emprunt?.storagePath);

    const amortissementRows = amortissementRowsFromFile.length
      ? amortissementRowsFromFile
      : Array.isArray(closure.amortissements)
        ? closure.amortissements
        : [];

    const empruntRows = empruntRowsFromFile.length
      ? empruntRowsFromFile
      : Array.isArray(closure.emprunt)
        ? closure.emprunt
        : [];

    let controls = [];
    let anomalies = [];

    if (usingFec) {
      controls.push({ type: "fec_loaded", label: "FEC chargé", count: fecRows.length });
      controls.push({ type: "balance_rebuilt_from_fec", label: "Balance reconstruite depuis le FEC", count: balanceRows.length });
    }

    if (balanceRows.length) controls.push({ type: "balance_loaded", label: usingFec ? "Balance reconstruite depuis le FEC" : "Balance chargée", count: balanceRows.length });
    else anomalies.push({ type: "missing_balance", label: usingFec ? "FEC non exploitable pour reconstruire la balance" : "Balance absente ou non exploitable", level: "warning" });

    if (grandLivreRows.length) controls.push({ type: "grand_livre_loaded", label: usingFec ? "Écritures FEC chargées" : "Grand livre chargé", count: grandLivreRows.length });
    else anomalies.push({ type: "missing_grand_livre", label: "Grand livre absent ou non exploitable", level: "warning" });

    if (amortissementRows.length) controls.push({ type: "amortissements_loaded", label: "Tableau d'amortissement chargé", count: amortissementRows.length });
    if (empruntRows.length) controls.push({ type: "emprunt_loaded", label: "Tableau d'emprunt chargé", count: empruntRows.length });

    const detected = detectAccountingEntries(
      balanceRows,
      grandLivreRows,
      amortissementRows,
      empruntRows,
      closure
    ) || {};

    const accountingResultSummary = computeAccountingResultSummary(balanceRows);

    controls = [
      ...controls,
      ...(detected.controls || [])
    ];

    anomalies = [
      ...anomalies,
      ...(detected.anomalies || [])
    ];

    const correctionId = correctionKey || "general";

    await closureRef.set(cleanFirestoreObject({
      balance: balanceRows,
      fec: [],
      fecSummary: usingFec ? {
        rows: fecRows.length,
        fecRows: fecRows.length,
        balanceRows: balanceRows.length,
        grandLivreRows: grandLivreRows.length,
        anomaliesCount: anomalies.length,
        parsed: true
      } : (closure.fecSummary || null),
      importMode: usingFec ? "fec" : "balance_grand_livre",
      grandLivre: usingFec ? [] : grandLivreRows,
      amortissements: amortissementRows,
      emprunt: empruntRows,
      accountingResultSummary,
      controls,
      anomalies,
      scoreCorrections: {
        ...(closure.scoreCorrections || {}),
        [correctionId]: {
          status: "corrected",
          label: correctionId,
          correctedAt: new Date().toISOString()
        }
      },
      scoreQualite: null,
      scoreQuality: null,
      updatedAt: admin.firestore.FieldValue.serverTimestamp()
    }), { merge: true });

    return res.json({
      ok: true,
      correctionKey: correctionId,
      importMode: usingFec ? "fec" : "balance_grand_livre",
      fecRows: usingFec ? fecRows.length : 0,
      balanceRows: balanceRows.length,
      grandLivreRows: grandLivreRows.length,
      amortissementRows: amortissementRows.length,
      empruntRows: empruntRows.length,
      controls: controls.length,
      anomalies: anomalies.length,
      entriesDetectedButNotApplied: (detected.entries || []).length
    });

  } catch (error) {
    console.error("parseScoreCorrectionFiles error:", error);
    return res.status(500).json({ error: "Erreur correction score uniquement." });
  }
});

function extractOpenAiText(data) {
  if (data.output_text) return data.output_text;

  const parts = [];

  (data.output || []).forEach(item => {
    (item.content || []).forEach(content => {
      if (content.type === "output_text" && content.text) {
        parts.push(content.text);
      } else if (typeof content.text === "string") {
        parts.push(content.text);
      }
    });
  });

  return parts.join("\n").trim();
}

function parseOpenAiJson(data) {
  const text = extractOpenAiText(data);

  try {
    return JSON.parse(text);
  } catch (e) {
    const start = text.indexOf("{");
    const end = text.lastIndexOf("}");

    if (start !== -1 && end !== -1 && end > start) {
      return JSON.parse(text.slice(start, end + 1));
    }

    throw e;
  }
}

function fallbackAffectation(resultType, resultAmount) {
  const amount = Number(resultAmount || 0);

  if (resultType === "loss") {
    return {
      recommendation: "loss",
      reserveAmount: 0,
      carryForwardAmount: 0,
      dividendAmount: 0,
      lossCarryForwardAmount: amount,
      explanation: "La perte doit être affectée en report à nouveau débiteur.",
      warnings: ["Contrôler l'existence éventuelle de pertes antérieures et la situation des capitaux propres."],
      pvJustification: "L'Assemblée Générale décide d'affecter la perte de l'exercice en report à nouveau débiteur."
    };
  }

  const reserve = Math.round(amount * 0.05 * 100) / 100;
  const carry = Math.round((amount - reserve) * 100) / 100;

  return {
    recommendation: "prudent",
    reserveAmount: reserve,
    carryForwardAmount: carry,
    dividendAmount: 0,
    lossCarryForwardAmount: 0,
    explanation: "Affectation prudente proposée : une part en réserve, le solde en report à nouveau afin de renforcer les capitaux propres.",
    warnings: ["Vérifier les statuts, les réserves obligatoires et la trésorerie avant toute distribution."],
    pvJustification: "L'Assemblée Générale décide d'affecter le bénéfice en réserve et en report à nouveau afin de renforcer la situation financière de la société."
  };
}

exports.aiAffectationResultat = onRequest(
  { secrets: ["OPENAI_API_KEY"] },
  async (req, res) => {
    setCors(res);

    if (req.method === "OPTIONS") return res.status(204).send("");
    if (req.method !== "POST") return res.status(405).json({ error: "Method not allowed" });

    try {
      const { uid, closureId, resultType, resultAmount, currentAllocation } = req.body || {};
      if (!uid || !closureId) return res.status(400).json({ error: "uid ou closureId manquant." });

      const db = admin.firestore();
      const snap = await db.collection("users").doc(uid).collection("closures").doc(closureId).get();
      if (!snap.exists) return res.status(404).json({ error: "Clôture introuvable." });

      const closure = snap.data() || {};
      const amount = Number(resultAmount || 0);

      const fallback = fallbackAffectation(resultType, amount);
      if (!amount) return res.json({ ok: true, ...fallback });

      const prompt = `
Tu es un assistant de clôture comptable français.

Objectif :
Proposer une affectation du résultat claire, prudente et exploitable.

Données :
- Société : ${closure.companyName || "Non renseignée"}
- Exercice : ${closure.startDate || "?"} au ${closure.endDate || "?"}
- Nature du résultat : ${resultType === "loss" ? "perte" : "bénéfice"}
- Montant : ${amount}
- Affectation actuelle : ${JSON.stringify(currentAllocation || {})}
- Forme juridique : ${getLegalForm(closure) || "Non renseignée"}
- Activité : ${closure.activity || closure.activite || "Non renseignée"}
- Régime TVA : ${closure.vatRegime || closure.regimeTva || "Non renseigné"}

Contraintes :
- Réponds uniquement en JSON valide.
- Ne donne pas de conseil juridique définitif.
- Ne propose pas de dividendes si la prudence impose de renforcer les capitaux propres.
- Si perte : affectation en report à nouveau débiteur.
- Si bénéfice : privilégier une affectation prudente sauf indication contraire.
- Explique clairement l'impact de l'activité et du régime TVA uniquement si cela apporte une vraie valeur métier.

Format JSON attendu :
{
  "recommendation":"prudent|report|distribution|loss",
  "reserveAmount":0,
  "carryForwardAmount":0,
  "dividendAmount":0,
  "lossCarryForwardAmount":0,
  "explanation":"texte court",
  "warnings":["point 1","point 2"],
  "pvJustification":"phrase professionnelle pour le PV"
}
`;

      const response = await fetch("https://api.openai.com/v1/responses", {
        method: "POST",
        headers: {
          "Authorization": `Bearer ${process.env.OPENAI_API_KEY}`,
          "Content-Type": "application/json"
        },
        body: JSON.stringify({
          model: "gpt-4.1-mini",
          input: prompt,
          text: {
            format: {
              type: "json_object"
            }
          }
        })
      });

      const data = await response.json();

      if (!response.ok) {
        console.error("OpenAI error:", data);
        return res.json({ ok: true, fallback: true, ...fallback });
      }

      let ai;
      try {
        ai = parseOpenAiJson(data);
      } catch (e) {
        console.error("AI JSON parse error:", e, data);
        return res.json({ ok: true, fallback: true, ...fallback });
      }

      return res.json({
        ok: true,
        recommendation: ai.recommendation || fallback.recommendation,
        reserveAmount: Number(ai.reserveAmount || 0),
        carryForwardAmount: Number(ai.carryForwardAmount || 0),
        dividendAmount: Number(ai.dividendAmount || 0),
        lossCarryForwardAmount: Number(ai.lossCarryForwardAmount || 0),
        explanation: ai.explanation || fallback.explanation,
        warnings: Array.isArray(ai.warnings) ? ai.warnings : fallback.warnings,
        pvJustification: ai.pvJustification || fallback.pvJustification
      });

    } catch (error) {
      console.error("aiAffectationResultat error:", error);
      return res.status(500).json({ error: "Erreur IA affectation du résultat." });
    }
  }
);

function compactForAI(value, max = 25) {
  if (!Array.isArray(value)) return [];

  return value.slice(0, max).map(item => ({
    type: item.type || item.key || "",
    title: item.title || item.label || item.libelle || "",
    score: item.score ?? null,
    max: item.max ?? null,
    loss: item.loss ?? null,
    status: item.status || item.level || "",
    detail: item.detail || item.justification || "",
    debit: item.debit || "",
    credit: item.credit || "",
    amount: item.amount || "",
    files: Array.isArray(item.files) ? item.files : []
  }));
}

function fallbackScoreQuality(scoreItems = [], score = 0) {
  const losses = scoreItems
    .filter(i => Number(i.loss || 0) > 0)
    .sort((a, b) => Number(b.loss || 0) - Number(a.loss || 0));

  return {
    summary: score >= 96
      ? "Le dossier est presque finalisé. Les derniers points concernent des contrôles de justification."
      : "Le dossier doit être renforcé avant validation définitive.",
    priorityActions: losses.slice(0, 6).map(i => ({
      title: i.title || i.key || "Contrôle à améliorer",
      action: i.detail || "Contrôle à reprendre et documenter.",
      impact: Number(i.loss || 0),
      filesNeeded: Array.isArray(i.files) ? i.files : [],
      expectedResult: "Point documenté, justificatif ajouté ou écriture corrigée."
    })),
    warnings: [
      "Les recommandations IA doivent être validées avant comptabilisation définitive.",
      "Les justificatifs comptables restent indispensables."
    ],
    finalAdvice: score >= 96
      ? "Faire une revue finale des justificatifs, puis figer le dossier."
      : "Corriger les pertes de points les plus fortes, réimporter les fichiers corrigés si nécessaire, puis relancer le score."
  };
}

exports.aiScoreQualite = onRequest(
  { secrets: ["OPENAI_API_KEY"] },
  async (req, res) => {
    setCors(res);

    if (req.method === "OPTIONS") return res.status(204).send("");
    if (req.method !== "POST") {
      return res.status(405).json({ error: "Method not allowed" });
    }

    try {
      const { uid, closureId, score, scoreItems } = req.body || {};

      if (!uid || !closureId) {
        return res.status(400).json({ error: "uid ou closureId manquant." });
      }

      const db = admin.firestore();
      const snap = await db.collection("users").doc(uid).collection("closures").doc(closureId).get();

      if (!snap.exists) {
        return res.status(404).json({ error: "Clôture introuvable." });
      }

      const closure = snap.data() || {};
      const fallback = fallbackScoreQuality(scoreItems || [], score || 0);

      const importantPrefixes = [
  "408", "418", "4181", "4187", "4686", "4687", "486", "487", "448",
  "471", "472", "455", "23",
  "20", "21", "218", "28", "281", "6811", "675", "775",
  "164", "661", "1688",
  "131", "139", "777",
  "612", "404",
  "445", "44551", "44566", "44571",
  "476", "477", "666", "766",
  "151", "1515", "6815", "6816", "6817", "7815", "491", "397",
  "421", "428", "431", "437", "438", "641", "645"
];
      const relevantBalance = (closure.balance || []).filter(r =>
        importantPrefixes.some(p =>
          String(r.Compte || r.compte || r.CompteNum || r.compteNum || "").replace(/\s/g, "").startsWith(p)
        )
      );

      const relevantGrandLivre = (closure.grandLivre || []).filter(r =>
        importantPrefixes.some(p =>
          String(r.Compte || r.compte || r.CompteNum || r.compteNum || "").replace(/\s/g, "").startsWith(p)
        )
      ).slice(0, 120);

      const aiPayload = {
        companyName: closure.companyName || "",
        exercice: `${closure.startDate || "?"} au ${closure.endDate || "?"}`,
        legalForm: getLegalForm(closure),
        activity: closure.activity || closure.activite || "",
        vatRegime: closure.vatRegime || closure.regimeTva || "",
        score: Number(score || 0),
        scoreItems: compactForAI(scoreItems || [], 40),
        controls: compactForAI(closure.controls || [], 50),
        anomalies: compactForAI(closure.anomalies || [], 50),
        entries: compactForAI(closure.entries || [], 80),
        balanceSensitiveRows: compactForAI(relevantBalance, 120),
        grandLivreSensitiveRows: compactForAI(relevantGrandLivre, 120),
        affectationResult: closure.affectationResult || null,
        extournesN1: closure.extournesN1 || null,
        dossierRevision: closure.dossierRevision || closure.revisionDossier || null
      };

      const prompt = `
Tu es un expert-comptable français spécialisé en clôture comptable.

Mission :
Aider l'utilisateur à récupérer les derniers points manquants du score qualité.

Données du dossier :
${JSON.stringify(aiPayload)}

Règles :
- Réponds uniquement en JSON valide.
- Ne fais pas de généralités.
- Appuie-toi sur les comptes, écritures, anomalies et lignes sensibles fournies.
- Pour chaque point perdu, donne une action concrète.
- Si un compte 471/472 existe, propose le reclassement ou la justification attendue.
- Si un compte 455 existe, demande la justification du solde et des mouvements. Utilise la forme juridique fournie : pour un GIP/GIE/groupement, parle de membres du groupement ; sinon ne déduis jamais un groupement à partir de l'activité « Association ».
- Si un compte 23 existe, demande mise en service, maintien justifié ou reclassement.
- Si une immobilisation sort, demande contrôle VNC, prix de cession et écriture de sortie.
- Si TVA, ICNE, provisions, crédit-bail ou écart de change : indique le contrôle métier à faire.
- Ne propose pas de refaire toute la clôture.
- Style direct, professionnel, exploitable.

Format JSON strict :
{
  "summary":"synthèse courte",
  "priorityActions":[
    {
      "title":"point à traiter",
      "action":"action concrète à faire",
      "impact":0,
      "filesNeeded":["Balance","Grand Livre"],
      "expectedResult":"résultat attendu"
    }
  ],
  "warnings":["alerte métier"],
  "finalAdvice":"conseil final opérationnel"
}
`;

      const response = await fetch("https://api.openai.com/v1/responses", {
        method: "POST",
        headers: {
          "Authorization": `Bearer ${process.env.OPENAI_API_KEY}`,
          "Content-Type": "application/json"
        },
        body: JSON.stringify({
          model: "gpt-4.1-mini",
          input: prompt,
          text: {
            format: { type: "json_object" }
          }
        })
      });

      const data = await response.json();

      if (!response.ok) {
        console.error("OpenAI score error:", data);
        return res.json({ ok: true, fallback: true, ...fallback });
      }

      let ai;
      try {
        ai = parseOpenAiJson(data);
      } catch (e) {
        console.error("AI score JSON parse error:", e, data);
        return res.json({ ok: true, fallback: true, ...fallback });
      }

      return res.json({
        ok: true,
        summary: ai.summary || fallback.summary,
        priorityActions: Array.isArray(ai.priorityActions) ? ai.priorityActions : fallback.priorityActions,
        warnings: Array.isArray(ai.warnings) ? ai.warnings : fallback.warnings,
        finalAdvice: ai.finalAdvice || fallback.finalAdvice
      });

    } catch (error) {
      console.error("aiScoreQualite error:", error);
      return res.status(500).json({ error: "Erreur IA score qualité." });
    }
  }
);

exports.submitFeedback = onRequest(async (req, res) => {
  setCors(res, "Content-Type");

  if (req.method === "OPTIONS") return res.status(204).send("");
  if (req.method !== "POST") {
    return res.status(405).json({ error: "Method not allowed" });
  }

  try {
    const {
      uid,
      userEmail,
      type,
      category,
      title,
      message,
      closureId,
      page,
      screenshotName
    } = req.body || {};

    if (!uid || !userEmail || !type || !title || !message) {
      return res.status(400).json({ error: "Paramètres manquants." });
    }

    if (!["suggestion", "bug"].includes(type)) {
      return res.status(400).json({ error: "Type invalide." });
    }

    const status = type === "suggestion" ? "a_etudier" : "ouvert";

    const docRef = await admin.firestore().collection("feedback").add({
      uid,
      userEmail,
      type,
      category: category || "",
      title: String(title).trim(),
      message: String(message).trim(),
      closureId: closureId || "",
      page: page || "",
      screenshotName: screenshotName || "",
      status,
      statusLabel: type === "suggestion" ? "À l'étude" : "Ouvert",
      createdAt: admin.firestore.FieldValue.serverTimestamp(),
      updatedAt: admin.firestore.FieldValue.serverTimestamp(),
      adminNote: "",
      source: "tableau-de-bord"
    });

    return res.json({
      ok: true,
      feedbackId: docRef.id,
      status,
      statusLabel: type === "suggestion" ? "À l'étude" : "Ouvert"
    });

  } catch (error) {
    console.error("submitFeedback error:", error);
    return res.status(500).json({ error: "Erreur lors de l’enregistrement du retour." });
  }
});

// Active ou vérifie un accès pilote préautorisé dans /pilots.
// Le pilote est lié au premier compte Firebase qui utilise l'email autorisé.
exports.activatePilotAccess = onRequest(async (req, res) => {
  setCors(res);

  if (req.method === "OPTIONS") return res.status(204).send("");
  if (req.method !== "POST") {
    return res.status(405).json({ error: "Method not allowed" });
  }

  try {
    const authHeader = String(req.headers.authorization || "");
    const match = authHeader.match(/^Bearer\s+(.+)$/i);
    if (!match) return res.status(401).json({ error: "Authentification requise." });

    const decoded = await admin.auth().verifyIdToken(match[1]);
    const uid = decoded.uid;
    const email = String(decoded.email || "").trim().toLowerCase();
    if (!email) return res.status(400).json({ error: "Email utilisateur introuvable." });

    const db = admin.firestore();
    const userRef = db.collection("users").doc(uid);
    const now = new Date();

    // Si ce compte est déjà pilote, on vérifie simplement sa date de fin.
    const existingUserSnap = await userRef.get();
    const existingUser = existingUserSnap.exists ? existingUserSnap.data() || {} : {};
    if (existingUser.pilot === true && existingUser.pilotId) {
      const endValue = existingUser.pilotEndsAt;
      const endDate = endValue?.toDate ? endValue.toDate() : (endValue ? new Date(endValue) : null);
      const stillActive = !!endDate && endDate.getTime() > now.getTime();

      if (!stillActive) {
        await userRef.set({
          active: false,
          pilot: false,
          pilotAccess: false,
          pilotExpired: true,
          paymentStatus: "pilot_expired",
          updatedAt: admin.firestore.FieldValue.serverTimestamp(),
        }, { merge: true });
        return res.json({ ok: true, pilot: false, expired: true });
      }

      return res.json({ ok: true, pilot: true, pilotId: existingUser.pilotId, alreadyActivated: true });
    }

    const pilotQuery = await db.collection("pilots")
      .where("email", "==", email)
      .where("active", "==", true)
      .limit(1)
      .get();

    if (pilotQuery.empty) {
      return res.json({ ok: true, pilot: false });
    }

    const pilotDoc = pilotQuery.docs[0];
    const pilotRef = pilotDoc.ref;

    const result = await db.runTransaction(async tx => {
      const freshPilotSnap = await tx.get(pilotRef);
      if (!freshPilotSnap.exists) return { pilot: false };

      const pilot = freshPilotSnap.data() || {};
      const pilotEmail = String(pilot.email || "").trim().toLowerCase();
      if (pilot.active !== true || pilotEmail !== email) return { pilot: false };

      // Une place déjà activée ne peut appartenir qu'au UID qui l'a activée.
      if (pilot.status === "activated" && pilot.uid && pilot.uid !== uid) {
        return { pilot: false, unavailable: true };
      }

      let startedAt = pilot.startedAt?.toDate ? pilot.startedAt.toDate() : null;
      let endsAt = pilot.endsAt?.toDate ? pilot.endsAt.toDate() : null;

      if (!startedAt || !endsAt) {
        const durationDays = Math.max(1, Number(pilot.durationDays) || 30);
        startedAt = now;
        endsAt = new Date(now.getTime() + durationDays * 24 * 60 * 60 * 1000);
      }

      if (endsAt.getTime() <= now.getTime()) {
        tx.set(pilotRef, {
          active: false,
          status: "expired",
          expiredAt: admin.firestore.FieldValue.serverTimestamp(),
          updatedAt: admin.firestore.FieldValue.serverTimestamp(),
        }, { merge: true });
        return { pilot: false, expired: true };
      }

      const pilotNumber = Number(pilot.pilotNumber) || null;
      tx.set(userRef, {
        email,
        active: true,
        plan: "pilot",
        role: "pilot",
        pilot: true,
        pilotAccess: true,
        pilotId: pilotDoc.id,
        pilotNumber,
        pilotStartedAt: admin.firestore.Timestamp.fromDate(startedAt),
        pilotEndsAt: admin.firestore.Timestamp.fromDate(endsAt),
        subscriptionActive: false,
        paymentStatus: "pilot",
        updatedAt: admin.firestore.FieldValue.serverTimestamp(),
      }, { merge: true });

      tx.set(pilotRef, {
        uid,
        status: "activated",
        startedAt: admin.firestore.Timestamp.fromDate(startedAt),
        endsAt: admin.firestore.Timestamp.fromDate(endsAt),
        activatedAt: pilot.activatedAt || admin.firestore.FieldValue.serverTimestamp(),
        updatedAt: admin.firestore.FieldValue.serverTimestamp(),
      }, { merge: true });

      return { pilot: true, pilotId: pilotDoc.id, pilotNumber, endsAt: endsAt.toISOString() };
    });

    return res.json({ ok: true, ...result });
  } catch (error) {
    console.error("activatePilotAccess error:", error);
    return res.status(500).json({ error: "Erreur activation accès pilote." });
  }
});


// ============================================================
// AXE COMPTA — SUIVI PROSPECTION / CABINETS PILOTES
// ============================================================
function marketingCors(res, methods = "POST, OPTIONS") {
  res.set("Access-Control-Allow-Origin", ALLOWED_ORIGIN);
  res.set("Access-Control-Allow-Methods", methods);
  res.set("Access-Control-Allow-Headers", "Content-Type, Authorization");
  res.set("Cache-Control", "no-store");
}

function cleanMarketingValue(value, fallback, maxLength) {
  const v = String(value || fallback || "")
    .trim()
    .replace(/[^\p{L}\p{N}_.\- ]/gu, "-")
    .replace(/\s+/g, "-")
    .slice(0, maxLength);
  return v || fallback;
}

exports.marketingTrack = onRequest(async (req, res) => {
  marketingCors(res, "POST, OPTIONS");
  if (req.method === "OPTIONS") return res.status(204).send("");
  if (req.method !== "POST") return res.status(405).json({ error: "Method not allowed" });

  try {
    const event = String(req.body?.event || "").trim();
    if (!["demo_view", "test_click", "login_click", "assistant_home_click", "landing_view", "tariff_click", "signup"].includes(event)) {
      return res.status(400).json({ error: "Événement invalide." });
    }

    const source = cleanMarketingValue(req.body?.source, "direct", 80);
    const deviceId = cleanMarketingValue(req.body?.deviceId, "", 100);
    const isInternal = !!deviceId && (await admin.firestore().collection("marketingInternalDevices").doc(deviceId).get()).exists;
    const campaign = cleanMarketingValue(req.body?.campaign, "direct", 120);
    const docId = `${isInternal ? "internal__" : ""}${source}__${campaign}`.slice(0, 220);
    const ref = admin.firestore().collection("marketingStats").doc(docId);

    if(event === "signup") {
      const match=String(req.headers.authorization||"").match(/^Bearer\s+(.+)$/i);
      if(!match)return res.status(401).json({error:"Authentification requise"});
      const decoded=await admin.auth().verifyIdToken(match[1]);
      const account=await admin.auth().getUser(decoded.uid);
      if(Date.now()-Date.parse(account.metadata.creationTime)>3600000)return res.json({ok:true});
      const db=admin.firestore(), marker=db.collection("marketingAcquisitions").doc(decoded.uid);
      await db.runTransaction(async tx=>{if((await tx.get(marker)).exists)return;tx.set(marker,{source,campaign,internal:isInternal});tx.set(ref,{source,campaign,internal:isInternal,signups:admin.firestore.FieldValue.increment(1),lastActivity:admin.firestore.FieldValue.serverTimestamp()},{merge:true});});
      return res.json({ok:true});
    }
    const increments = {
      landing_view: { landingViews: admin.firestore.FieldValue.increment(1) },
      tariff_click: { tariffClicks: admin.firestore.FieldValue.increment(1) },
      demo_view: { demoViews: admin.firestore.FieldValue.increment(1) },
      test_click: { testClicks: admin.firestore.FieldValue.increment(1) },
      login_click: { loginClicks: admin.firestore.FieldValue.increment(1) },
      assistant_home_click: { homeClicks: admin.firestore.FieldValue.increment(1) },
    };

    await ref.set({
      source,
      campaign,
      internal: isInternal,
      ...increments[event],
      lastEvent: event,
      lastActivity: admin.firestore.FieldValue.serverTimestamp(),
      updatedAt: admin.firestore.FieldValue.serverTimestamp(),
    }, { merge: true });

    return res.json({ ok: true });
  } catch (error) {
    console.error("marketingTrack error:", error);
    return res.status(500).json({ error: "Erreur suivi marketing." });
  }
});

exports.marketingStats = onRequest(async (req, res) => {
  marketingCors(res, "GET, OPTIONS");
  if (req.method === "OPTIONS") return res.status(204).send("");
  if (req.method !== "GET") return res.status(405).json({ error: "Method not allowed" });

  try {
    const authHeader = String(req.headers.authorization || "");
    const match = authHeader.match(/^Bearer\s+(.+)$/i);
    if (!match) return res.status(401).json({ error: "Authentification requise." });

    const decoded = await admin.auth().verifyIdToken(match[1]);
    const userSnap = await admin.firestore().collection("users").doc(decoded.uid).get();
    const user = userSnap.exists ? (userSnap.data() || {}) : {};

    const allowed =
      user.role === "admin" ||
      user.role === "superadmin" ||
      user.developerAccess === true ||
      user.admin === true;

    if (!allowed) return res.status(403).json({ error: "Accès administrateur requis." });

    const snap = await admin.firestore().collection("marketingStats")
      .orderBy("lastActivity", "desc").limit(1000).get();

    const rows = snap.docs.map(doc => {
      const d = doc.data() || {};
      return {
        source: d.source || "direct",
        campaign: d.campaign || "direct",
        internal: d.internal === true,
        homeClicks: Number(d.homeClicks || 0),
        landingViews: Number(d.landingViews || 0),
        tariffClicks: Number(d.tariffClicks || 0),
        signups: Number(d.signups || 0),
        paidClients: Number(d.paidClients || 0),
        soloSales: Number(d.soloSales || 0),
        expertSales: Number(d.expertSales || 0),
        cabinetSales: Number(d.cabinetSales || 0),
        extraSales: Number(d.extraSales || 0),
        demoViews: Number(d.demoViews || 0),
        testClicks: Number(d.testClicks || 0),
        loginClicks: Number(d.loginClicks || 0),
        lastActivity: d.lastActivity?.toDate ? d.lastActivity.toDate().toISOString() : null,
      };
    });

    return res.json({ rows });
  } catch (error) {
    console.error("marketingStats error:", error);
    return res.status(401).json({ error: "Session administrateur invalide." });
  }
});

// Identification volontaire des appareils internes (administrateur uniquement).
exports.marketingRegisterDevice = onRequest(async (req, res) => {
  marketingCors(res, "POST, OPTIONS");
  if (req.method === "OPTIONS") return res.status(204).send("");
  if (req.method !== "POST") return res.status(405).json({ error: "Méthode non autorisée" });
  try {
    const match = String(req.headers.authorization || "").match(/^Bearer\s+(.+)$/i);
    if (!match) return res.status(401).json({ error: "Connexion requise" });
    const decoded = await admin.auth().verifyIdToken(match[1]);
    const snap = await admin.firestore().collection("users").doc(decoded.uid).get();
    const u = snap.data() || {};
    if (!(u.role === "admin" || u.role === "superadmin" || u.developerAccess === true || u.admin === true)) return res.status(403).json({ error: "Administrateur requis" });
    const id = String(req.body?.deviceId || "").trim();
    if (!/^[a-zA-Z0-9_-]{20,100}$/.test(id)) return res.status(400).json({ error: "Identifiant appareil invalide" });
    const label = String(req.body?.label || "Mon appareil").slice(0, 60);
    await admin.firestore().collection("marketingInternalDevices").doc(id).set({ label, registeredBy: decoded.uid, registeredAt: admin.firestore.FieldValue.serverTimestamp() }, { merge: true });
    return res.json({ ok: true });
  } catch (e) { console.error("marketingRegisterDevice", e); return res.status(500).json({ error: "Enregistrement impossible" }); }
});

exports.syncStripeSubscription = onRequest(
  { secrets: ["STRIPE_SECRET_KEY"] },
  async (req, res) => {
    setCors(res);

    if (req.method === "OPTIONS") return res.status(204).send("");
    if (req.method !== "POST") {
      return res.status(405).json({ error: "Method not allowed" });
    }

    try {
      const { uid } = req.body || {};
      if (!uid) return res.status(400).json({ error: "uid manquant." });

      const db = admin.firestore();
      const userRef = db.collection("users").doc(uid);
      const userSnap = await userRef.get();

      if (!userSnap.exists) {
        return res.status(404).json({ error: "Utilisateur introuvable." });
      }

      const user = userSnap.data() || {};

      // Un pilote actif n'a pas d'abonnement Stripe : ne jamais écraser ses droits.
      if (user.pilot === true && user.plan === "pilot") {
        const endValue = user.pilotEndsAt;
        const endDate = endValue?.toDate ? endValue.toDate() : (endValue ? new Date(endValue) : null);
        const stillActive = !!endDate && endDate.getTime() > Date.now();

        if (stillActive) {
          return res.json({ ok: true, synced: false, pilot: true, reason: "Accès pilote actif." });
        }

        await userRef.set({
          active: false,
          pilot: false,
          pilotAccess: false,
          pilotExpired: true,
          paymentStatus: "pilot_expired",
          updatedAt: admin.firestore.FieldValue.serverTimestamp(),
        }, { merge: true });

        return res.json({ ok: true, synced: false, pilot: false, expired: true, reason: "Accès pilote expiré." });
      }

      const stripe = new Stripe(process.env.STRIPE_SECRET_KEY);

      const customerId = user.stripeCustomerId;

      if (!customerId) {
        return res.json({ ok: true, synced: false, reason: "Aucun customer Stripe." });
      }

      const subscriptions = await stripe.subscriptions.list({
        customer: customerId,
        status: "all",
        limit: 100,
      });

      let hasCabinet = false;
      let hasExpert = false;
      let extraCollabCount = 0;
      let mainSubscriptionId = user.stripeSubscriptionId || null;

      for (const sub of subscriptions.data || []) {
        const isActive = ["active", "trialing"].includes(sub.status);
        if (!isActive) continue;

        const priceIds = (sub.items?.data || [])
          .map(item => item.price?.id)
          .filter(Boolean);

        if (priceIds.includes(PRICE_CABINET_399)) {
          hasCabinet = true;
          mainSubscriptionId = sub.id;
        }

        if (priceIds.includes(PRICE_EXPERT_149)) {
          hasExpert = true;
          mainSubscriptionId = sub.id;
        }

        if (priceIds.includes(PRICE_EXTRA_COLLAB_129)) {
          extraCollabCount += 1;
        }
      }

      const updateData = {
        active: hasCabinet || hasExpert || user.hasSoloPurchase === true,
        subscriptionActive: hasCabinet || hasExpert,
        cabinetExtraLicenses: extraCollabCount,
        subscriptionUpdatedAt: admin.firestore.FieldValue.serverTimestamp(),
      };

      if (hasCabinet) {
        updateData.plan = "cabinet";
        updateData.cabinetOwner = true;
        updateData.cabinetMember = false;
        updateData.role = "owner";
        updateData.paymentStatus = "active";
        updateData.stripeSubscriptionId = mainSubscriptionId;
        updateData["cabinetSetup.status"] = "active";
        updateData["cabinetSetup.includedLicenses"] = user.cabinetSetup?.includedLicenses || 3;
      } else if (hasExpert) {
        updateData.plan = "expert";
        updateData.paymentStatus = "active";
        updateData.stripeSubscriptionId = mainSubscriptionId;
      } else if (user.hasSoloPurchase === true) {
        updateData.plan = "solo";
        updateData.paymentStatus = "paid";
        updateData.subscriptionActive = false;
      } else {
        updateData.plan = "";
        updateData.paymentStatus = "inactive";
        updateData.subscriptionActive = false;
        updateData.cabinetOwner = false;
      }

      await userRef.set(updateData, { merge: true });

      return res.json({
        ok: true,
        synced: true,
        hasCabinet,
        hasExpert,
        extraCollabCount,
      });

    } catch (error) {
      console.error("syncStripeSubscription error:", error);
      return res.status(500).json({ error: "Erreur synchronisation abonnement Stripe." });
    }
  }
);

exports.createCustomerPortalSession = onRequest(
  { secrets: ["STRIPE_SECRET_KEY"] },
  async (req, res) => {
    setCors(res);

    if (req.method === "OPTIONS") return res.status(204).send("");
    if (req.method !== "POST") {
      return res.status(405).json({ error: "Method not allowed" });
    }

    try {
      const { uid, returnUrl } = req.body || {};
      if (!uid) return res.status(400).json({ error: "uid manquant." });

      const db = admin.firestore();
      const userSnap = await db.collection("users").doc(uid).get();

      if (!userSnap.exists) {
        return res.status(404).json({ error: "Utilisateur introuvable." });
      }

      const user = userSnap.data() || {};
      const customerId = user.stripeCustomerId;

      if (!customerId) {
        return res.status(400).json({
          error: "Aucun client Stripe trouvé pour ce compte.",
        });
      }

      const stripe = new Stripe(process.env.STRIPE_SECRET_KEY);

      const session = await stripe.billingPortal.sessions.create({
        customer: customerId,
        return_url: returnUrl || `${ALLOWED_ORIGIN}/tableau-de-bord.html`,
      });

      return res.json({ ok: true, url: session.url });

    } catch (error) {
      console.error("createCustomerPortalSession error:", error);
      return res.status(500).json({
        error: "Erreur création portail Stripe.",
      });
    }
  }
);

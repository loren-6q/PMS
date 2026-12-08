const { onRequest, onCall, HttpsError } = require("firebase-functions/v2/https");
const { onTaskDispatched } = require("firebase-functions/v2/tasks");
const { defineSecret } = require("firebase-functions/params");
const { getFunctions } = require("firebase-admin/functions");
const admin = require("firebase-admin");
const axios = require("axios");
const { GoogleGenAI, Type, ThinkingLevel } = require("@google/genai");
const crypto = require("crypto");

if (!admin.apps.length) {
    admin.initializeApp();
}
const db = admin.firestore();
const APP_ID = "hotel-pms-v1";

const telegramToken = defineSecret("TELEGRAM_BOT_TOKEN");
const geminiApiKey = defineSecret("GEMINI_API_KEY");
const stripeSecret = defineSecret("STRIPE_SECRET_KEY");

const STRIPE_ZERO_DECIMAL = new Set(["BIF", "CLP", "DJF", "GNF", "JPY", "KMF", "KRW", "MGA", "PYG", "RWF", "UGX", "VND", "VUV", "XAF", "XOF", "XPF"]);
const STRIPE_THREE_DECIMAL = new Set(["BHD", "IQD", "JOD", "KWD", "OMR", "TND"]);

function getStripeClient() {
    const key = sanitizeSecret(stripeSecret.value());
    if (!key) {
        throw new HttpsError("failed-precondition", "STRIPE_SECRET_KEY secret is not configured.");
    }
    return require("stripe")(key);
}

function getCurrencyFactor(currency = "THB") {
    const code = String(currency || "THB").toUpperCase().trim();
    if (STRIPE_ZERO_DECIMAL.has(code)) return 1;
    if (STRIPE_THREE_DECIMAL.has(code)) return 1000;
    return 100;
}

function toStripeUnitAmount(amount, currency = "THB") {
    const num = Number(amount);
    if (!Number.isFinite(num) || num <= 0) return 0;
    const factor = getCurrencyFactor(currency);
    return Math.round(num * factor);
}

function fromStripeUnitAmount(unitAmount, currency = "THB") {
    const num = Number(unitAmount);
    if (!Number.isFinite(num)) return 0;
    const factor = getCurrencyFactor(currency);
    return Number((num / factor).toFixed(factor === 1 ? 0 : factor === 1000 ? 3 : 2));
}

function generateGuaranteeToken() {
    return crypto.randomBytes(24).toString("hex");
}

function timingSafeEqualStr(a, b) {
    if (typeof a !== "string" || typeof b !== "string" || !a || !b) return false;
    const bufA = Buffer.from(a);
    const bufB = Buffer.from(b);
    if (bufA.length !== bufB.length) return false;
    return crypto.timingSafeEqual(bufA, bufB);
}

function staffColRef() {
    return db.collection("artifacts").doc(APP_ID).collection("public").doc("data").collection("staff");
}

function propDocRef(propId) {
    return db.collection("artifacts").doc(APP_ID).collection("public").doc("data").collection("properties").doc(toCanonicalProp(propId));
}

function extractSafePaymentMethodCard(pm, source = "stripe") {
    if (!pm || typeof pm !== "object") return null;
    const card = pm.card || {};
    return {
        brand: String(card.brand || "card").toLowerCase(),
        last4: String(card.last4 || ""),
        expMonth: Number(card.exp_month) || null,
        expYear: Number(card.exp_year) || null,
        country: card.country ? String(card.country).toUpperCase() : "",
        funding: card.funding ? String(card.funding) : "",
        savedAt: new Date().toISOString(),
        source
    };
}

function extractChannexGuarantee(booking, rawBody) {
    const g = booking?.guarantee || rawBody?.raw_message?.guarantee || rawBody?.guarantee || null;
    if (!g || typeof g !== "object") return null;

    const rawNum = String(g.card_number || "").replace(/\s+/g, "");
    const digitsOnly = rawNum.replace(/\D/g, "");
    const last4 = digitsOnly.length >= 4 ? digitsOnly.slice(-4) : "";

    let expMonth = null;
    let expYear = null;
    const rawExp = String(g.expiration_date || g.exp_date || "").trim();
    const expMatch = rawExp.match(/^(\d{1,2})\s*[\/\-]\s*(\d{2,4})$/);
    if (expMatch) {
        expMonth = parseInt(expMatch[1], 10);
        const rawYr = parseInt(expMatch[2], 10);
        expYear = rawYr < 100 ? 2000 + rawYr : rawYr;
    }

    const token = cleanMaskedPii(g.stripe_payment_method_id || g.payment_method_id || g.token || g.meta?.stripe_payment_method_id || g.meta?.token);
    const meta = {
        brand: String(g.card_type || g.brand || g.card_brand || "card").toLowerCase(),
        last4,
        expMonth,
        expYear,
        isVirtual: Boolean(g.is_virtual),
        hasToken: Boolean(token)
    };
    return { meta, token };
}

async function ensureStripeCustomerForBooking(stripe, bookingId, bookingData) {
    if (bookingData?.stripeCustomerId) {
        return bookingData.stripeCustomerId;
    }
    const fullName = `${bookingData?.firstName || ""} ${bookingData?.lastName || ""}`.trim() || "Guest";
    const customer = await stripe.customers.create({
        name: fullName,
        email: cleanMaskedPii(bookingData?.email) || undefined,
        phone: cleanMaskedPii(bookingData?.phone) || undefined,
        metadata: {
            bookingId: String(bookingId || ""),
            bookId: String(bookingData?.bookId || ""),
            property: String(bookingData?.property || "")
        }
    });
    return customer.id;
}

function toCanonicalProp(raw) {
    if (!raw) return "";
    return String(raw).trim().toLowerCase();
}

const SOURCE_TO_3LETTER = {
    "booking.com": "bdc",
    hostelworld: "hwl",
    agoda: "ago",
    airbnb: "abb",
    expedia: "exp",
    ctrip: "trp",
    "trip.com": "trp"
};

function sanitizeSecret(secret) {
    return secret ? secret.trim() : "";
}

function sanitizeName(name) {
    if (!name) return "";
    return name
        .normalize("NFD")
        .replace(/[\u0300-\u036f]/g, "")
        .replace(/[^a-zA-Z\s]/g, "")
        .replace(/\s+/g, " ")
        .trim()
        .toUpperCase();
}

function preserveExactName(name) {
    if (name === null || name === undefined) return "";
    return String(name)
        .normalize("NFC")
        .replace(/[\u0000-\u001F\u007F]/g, " ")
        .replace(/\s+/g, " ")
        .trim();
}

function cleanMaskedPii(val) {
    if (val === null || val === undefined) return "";
    const str = String(val).trim();
    if (!str || str === "***") return "";
    return str;
}

function formatMoneyWithCurrency(amount, currency = "THB") {
    const code = String(currency || "THB").toUpperCase();
    const prefix = code === "THB" ? "฿" : `${code} `;
    const val = Number(amount || 0);
    return `${prefix}${val.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

function cleanChannexGuestNotes(rawNotes) {
    const str = cleanMaskedPii(rawNotes);
    if (!str) return "";
    const NOISE_PATTERNS = [
        /^\*{1,}\s*THIS RESERVATION HAS BEEN PRE-PAID\s*\*{1,}$/i,
        /^THIS RESERVATION HAS BEEN PRE-PAID$/i,
        /^Reservation has a cancellation grace period\b/i,
        /^Do not charge if cancelled before\b/i,
        /^BOOKING NOTE\s*:\s*Payment charge is\b/i,
        /^Meal Plan(?:\s+for\s+Room\s+[^:]+)?\s*:/i,
        /^Smoking Preference(?:\s+for\s+Room\s+[^:]+)?\s*:/i,
        /^Payment Collect\s*:/i,
        /^OTA Commission\s*:/i,
        /^Guest Paid\s*:/i,
        /^Payment Due\s*:/i,
        /^Balance Due\s*:/i,
        /^Deposit Paid\s*:/i,
        /^Amount Paid\s*:/i,
        /^Booked On\s*:/i,
        /^Rooms?\s*:/i,
        /^Arrival Time\s*:/i,
        /^Room Occupants\s*:/i,
        /^Category\s*:/i,
        /^There is no meal option with this room\.?$/,
        /^Non-Smoking$/i
    ];
    const seen = new Set();
    const kept = [];
    for (const rawLine of str.split(/\r?\n/)) {
        const line = rawLine.trim();
        if (!line) continue;
        if (NOISE_PATTERNS.some(re => re.test(line))) continue;
        const key = line.toLowerCase();
        if (seen.has(key)) continue;
        seen.add(key);
        kept.push(line);
    }
    return kept.join("\n");
}

function buildOriginalSnapshotBlock({
    src,
    refId,
    bookDate,
    inDate,
    outDate,
    roomType,
    unitsCount,
    guestPax,
    eta,
    grossAmt,
    netAmt,
    commissionAmt,
    currency,
    policy,
    country,
    otherGuests,
    addons,
    guestNotes
}) {
    const nightsCount = (inDate && outDate && inDate < outDate)
        ? Math.max(1, Math.round((new Date(outDate + "T12:00:00Z") - new Date(inDate + "T12:00:00Z")) / 86400000))
        : 1;
    const totalNum = Number(grossAmt || 0);
    const commNum = Number(commissionAmt || 0);
    const netNum = (netAmt !== undefined && netAmt !== null) ? Number(netAmt) : Math.max(0, totalNum - commNum);
    const avgNightly = totalNum > 0 ? totalNum / nightsCount : 0;
    const units = Math.max(1, Number(unitsCount || 1));

    const headerDate = bookDate ? ` ${bookDate}` : "";
    const roomLine = [
        `${roomType || "Standard"}${units > 1 ? ` x${units}` : ""}`,
        `Pax: ${guestPax || 1}`,
        eta ? `ETA: ${eta}` : ""
    ].filter(Boolean).join(" | ");

    const finParts = [
        `Total: ${formatMoneyWithCurrency(totalNum, currency)}`,
        `Original Net: ${formatMoneyWithCurrency(netNum, currency)}`
    ];
    if (commNum > 0) finParts.push(`KP/Deposit: ${formatMoneyWithCurrency(commNum, currency)}`);

    const lines = [
        `--- ORIGINAL BOOKING${headerDate} ---`,
        `${String(src || "other").toUpperCase()} ${refId || "--"}`,
        `${inDate || "--"} -> ${outDate || "--"} (${nightsCount} nt${nightsCount === 1 ? "" : "s"})`,
        roomLine,
        finParts.join(" | "),
        `Average Nightly Price: ${formatMoneyWithCurrency(avgNightly, currency)}`
    ];

    const metaParts = [];
    if (policy && policy !== "UNKNOWN") metaParts.push(`Policy: ${policy}`);
    if (country) metaParts.push(`Nationality: ${country}`);
    if (metaParts.length > 0) lines.push(metaParts.join(" | "));
    if (otherGuests) lines.push(`Other Guests: ${otherGuests}`);
    if (addons) lines.push(`Add-ons: ${addons}`);
    if (guestNotes) lines.push(`Guest Notes: ${guestNotes}`);

    return lines.join("\n");
}

function upsertSnapshotOnce(existingNotes, snapshotBlock) {
    const base = String(existingNotes || "").trim();
    if (
        base.includes("--- ORIGINAL BOOKING") ||
        base.includes("--- ORIGINAL OTA BOOKING ---")
    ) {
        return base;
    }
    return base ? `${snapshotBlock}\n\n${base}` : snapshotBlock;
}

async function sendTelegramText(chatId, text, token) {
    try {
        await axios.post(`https://api.telegram.org/bot${token}/sendMessage`, {
            chat_id: chatId,
            text: text,
            parse_mode: "Markdown"
        });
    } catch (e) {
        console.error("Failed to send Telegram message:", e.message);
    }
}

// 0. STRIPE PAYMENT VAULTING, PRE-AUTH HOLDS & CHARGES
exports.createSetupIntent = onCall({ secrets: [stripeSecret] }, async (request) => {
    try {
        const stripe = getStripeClient();
        const setupIntent = await stripe.setupIntents.create({
            payment_method_types: ["card"]
        });
        return { clientSecret: setupIntent.client_secret };
    } catch (error) {
        console.error("Stripe Error:", error);
        throw new HttpsError("internal", error.message);
    }
});

exports.ensureBookingGuaranteeLink = onCall({
    region: "asia-southeast1",
    cors: true
}, async (request) => {
    if (!request.auth) {
        throw new HttpsError("unauthenticated", "Authentication required.");
    }
    const bookingId = String(request.data?.bookingId || "").trim();
    if (!bookingId) {
        throw new HttpsError("invalid-argument", "Missing bookingId.");
    }
    const docRef = staffColRef().doc(bookingId);
    const snap = await docRef.get();
    if (!snap.exists) {
        throw new HttpsError("not-found", "Booking not found.");
    }
    const data = snap.data() || {};
    let token = data.stripeGuaranteeToken;
    if (!token) {
        token = generateGuaranteeToken();
        await docRef.update({ stripeGuaranteeToken: token });
    }
    return { ok: true, token };
});

exports.getBookingCardGuarantee = onCall({
    region: "asia-southeast1",
    cors: true
}, async (request) => {
    const bookingId = String(request.data?.bookingId || "").trim();
    const token = String(request.data?.token || "").trim();
    if (!bookingId || !token) {
        throw new HttpsError("invalid-argument", "Missing booking link parameters.");
    }
    const snap = await staffColRef().doc(bookingId).get();
    if (!snap.exists) {
        throw new HttpsError("not-found", "Reservation not found.");
    }
    const b = snap.data() || {};
    if (!timingSafeEqualStr(b.stripeGuaranteeToken || "", token)) {
        throw new HttpsError("permission-denied", "Invalid or expired card guarantee link.");
    }

    const propId = toCanonicalProp(b.property);
    const propSnap = propId ? await propDocRef(propId).get() : null;
    const prop = propSnap && propSnap.exists ? (propSnap.data() || {}) : {};
    const currency = String(prop.currency || "THB").toUpperCase();
    const publishableKey = cleanMaskedPii(prop.stripePublishableKey) || sanitizeSecret(process.env.STRIPE_PUBLISHABLE_KEY || "");

    const paid = Array.isArray(b.payments)
        ? b.payments.reduce((sum, p) => sum + (Number(p?.amt) || 0), 0)
        : 0;
    const total = Number(b.totalPrice || 0);
    const due = Math.max(0, Number((total - paid).toFixed(2)));
    const nights = (b.checkIn && b.checkOut && b.checkIn < b.checkOut)
        ? Math.max(1, Math.round((new Date(b.checkOut + "T12:00:00Z") - new Date(b.checkIn + "T12:00:00Z")) / 86400000))
        : 1;

    return {
        ok: true,
        propertyId: b.property || propId,
        propertyName: prop.name || b.property || "Property",
        propertyLogo: prop.logoUrl || prop.iconUrl || "",
        currency,
        publishableKey,
        bookingId: snap.id,
        bookId: b.bookId || snap.id,
        guestFirstName: b.firstName || "Guest",
        guestFullName: `${b.firstName || ""} ${b.lastName || ""}`.trim() || "Guest",
        checkIn: b.checkIn || "",
        checkOut: b.checkOut || "",
        nights,
        bookedType: b.bookedType || "Room",
        totalPrice: total,
        amountDue: due,
        hasCardOnFile: Boolean(b.stripePaymentMethodId),
        stripeCard: b.stripeCard || null
    };
});

exports.createBookingSetupIntent = onCall({
    secrets: [stripeSecret],
    region: "asia-southeast1",
    cors: true
}, async (request) => {
    const bookingId = String(request.data?.bookingId || "").trim();
    const token = String(request.data?.token || "").trim();
    if (!bookingId) {
        throw new HttpsError("invalid-argument", "Missing bookingId.");
    }

    const docRef = staffColRef().doc(bookingId);
    const snap = await docRef.get();
    if (!snap.exists) {
        throw new HttpsError("not-found", "Reservation not found.");
    }
    const b = snap.data() || {};

    const hasValidToken = Boolean(token && timingSafeEqualStr(b.stripeGuaranteeToken || "", token));
    if (!hasValidToken && !request.auth) {
        throw new HttpsError("permission-denied", "Unauthorized card setup request.");
    }

    try {
        const stripe = getStripeClient();
        const customerId = await ensureStripeCustomerForBooking(stripe, bookingId, b);
        if (b.stripeCustomerId !== customerId) {
            await docRef.update({ stripeCustomerId: customerId });
        }

        const setupIntent = await stripe.setupIntents.create({
            customer: customerId,
            payment_method_types: ["card"],
            usage: "off_session",
            metadata: {
                bookingId,
                bookId: String(b.bookId || ""),
                property: String(b.property || "")
            }
        });

        const propId = toCanonicalProp(b.property);
        const propSnap = propId ? await propDocRef(propId).get() : null;
        const prop = propSnap && propSnap.exists ? (propSnap.data() || {}) : {};
        const publishableKey = cleanMaskedPii(prop.stripePublishableKey) || sanitizeSecret(process.env.STRIPE_PUBLISHABLE_KEY || "");

        return {
            ok: true,
            clientSecret: setupIntent.client_secret,
            setupIntentId: setupIntent.id,
            customerId,
            publishableKey
        };
    } catch (error) {
        console.error("Stripe SetupIntent Error:", error);
        if (error instanceof HttpsError) throw error;
        throw new HttpsError("internal", error.message);
    }
});

exports.completeBookingCardSetup = onCall({
    secrets: [stripeSecret],
    region: "asia-southeast1",
    cors: true
}, async (request) => {
    const bookingId = String(request.data?.bookingId || "").trim();
    const setupIntentId = String(request.data?.setupIntentId || "").trim();
    const token = String(request.data?.token || "").trim();
    if (!bookingId || !setupIntentId) {
        throw new HttpsError("invalid-argument", "Missing bookingId or setupIntentId.");
    }

    const docRef = staffColRef().doc(bookingId);
    const snap = await docRef.get();
    if (!snap.exists) {
        throw new HttpsError("not-found", "Reservation not found.");
    }
    const b = snap.data() || {};

    const hasValidToken = Boolean(token && timingSafeEqualStr(b.stripeGuaranteeToken || "", token));
    if (!hasValidToken && !request.auth) {
        throw new HttpsError("permission-denied", "Unauthorized card completion request.");
    }

    try {
        const stripe = getStripeClient();
        const setupIntent = await stripe.setupIntents.retrieve(setupIntentId, {
            expand: ["payment_method"]
        });

        if (setupIntent.status !== "succeeded") {
            throw new HttpsError("failed-precondition", `Card verification incomplete (${setupIntent.status}).`);
        }
        if (setupIntent.metadata?.bookingId && setupIntent.metadata.bookingId !== bookingId) {
            throw new HttpsError("permission-denied", "SetupIntent does not belong to this booking.");
        }

        const pmObj = typeof setupIntent.payment_method === "object"
            ? setupIntent.payment_method
            : await stripe.paymentMethods.retrieve(setupIntent.payment_method);
        const paymentMethodId = pmObj.id;
        const customerId = (typeof setupIntent.customer === "string" ? setupIntent.customer : setupIntent.customer?.id)
            || await ensureStripeCustomerForBooking(stripe, bookingId, b);

        if (pmObj.customer !== customerId) {
            await stripe.paymentMethods.attach(paymentMethodId, { customer: customerId });
        }
        await stripe.customers.update(customerId, {
            invoice_settings: { default_payment_method: paymentMethodId }
        });

        const stripeCard = extractSafePaymentMethodCard(pmObj, hasValidToken ? "guest_link" : "front_desk");
        const nowIso = new Date().toISOString();
        const actor = hasValidToken ? "GUEST_STRIPE" : (request.auth?.token?.email || "STAFF").toUpperCase();
        const cardLabel = `${(stripeCard.brand || "card").toUpperCase()} •••• ${stripeCard.last4}`;

        await docRef.update({
            stripeCustomerId: customerId,
            stripePaymentMethodId: paymentMethodId,
            stripeCard,
            badCC: false,
            lastEditedAt: nowIso,
            lastEditedBy: actor,
            auditLog: admin.firestore.FieldValue.arrayUnion({
                ts: nowIso,
                user: actor,
                msg: `Saved card securely in Stripe (${cardLabel}).`
            })
        });

        return {
            ok: true,
            stripeCustomerId: customerId,
            stripePaymentMethodId: paymentMethodId,
            stripeCard
        };
    } catch (error) {
        console.error("Stripe Complete Card Setup Error:", error);
        if (error instanceof HttpsError) throw error;
        throw new HttpsError("internal", error.message);
    }
});

exports.chargeOrHoldBookingCard = onCall({
    secrets: [stripeSecret],
    region: "asia-southeast1",
    cors: true
}, async (request) => {
    if (!request.auth) {
        throw new HttpsError("unauthenticated", "Authentication required.");
    }
    const bookingId = String(request.data?.bookingId || "").trim();
    const mode = request.data?.mode === "hold" ? "hold" : "charge";
    const reqAmount = Number(request.data?.amount);
    const customDesc = String(request.data?.description || "").trim();

    if (!bookingId || !Number.isFinite(reqAmount) || reqAmount <= 0) {
        throw new HttpsError("invalid-argument", "Valid bookingId and positive amount are required.");
    }

    const docRef = staffColRef().doc(bookingId);
    const snap = await docRef.get();
    if (!snap.exists) {
        throw new HttpsError("not-found", "Reservation not found.");
    }
    const b = snap.data() || {};
    if (!b.stripeCustomerId || !b.stripePaymentMethodId) {
        throw new HttpsError("failed-precondition", "No saved Stripe card on file for this booking.");
    }

    const propId = toCanonicalProp(b.property);
    const propSnap = propId ? await propDocRef(propId).get() : null;
    const prop = propSnap && propSnap.exists ? (propSnap.data() || {}) : {};
    const currency = String(prop.currency || "THB").toUpperCase().trim();
    const unitAmount = toStripeUnitAmount(reqAmount, currency);
    if (unitAmount <= 0) {
        throw new HttpsError("invalid-argument", "Amount too small for currency.");
    }

    const actor = (request.auth.token?.email || "STAFF").toUpperCase();
    const nowIso = new Date().toISOString();
    const todayStr = nowIso.split("T")[0];

    try {
        const stripe = getStripeClient();
        const pi = await stripe.paymentIntents.create({
            amount: unitAmount,
            currency: currency.toLowerCase(),
            customer: b.stripeCustomerId,
            payment_method: b.stripePaymentMethodId,
            off_session: true,
            confirm: true,
            capture_method: mode === "hold" ? "manual" : "automatic",
            description: customDesc || `${prop.name || "Hotel"} - ${b.bookId || bookingId} (${mode === "hold" ? "Pre-Auth Hold" : "Charge"})`,
            metadata: {
                bookingId,
                bookId: String(b.bookId || ""),
                property: String(b.property || ""),
                mode
            }
        });

        const actualAmt = fromStripeUnitAmount(unitAmount, currency);

        if (mode === "hold" && pi.status === "requires_capture") {
            const stripeActiveHold = {
                paymentIntentId: pi.id,
                amount: actualAmt,
                currency,
                status: pi.status,
                createdAt: nowIso,
                brand: b.stripeCard?.brand || "card",
                last4: b.stripeCard?.last4 || ""
            };
            await docRef.update({
                stripeActiveHold,
                badCC: false,
                lastEditedAt: nowIso,
                lastEditedBy: actor,
                auditLog: admin.firestore.FieldValue.arrayUnion({
                    ts: nowIso,
                    user: actor,
                    msg: `Stripe Pre-Auth Hold placed: ${currency} ${actualAmt} (${pi.id}).`
                })
            });
            return { ok: true, mode, status: pi.status, paymentIntentId: pi.id, amount: actualAmt, stripeActiveHold };
        }

        if (pi.status === "succeeded") {
            const paymentEntry = {
                date: todayStr,
                amt: actualAmt,
                method: "card",
                stripePaymentIntentId: pi.id
            };
            const nextPayments = [...(Array.isArray(b.payments) ? b.payments : []), paymentEntry];
            await docRef.update({
                payments: nextPayments,
                badCC: false,
                lastEditedAt: nowIso,
                lastEditedBy: actor,
                auditLog: admin.firestore.FieldValue.arrayUnion({
                    ts: nowIso,
                    user: actor,
                    msg: `Stripe Card Charged: ${currency} ${actualAmt} (${pi.id}).`
                })
            });
            return { ok: true, mode: "charge", status: pi.status, paymentIntentId: pi.id, amount: actualAmt, paymentEntry };
        }

        return { ok: false, status: pi.status, msg: `Unexpected Stripe status: ${pi.status}` };
    } catch (error) {
        console.error("Stripe Charge/Hold Error:", error);
        const isDeclined = error?.type === "StripeCardError" || Boolean(error?.code);
        if (isDeclined) {
            await docRef.update({
                badCC: true,
                lastEditedAt: nowIso,
                lastEditedBy: actor,
                auditLog: admin.firestore.FieldValue.arrayUnion({
                    ts: nowIso,
                    user: actor,
                    msg: `Stripe ${mode} declined (${error.code || "card_error"}): ${error.message}`
                })
            });
            return {
                ok: false,
                declined: true,
                code: error.code || "card_error",
                msg: error.message || "Card was declined."
            };
        }
        if (error instanceof HttpsError) throw error;
        throw new HttpsError("internal", error.message);
    }
});

exports.resolveBookingHold = onCall({
    secrets: [stripeSecret],
    region: "asia-southeast1",
    cors: true
}, async (request) => {
    if (!request.auth) {
        throw new HttpsError("unauthenticated", "Authentication required.");
    }
    const bookingId = String(request.data?.bookingId || "").trim();
    const action = request.data?.action === "capture" ? "capture" : "release";
    const reqAmount = request.data?.amount !== undefined && request.data?.amount !== null && request.data?.amount !== ""
        ? Number(request.data.amount)
        : null;

    if (!bookingId) {
        throw new HttpsError("invalid-argument", "Missing bookingId.");
    }

    const docRef = staffColRef().doc(bookingId);
    const snap = await docRef.get();
    if (!snap.exists) {
        throw new HttpsError("not-found", "Reservation not found.");
    }
    const b = snap.data() || {};
    const hold = b.stripeActiveHold;
    if (!hold || !hold.paymentIntentId) {
        throw new HttpsError("failed-precondition", "No active pre-authorization hold found.");
    }

    const currency = String(hold.currency || "THB").toUpperCase();
    const actor = (request.auth.token?.email || "STAFF").toUpperCase();
    const nowIso = new Date().toISOString();
    const todayStr = nowIso.split("T")[0];

    try {
        const stripe = getStripeClient();
        if (action === "capture") {
            const captureParams = {};
            if (reqAmount !== null && Number.isFinite(reqAmount) && reqAmount > 0) {
                captureParams.amount_to_capture = toStripeUnitAmount(reqAmount, currency);
            }
            const pi = await stripe.paymentIntents.capture(hold.paymentIntentId, captureParams);
            const capturedAmt = fromStripeUnitAmount(pi.amount_received || pi.amount, currency);
            const paymentEntry = {
                date: todayStr,
                amt: capturedAmt,
                method: "card",
                stripePaymentIntentId: pi.id
            };
            const nextPayments = [...(Array.isArray(b.payments) ? b.payments : []), paymentEntry];
            await docRef.update({
                payments: nextPayments,
                stripeActiveHold: null,
                badCC: false,
                lastEditedAt: nowIso,
                lastEditedBy: actor,
                auditLog: admin.firestore.FieldValue.arrayUnion({
                    ts: nowIso,
                    user: actor,
                    msg: `Captured Stripe Hold: ${currency} ${capturedAmt} (${pi.id}).`
                })
            });
            return { ok: true, action, amount: capturedAmt, paymentEntry };
        } else {
            await stripe.paymentIntents.cancel(hold.paymentIntentId);
            await docRef.update({
                stripeActiveHold: null,
                lastEditedAt: nowIso,
                lastEditedBy: actor,
                auditLog: admin.firestore.FieldValue.arrayUnion({
                    ts: nowIso,
                    user: actor,
                    msg: `Released Stripe Pre-Auth Hold (${hold.paymentIntentId}).`
                })
            });
            return { ok: true, action };
        }
    } catch (error) {
        console.error("Stripe Resolve Hold Error:", error);
        if (error instanceof HttpsError) throw error;
        throw new HttpsError("internal", error.message);
    }
});

const PASSPORT_OCR_PROMPT = `Analyze this passport biographical page. Extract the fields and return them strictly inside a valid flat JSON object containing:
- firstName: First name only (from Given Names)
- middleName: Any remaining words in Given Names (empty string if none)
- lastName: Surname
- gender: Look at the Sex field, output exactly "M" or "F"
- passportNumber: Document / passport number without spaces
- nationality: Look at Nationality field, output ONLY the 3-letter country code
- dobDay: Strictly 2-digit day of birth
- dobMonth: Strictly 2-digit month of birth
- dobYear: 4-digit year of birth
Output only RAW JSON with no markdown formatting.`;

const PASSPORT_OCR_SCHEMA = {
    type: Type.OBJECT,
    properties: {
        firstName: { type: Type.STRING },
        middleName: { type: Type.STRING },
        lastName: { type: Type.STRING },
        gender: { type: Type.STRING },
        passportNumber: { type: Type.STRING },
        nationality: { type: Type.STRING },
        dobDay: { type: Type.STRING },
        dobMonth: { type: Type.STRING },
        dobYear: { type: Type.STRING }
    }
};

const PASSPORT_OCR_MODELS = ["gemini-3.1-flash-lite", "gemini-4-hydrogen", "gemini-2.5-flash", "gemini-2.5-flash-lite"];

function parsePassportJsonResponse(rawText) {
    const cleaned = String(rawText || "")
        .replace(/`{3}[a-zA-Z]*\n?/gi, "")
        .replace(/`{3}\n?/g, "")
        .trim();

    let parsed;
    try {
        parsed = JSON.parse(cleaned);
    } catch (_) {
        const start = cleaned.indexOf("{");
        const end = cleaned.lastIndexOf("}");
        if (start === -1 || end <= start) {
            throw new Error("OCR response did not contain valid JSON");
        }
        parsed = JSON.parse(cleaned.slice(start, end + 1));
    }

    const genderChar = String(parsed.gender || "M").trim().toUpperCase().charAt(0);
    return {
        firstName: String(parsed.firstName || "").trim(),
        middleName: String(parsed.middleName || "").trim(),
        lastName: String(parsed.lastName || "").trim(),
        gender: genderChar === "F" ? "F" : "M",
        passportNumber: String(parsed.passportNumber || "").toUpperCase().replace(/\s+/g, ""),
        nationality: String(parsed.nationality || "").toUpperCase().trim().slice(0, 3),
        dobDay: String(parsed.dobDay || "").trim().padStart(2, "0").slice(-2).replace(/^00$/, ""),
        dobMonth: String(parsed.dobMonth || "").trim().padStart(2, "0").slice(-2).replace(/^00$/, ""),
        dobYear: String(parsed.dobYear || "").trim()
    };
}

function withTimeout(promise, ms, label, controller) {
    let timer;
    const timeoutPromise = new Promise((_, reject) => {
        timer = setTimeout(() => {
            try { if (controller) controller.abort(); } catch (_) {}
            reject(new Error(`${label} timed out after ${ms}ms`));
        }, ms);
    });
    return Promise.race([promise, timeoutPromise]).finally(() => clearTimeout(timer));
}

async function extractPassportWithGemini(geminiKey, rawImageBase64, defaultMimeType = "image/jpeg", options = {}) {
    const { maxAttemptsPerModel = 2, timeoutMs = 15000 } = options;
    const key = sanitizeSecret(geminiKey);
    if (!key) {
        throw new Error("GEMINI_API_KEY secret is missing or empty.");
    }

    let cleanBase64 = String(rawImageBase64 || "").trim();
    let mimeType = ["image/jpeg", "image/png", "image/webp"].includes(defaultMimeType) ? defaultMimeType : "image/jpeg";
    const dataUrlMatch = cleanBase64.match(/^data:(image\/(?:jpeg|jpg|png|webp));base64,(.+)$/i);
    if (dataUrlMatch) {
        mimeType = dataUrlMatch[1].toLowerCase() === "image/jpg" ? "image/jpeg" : dataUrlMatch[1].toLowerCase();
        cleanBase64 = dataUrlMatch[2];
    }
    if (!cleanBase64) {
        throw new Error("Empty passport image payload.");
    }

    const ai = new GoogleGenAI({
        apiKey: key,
        httpOptions: {
            headers: {
                "User-Agent": "aistudio-build"
            }
        }
    });

    const attemptErrors = [];
    let lastError = null;
    for (const modelName of PASSPORT_OCR_MODELS) {
        for (let attempt = 0; attempt < maxAttemptsPerModel; attempt++) {
            const controller = new AbortController();
            try {
                const config = {
                    responseMimeType: "application/json",
                    responseSchema: PASSPORT_OCR_SCHEMA,
                    abortSignal: controller.signal
                };
                if (modelName === "gemini-4-hydrogen") {
                    config.thinkingConfig = { thinkingLevel: ThinkingLevel.LOW };
                } else if (modelName === "gemini-2.5-flash") {
                    config.thinkingConfig = { thinkingBudget: 0 };
                }

                const response = await withTimeout(
                    ai.models.generateContent({
                        model: modelName,
                        contents: {
                            parts: [
                                { inlineData: { data: cleanBase64, mimeType } },
                                { text: PASSPORT_OCR_PROMPT }
                            ]
                        },
                        config
                    }),
                    timeoutMs,
                    modelName,
                    controller
                );

                const rawText = response && typeof response.text === "string" ? response.text : "";
                if (rawText.trim()) {
                    console.log(`[OCR SUCCESS] Extracted passport using ${modelName}`);
                    return parsePassportJsonResponse(rawText);
                }
                lastError = new Error(`Empty response from ${modelName}`);
                attemptErrors.push(`${modelName}: Empty response`);
            } catch (err) {
                lastError = err;
                const msg = String(err?.message || err || "");
                console.warn(`[OCR ATTEMPT FAILED] (${modelName} attempt ${attempt + 1}): ${msg}`);
                attemptErrors.push(`${modelName}: ${msg.slice(0, 140)}`);

                if (/API_KEY_INVALID|PERMISSION_DENIED|\b403\b/i.test(msg)) {
                    throw err;
                }
                if (/NOT_FOUND|not found|is not supported|\b404\b|GenerateRequestsPerDay|quotaValue|RESOURCE_EXHAUSTED|\b429\b|timed out|abort/i.test(msg)) {
                    break;
                }

                const delayMatch = msg.match(/retry in (\d+(?:\.\d+)?)s/i);
                const waitMs = delayMatch ? Math.ceil(parseFloat(delayMatch[1]) * 1000) + 1000 : 1200;
                if (attempt < maxAttemptsPerModel - 1) {
                    await new Promise(r => setTimeout(r, waitMs));
                }
            }
        }
    }

    if (attemptErrors.length > 0) {
        throw new Error(attemptErrors.join(" | "));
    }
    throw lastError || new Error("Passport OCR service unavailable");
}

// 1. LIGHTNING FAST WEBHOOK
exports.telegramBotWebhook = onRequest({
    secrets: [telegramToken, geminiApiKey],
    region: "asia-southeast1",
    memory: "256MiB",
    timeoutSeconds: 60
}, async (req, res) => {
    try {
        const payload = req.body;
        if (!payload || !payload.message) return res.status(200).send({ ok: true });

        const message = payload.message;
        const chatId = message.chat.id;
        const messageId = message.message_id.toString();
        const botToken = sanitizeSecret(telegramToken.value());

        const dedupeRef = db.collection("system").doc("telegram_cache").collection("processed").doc(messageId);
        const dedupeSnap = await dedupeRef.get();
        if (dedupeSnap.exists) return res.status(200).send({ ok: true });
        await dedupeRef.set({ processedAt: admin.firestore.FieldValue.serverTimestamp() });

        if (message.text && message.text.startsWith("/setproperty")) {
            const propertyName = message.text.split(" ")[1];
            if (!propertyName) {
                await sendTelegramText(chatId, "⚠️ Please specify a property.\n\nExample: `/setproperty PROP`", botToken);
                return res.status(200).send({ ok: true });
            }
            await db.collection("system").doc("chat_mappings").collection("chats").doc(chatId.toString()).set({ property: propertyName.toUpperCase() });
            await sendTelegramText(chatId, `✅ Success! This group chat is now linked to: *${propertyName.toUpperCase()}*`, botToken);
            return res.status(200).send({ ok: true });
        }

        if (message.photo) {
            let captionText = message.caption || "";
            let mediaGroupId = message.media_group_id || null;
            let roomNumber = "";

            if (mediaGroupId) {
                const mgRef = db.collection("system").doc("media_groups").collection("groups").doc(mediaGroupId);
                if (captionText) {
                    roomNumber = captionText.trim();
                    await mgRef.set({ roomNumber: roomNumber, timestamp: admin.firestore.FieldValue.serverTimestamp() });
                } else {
                    await new Promise(r => setTimeout(r, 1000));
                    const mgSnap = await mgRef.get();
                    if (mgSnap.exists) roomNumber = mgSnap.data().roomNumber;
                }
            } else if (captionText) {
                roomNumber = captionText.trim();
            }

            const roomDisplay = roomNumber ? `\n🏷️ *Room Tag:* ${roomNumber}` : "";

            const trackerRef = db.collection("system").doc("passport_queue_tracker");
            const delaySeconds = await db.runTransaction(async (transaction) => {
                const docSnap = await transaction.get(trackerRef);
                const nowSec = Math.floor(Date.now() / 1000);
                let nextRun = nowSec;
                if (docSnap.exists) {
                    const lastScheduled = docSnap.data().lastScheduled || 0;
                    if (lastScheduled >= nowSec) {
                        nextRun = lastScheduled + 6;
                    }
                }
                transaction.set(trackerRef, { lastScheduled: nextRun }, { merge: true });
                return Math.max(0, nextRun - nowSec);
            });

            const queueText = delaySeconds > 0 ? ` (in queue, ~${delaySeconds}s delay)` : "";
            await sendTelegramText(chatId, `📥 Passport queued for processing...${roomDisplay}${queueText}`, botToken);

            const queue = getFunctions().taskQueue("locations/asia-southeast1/functions/processPassportTask");
            await queue.enqueue({
                message: message,
                chatId: chatId,
                roomNumber: roomNumber
            }, {
                scheduleDelaySeconds: delaySeconds
            });

            return res.status(200).send({ ok: true });
        }

        return res.status(200).send({ ok: true });
    } catch (error) {
        console.error("Webhook Global Error:", error);
        return res.status(200).send({ ok: true });
    }
});

// 2. V2 TASK QUEUE
exports.processPassportTask = onTaskDispatched({
    secrets: [telegramToken, geminiApiKey],
    region: "asia-southeast1",
    memory: "1GiB",
    timeoutSeconds: 300,
    rateLimits: {
        maxConcurrentDispatches: 1,
        maxDispatchesPerSecond: 0.2
    }
}, async (req) => {
    const { message, chatId, roomNumber } = req.data;
    const botToken = sanitizeSecret(telegramToken.value());
    const geminiKey = sanitizeSecret(geminiApiKey.value());

    try {
        const photoArray = message.photo;
        const targetPhoto = photoArray.find(p => p.width >= 1000 && p.width <= 1600) || photoArray[photoArray.length - 1];

        const infoResponse = await axios.get(`https://api.telegram.org/bot${botToken}/getFile?file_id=${targetPhoto.file_id}`);
        const filePath = infoResponse.data.result.file_path;
        const fileUrl = `https://api.telegram.org/file/bot${botToken}/${filePath}`;

        const downloadResponse = await axios.get(fileUrl, { responseType: "arraybuffer" });
        const imageBase64 = Buffer.from(downloadResponse.data).toString("base64");

        let guestData = null;
        try {
            guestData = await extractPassportWithGemini(geminiKey, imageBase64, "image/jpeg");
        } catch (ocrErr) {
            await sendTelegramText(chatId, `⚠️ *AI Extraction Failed:*\n\n${ocrErr ? ocrErr.message : "Service Unavailable"}\n\nPlease wait a moment and send the image again.`, botToken);
            return;
        }

        const appId = 'hotel-pms-v1';
        const cleanPassport = (guestData.passportNumber || "").toUpperCase().replace(/\s/g, '');

        if (cleanPassport && cleanPassport.length > 3) {
            const submissionsRef = db.collection("artifacts").doc(appId).collection("public").doc("data").collection("submissions");
            const dupQuery = await submissionsRef.where("passportNumber", "==", cleanPassport).get();
            let isDuplicate = false;
            dupQuery.forEach(docSnap => { if (docSnap.data().status !== 'completed' && docSnap.data().status !== 'failed') isDuplicate = true; });
            if (isDuplicate) {
                await sendTelegramText(chatId, `⚠️ *Duplicate Blocked:* ${guestData.firstName} is already waiting in the Dashboard!`, botToken);
                return;
            }
        }

        let chatProperty = "UNASSIGNED";
        const mappingSnap = await db.collection("system").doc("chat_mappings").collection("chats").doc(chatId.toString()).get();
        if (mappingSnap.exists) chatProperty = mappingSnap.data().property;

        let rawNat = "";
        if (guestData.nationality) rawNat = String(guestData.nationality).toUpperCase().trim();

        const docRef = await db.collection("artifacts").doc(appId).collection("public").doc("data").collection("submissions").add({
            property: chatProperty,
            roomNumber: roomNumber,
            firstName: sanitizeName(guestData.firstName),
            middleName: sanitizeName(guestData.middleName),
            lastName: sanitizeName(guestData.lastName),
            passportNumber: cleanPassport,
            nationality: rawNat,
            dobDay: guestData.dobDay || "",
            dobMonth: guestData.dobMonth || "",
            dobYear: guestData.dobYear || "",
            gender: (guestData.gender || "M").toUpperCase().charAt(0),
            checkoutDate: "",
            phoneNo: "",
            status: "processing",
            chatId: chatId,
            createdAt: admin.firestore.FieldValue.serverTimestamp()
        });

        const roomDisplayFinal = roomNumber ? `\n*Room Tag:* ${roomNumber}` : "";
        const summaryText = `✅ *Passport Processed!*\n*Name:* ${guestData.firstName || ""} ${guestData.lastName || ""}\n*Nat:* ${rawNat || "MISSING"}\n*Passport No:* \`${cleanPassport || "N/A"}\`${roomDisplayFinal}\n⚙ *Pushed to Web Dashboard.*`;

        await sendTelegramText(chatId, summaryText, botToken);
        await new Promise(r => setTimeout(r, 2000));

        try {
            const scraperModule = require("./scraper");
            await scraperModule.executeTM30Submission(appId, docRef.id);
        } catch (err) {
            console.error("Scraper logic error:", err);
        }
    } catch (err) {
        console.error("Worker Execution Error:", err);
        await sendTelegramText(chatId, `❌ *Critical Error:* ${err.message}`, botToken);
    }
});

// 3. CHANNEX.IO 2-WAY WEBHOOK
exports.channexWebhook = onRequest({
    secrets: [stripeSecret],
    region: "asia-southeast1",
    memory: "256MiB",
    cors: true
}, async (req, res) => {
    try {
        const body = req.body || {};
        const chanPropId = body.property_id || body.payload?.property_id || body.raw_message?.property_id || body.booking?.property_id;
        const revId = body.revision_id || body.booking_revision_id || body.payload?.revision_id || body.payload?.booking_revision_id || body.id;
        const channexBookingId = body.booking_id || body.payload?.booking_id || body.booking?.id;

        if (revId) {
            await db.collection("raw_channex_webhooks").doc(String(revId)).set({
                receivedAt: admin.firestore.FieldValue.serverTimestamp(),
                payload: body
            }, { merge: true });
        }

        const appId = 'hotel-pms-v1';
        const propsRef = db.collection("artifacts").doc(appId).collection("public").doc("data").collection("properties");
        const propsSnap = await propsRef.get();

        let targetProperty = null;
        let targetPropId = null;

        propsSnap.forEach(docSnap => {
            const data = docSnap.data();
            if (data.channex && data.channex.apiKey) {
                if (!chanPropId || data.channex.propId === chanPropId) {
                    targetProperty = data;
                    targetPropId = docSnap.id;
                }
            }
        });

        if (!targetProperty || !targetProperty.channex?.apiKey) {
            console.error("Unmapped Channex Property ID:", chanPropId);
            return res.status(200).send({ ok: true, msg: "Property not mapped in PMS" });
        }

        const apiKey = targetProperty.channex.apiKey;
        const channexHost = (targetProperty.channex.env === 'staging' || targetProperty.channex.isStaging)
            ? "staging.channex.io"
            : "app.channex.io";

        const ackRevision = async () => {
            if (revId && revId !== channexBookingId) {
                try {
                    await axios.post(`https://${channexHost}/api/v1/booking_revisions/${revId}/ack`, {}, {
                        headers: { "user-api-key": apiKey }
                    });
                    console.log(`[CHANNEX] Successfully acknowledged revision ${revId} on ${channexHost}`);
                } catch (ackErr) {
                    console.warn(`[CHANNEX] Ack notice for ${revId}:`, ackErr.response?.data || ackErr.message);
                }
            }
        };

        let booking = body.raw_message || body.booking || body.payload?.booking || body.data?.attributes;
        if (!booking || !booking.rooms) {
            if (revId) {
                try {
                    const revRes = await axios.get(`https://${channexHost}/api/v1/booking_revisions/${revId}`, {
                        headers: { "user-api-key": apiKey }
                    });
                    booking = revRes.data?.data?.attributes || booking || body;
                } catch (fetchErr) {
                    console.warn(`[CHANNEX] Could not fetch revision ${revId}, checking direct booking...`);
                }
            }

            if ((!booking || !booking.rooms) && channexBookingId) {
                try {
                    const bRes = await axios.get(`https://${channexHost}/api/v1/bookings/${channexBookingId}`, {
                        headers: { "user-api-key": apiKey }
                    });
                    booking = bRes.data?.data?.attributes || booking || body;
                } catch (bErr) {
                    console.warn(`[CHANNEX] Direct booking fetch notice:`, bErr.message);
                }
            }
        }

        if (!booking) {
            await ackRevision();
            return res.status(200).send({ ok: true, msg: "Acknowledged ping (no booking payload)" });
        }

        const bookId = booking.ota_reservation_code || booking.channel_reservation_code || booking.ota_booking_id || booking.channel_booking_id || channexBookingId || revId;
        const staffRef = db.collection("artifacts").doc(appId).collection("public").doc("data").collection("staff");
        const batch = db.batch();

        if (booking.status === 'cancelled' || booking.status === 'canceled' || body.event === 'booking_cancelled') {
            const existingBookings = await staffRef.where("bookId", "==", bookId).where("property", "==", targetPropId).get();
            existingBookings.forEach(docSnap => {
                const cur = docSnap.data();
                const freedRooms = (Array.isArray(cur.rooms) && cur.rooms.length ? cur.rooms : (cur.room ? [cur.room] : [])).filter(Boolean);
                const freedText = freedRooms.length > 0 ? `Freed: ${freedRooms.join(', ')}` : 'Was unassigned';
                batch.update(docSnap.ref, {
                    status: 'cancelled',
                    prevRooms: freedRooms,
                    rooms: [],
                    room: "",
                    otaAlert: 'cancelled',
                    otaAlertSummary: freedText,
                    otaAlertAt: new Date().toISOString(),
                    notes: (cur.notes || "") + `\n\n[CANCELLED VIA CHANNEX (${freedText}) - ${new Date().toISOString()}]`,
                    lastEditedAt: admin.firestore.FieldValue.serverTimestamp(),
                    lastEditedBy: "CHANNEX_BOT"
                });
            });
            await batch.commit();
            await ackRevision();
            return res.status(200).send({ ok: true, msg: "Booking Cancelled and Acknowledged" });
        }

        const currency = (booking.currency || targetProperty.currency || "THB").toUpperCase();
        const isDecimalCurrency = ['USD', 'EUR', 'GBP', 'AUD', 'SGD', 'CAD', 'CHF'].includes(currency);

        const parseMoney = (val) => {
            const num = parseFloat(val || 0);
            if (num === 0) return 0;
            if (isDecimalCurrency && !val.toString().includes('.') && num > 100) {
                return num / 100;
            }
            return num;
        };

        const rooms = booking.rooms || [];
        let checkIn = booking.arrival_date || booking.checkin_date || "9999-99-99";
        let checkOut = booking.departure_date || booking.checkout_date || "0000-00-00";
        let pax = parseInt(booking.occupancy?.adults || booking.occ_adults || 0, 10) +
                  parseInt(booking.occupancy?.children || booking.occ_children || 0, 10);
        if (pax === 0) pax = 1;

        const channexMap = targetProperty.channexMap || [];
        const channexRateMap = targetProperty.channexRateMap || [];
        const roomCategories = [];
        const allOccupants = [];
        let calculatedRoomTotal = 0;
        let calculatedServiceTotal = 0;
        let detectedRefundability = "unknown";

        rooms.forEach(r => {
            if (r.checkin_date && r.checkin_date < checkIn) checkIn = r.checkin_date;
            if (r.checkout_date && r.checkout_date > checkOut) checkOut = r.checkout_date;

            let mappedCat = null;
            const rRule = channexMap.find(m => m.channexId === r.room_type_id);
            if (rRule) mappedCat = rRule.pmsCategory;

            let matchedRateTitle = "";
            if (r.rate_plan_id) {
                const rateRule = channexRateMap.find(m => m.ratePlanId === r.rate_plan_id);
                if (rateRule) {
                    if (!mappedCat) mappedCat = rateRule.pmsCategory;
                    matchedRateTitle = rateRule.ratePlanTitle || "";
                }
            }
            if (!mappedCat && (r.title || r.room_type_title)) {
                mappedCat = r.title || r.room_type_title;
            }
            roomCategories.push(mappedCat || "Standard");

            const testPolicyStr = `${matchedRateTitle} ${r.title || ''} ${booking.cancellation_policy || ''} ${booking.notes || ''}`.toLowerCase();
            if (testPolicyStr.includes('non-ref') || testPolicyStr.includes('non refundable') || testPolicyStr.includes('non_refundable')) {
                detectedRefundability = 'non-ref';
            } else if (testPolicyStr.includes('refundable') || testPolicyStr.includes('flexible') || testPolicyStr.includes('standard')) {
                if (detectedRefundability !== 'non-ref') detectedRefundability = 'ref';
            }

            let rAmt = parseMoney(r.amount);
            if (rAmt === 0 && r.days) {
                Object.values(r.days).forEach(dayPrice => {
                    rAmt += parseMoney(dayPrice);
                });
            }
            calculatedRoomTotal += rAmt;

            if (Array.isArray(r.services)) {
                r.services.forEach(srv => {
                    calculatedServiceTotal += parseMoney(srv.total_price);
                });
            }

            if (Array.isArray(r.guests)) {
                r.guests.forEach(g => {
                    if (g.name || g.surname) allOccupants.push(`${g.name || ''} ${g.surname || ''}`.trim());
                });
            }
        });

        if (Array.isArray(booking.services)) {
            booking.services.forEach(srv => {
                calculatedServiceTotal += parseMoney(srv.total_price);
            });
        }

        let totalPrice = parseMoney(booking.amount || booking.total_price);
        if (totalPrice === 0) {
            totalPrice = calculatedRoomTotal + calculatedServiceTotal;
        }

        const otaCommission = parseMoney(booking.ota_commission || booking.commission);

        const rawOta = (booking.ota_name || booking.primary_ota || booking.channel_name || booking.channel_id || 'other').toLowerCase();
        const notesLower = String(booking.notes || '').toLowerCase();
        let source = 'other';

        if (rawOta.includes('booking')) {
            source = notesLower.includes('agoda') ? 'agoda' : 'booking.com';
        } else if (rawOta.includes('hostelworld')) {
            source = 'hostelworld';
        } else if (rawOta.includes('agoda')) {
            source = 'agoda';
        } else if (rawOta.includes('airbnb')) {
            source = 'airbnb';
        } else if (rawOta.includes('expedia')) {
            source = 'expedia';
        } else if (rawOta.includes('ctrip') || rawOta.includes('trip.com')) {
            source = 'ctrip';
        }

        const payments = [];
        const payPrefix = SOURCE_TO_3LETTER[source] || null;
        const payDate = checkIn !== "9999-99-99"
            ? checkIn
            : (booking.inserted_at || new Date().toISOString()).split('T')[0];
        const paymentCollect = String(booking.payment_collect || "").toLowerCase().trim();

        if (paymentCollect === "ota" && totalPrice > 0 && payPrefix) {
            const commFixed = otaCommission > 0 ? Number(otaCommission.toFixed(2)) : 0;
            const netPayoutFixed = Number(Math.max(0, totalPrice - commFixed).toFixed(2));

            if (netPayoutFixed > 0) {
                payments.push({
                    date: payDate,
                    amt: netPayoutFixed,
                    method: `${payPrefix}-pay`
                });
            }
            if (commFixed > 0) {
                payments.push({
                    date: payDate,
                    amt: commFixed,
                    method: `${payPrefix}-kp`
                });
            }
        } else if (source === "hostelworld" && otaCommission > 0 && payPrefix) {
            payments.push({
                date: payDate,
                amt: Number(otaCommission.toFixed(2)),
                method: `${payPrefix}-kp`
            });
        }

        const cleanedGuestNotes = cleanChannexGuestNotes(booking.notes);
        const allServices = [
            ...(Array.isArray(booking.services) ? booking.services : []),
            ...rooms.flatMap(r => Array.isArray(r.services) ? r.services : [])
        ];

        const customer = booking.customer || body.raw_message?.customer || {};
        const rawFirst = preserveExactName(customer.name || customer.first_name || "");
        const rawLast = preserveExactName(customer.surname || customer.last_name || "");
        let firstName = rawFirst;
        let lastName = rawLast;
        if (!firstName && !lastName) {
            firstName = "CHANNEX";
            lastName = "GUEST";
        } else if (!lastName) {
            const parts = firstName.split(" ").filter(Boolean);
            if (parts.length > 1) {
                firstName = parts[0];
                lastName = parts.slice(1).join(" ");
            } else {
                lastName = "GUEST";
            }
        } else if (!firstName) {
            firstName = "GUEST";
        }
        const bookedTypeStr = [...new Set(roomCategories.filter(Boolean))].join(', ') || "Standard";

        const rawEmail = cleanMaskedPii(customer.mail || customer.email);
        const rawPhone = cleanMaskedPii(customer.phone || customer.telephone || customer.mobile || customer.address?.phone);
        const rawCountry = cleanMaskedPii(customer.country || customer.country_code || customer.address?.country || customer.address?.country_code).toUpperCase();

        const COUNTRY_CANONICAL = {
            'US': 'United States', 'USA': 'United States', 'GB': 'United Kingdom', 'UK': 'United Kingdom',
            'FR': 'France', 'DE': 'Germany', 'IL': 'Israel', 'AU': 'Australia', 'TH': 'Thailand',
            'ES': 'Spain', 'IT': 'Italy', 'CA': 'Canada', 'NL': 'Netherlands', 'CH': 'Switzerland',
            'SE': 'Sweden', 'DK': 'Denmark', 'NO': 'Norway', 'FI': 'Finland', 'BE': 'Belgium',
            'AT': 'Austria', 'IE': 'Ireland', 'RU': 'Russia', 'KR': 'South Korea', 'JP': 'Japan',
            'CN': 'China', 'HK': 'Hong Kong', 'TW': 'Taiwan', 'IN': 'India', 'BR': 'Brazil',
            'AR': 'Argentina', 'MX': 'Mexico', 'NZ': 'New Zealand', 'ZA': 'South Africa', 'SG': 'Singapore'
        };
        const resolvedCountry = COUNTRY_CANONICAL[rawCountry] || rawCountry;

        const targetRooms = (targetProperty.rooms || []).filter(r => !r.inactive);
        const aliasToRoomId = new Map();
        const stripRoomKey = v => String(v || '').trim().toUpperCase().replace(/[№#\-_:\s]/g, '');
        (targetProperty.rooms || []).forEach(r => {
            if (!r || !r.id) return;
            const canonUp = String(r.id).trim().toUpperCase();
            const keys = [
                r.id, r.name,
                ...(Array.isArray(r.aliases) ? r.aliases : []),
                ...(Array.isArray(r.legacyIds) ? r.legacyIds : [])
            ].filter(Boolean);
            keys.forEach(k => {
                const up = String(k).trim().toUpperCase();
                const cl = stripRoomKey(k);
                if (up && !aliasToRoomId.has(up)) aliasToRoomId.set(up, canonUp);
                if (cl && !aliasToRoomId.has(cl)) aliasToRoomId.set(cl, canonUp);
            });
        });

        const existingStaffDocs = await staffRef.where("property", "==", targetPropId).get();
        const activeBookings = [];
        existingStaffDocs.forEach(d => {
            const b = d.data();
            if (!['cancelled', 'no-show', 'noshow', 'unconfirmed'].includes(b.status)) activeBookings.push(b);
        });

        const occupiedRooms = new Set();
        activeBookings.forEach(b => {
            if (b.checkIn < checkOut && b.checkOut > checkIn) {
                const bRooms = Array.isArray(b.rooms) && b.rooms.length > 0 ? b.rooms : (b.room ? [b.room] : []);
                bRooms.forEach(rid => {
                    if (!rid) return;
                    const up = String(rid).toUpperCase().trim();
                    occupiedRooms.add(up);
                    const mapped = aliasToRoomId.get(up) || aliasToRoomId.get(stripRoomKey(up));
                    if (mapped) occupiedRooms.add(mapped);
                });
            }
        });

        const isDormBooking = bookedTypeStr.toLowerCase().includes('dorm');
        const matchedSampleRoom = targetRooms.find(r => {
            const rType = (r.type || r.category || "").toUpperCase().trim();
            return rType === bookedTypeStr.toUpperCase() || bookedTypeStr.toUpperCase().includes(rType);
        });
        const isDoubleDormBed = isDormBooking && (
            /\b(double|queen|king|couple|2\s*pax)\b/i.test(bookedTypeStr) ||
            (parseInt(matchedSampleRoom?.capacity, 10) || 1) >= 2
        );
        const perBedPaxCap = isDoubleDormBed ? Math.max(2, parseInt(matchedSampleRoom?.capacity, 10) || 2) : 1;
        const unitsNeeded = isDormBooking
            ? Math.max(1, rooms.length, Math.ceil(pax / perBedPaxCap))
            : Math.max(1, rooms.length);

        const assignedRooms = [];
        for (let i = 0; i < unitsNeeded; i++) {
            const freeRoom = targetRooms.find(r => {
                const rType = (r.type || r.category || "").toUpperCase().trim();
                const matches = rType === bookedTypeStr.toUpperCase() || bookedTypeStr.toUpperCase().includes(rType);
                const rId = (r.id || "").toUpperCase().trim();
                return matches && !occupiedRooms.has(rId) && !assignedRooms.includes(r.id);
            });
            if (freeRoom) {
                assignedRooms.push(freeRoom.id);
                occupiedRooms.add(freeRoom.id.toUpperCase().trim());
            } else {
                assignedRooms.push("");
            }
        }
        const primaryRoom = assignedRooms.find(r => r !== "") || "";
        const autoLinkedId = assignedRooms.length > 1 ? (lastName || String(bookId || "")) : "";

        const leadNameKey = `${firstName} ${lastName}`.replace(/\s+/g, " ").trim().toUpperCase();
        const extraOccupants = [];
        const seenOccupants = new Set();
        allOccupants.forEach(occ => {
            const cleanedOcc = String(occ || "").replace(/\s+/g, " ").trim();
            if (!cleanedOcc) return;
            const upperKey = cleanedOcc.toUpperCase();
            if (upperKey === leadNameKey || seenOccupants.has(upperKey)) return;
            seenOccupants.add(upperKey);
            extraOccupants.push(cleanedOcc);
        });

        const etaStr = cleanMaskedPii(booking.arrival_hour);
        const otherGuestsStr = extraOccupants.join(', ');
        const addonsStr = allServices.length > 0
            ? allServices.map(s => `${s.name} (${formatMoneyWithCurrency(parseMoney(s.total_price), currency)})`).join(', ')
            : '';
        const policyStr = detectedRefundability !== 'unknown' ? detectedRefundability.toUpperCase() : '';
        const countryStr = resolvedCountry ? resolvedCountry.toUpperCase() : '';
        const fallbackDetailLines = [];
        if (policyStr) fallbackDetailLines.push(`Policy: ${policyStr}`);
        if (countryStr) fallbackDetailLines.push(`Nationality: ${countryStr}`);
        if (etaStr) fallbackDetailLines.push(`ETA: ${etaStr}`);
        if (otherGuestsStr) fallbackDetailLines.push(`Other Guests: ${otherGuestsStr}`);
        if (addonsStr) fallbackDetailLines.push(`Add-ons: ${addonsStr}`);
        if (cleanedGuestNotes) fallbackDetailLines.push(`Guest Notes: ${cleanedGuestNotes}`);
        const detailNotes = fallbackDetailLines.join('\n');

        const guaranteeParsed = extractChannexGuarantee(booking, body);
        const tryVaultChannexCard = async (bookingRecordId, bookingSummary) => {
            if (!guaranteeParsed) return null;
            const gToken = guaranteeParsed.token;
            if (!gToken || !/^(pm_|card_|tok_)/.test(gToken)) return null;
            try {
                const stripe = getStripeClient();
                const customerId = await ensureStripeCustomerForBooking(stripe, bookingRecordId, bookingSummary);
                let paymentMethodId = null;
                let pmObj = null;
                if (gToken.startsWith("tok_")) {
                    pmObj = await stripe.paymentMethods.create({ type: "card", card: { token: gToken } });
                    paymentMethodId = pmObj.id;
                    await stripe.paymentMethods.attach(paymentMethodId, { customer: customerId });
                } else {
                    paymentMethodId = gToken;
                    pmObj = await stripe.paymentMethods.retrieve(paymentMethodId);
                    if (pmObj.customer !== customerId) {
                        await stripe.paymentMethods.attach(paymentMethodId, { customer: customerId });
                    }
                }
                await stripe.customers.update(customerId, {
                    invoice_settings: { default_payment_method: paymentMethodId }
                });
                const stripeCard = extractSafePaymentMethodCard(pmObj, "channex");
                return { stripeCustomerId: customerId, stripePaymentMethodId: paymentMethodId, stripeCard };
            } catch (vaultErr) {
                console.warn("[CHANNEX STRIPE VAULT NOTICE]:", vaultErr.message);
                return null;
            }
        };

        const bookDateStr = (booking.inserted_at || new Date().toISOString()).split('T')[0];
        const existingBookings = await staffRef.where("bookId", "==", bookId).where("property", "==", targetPropId).get();

        if (!existingBookings.empty) {
            for (const docSnap of existingBookings.docs) {
                const currentData = docSnap.data();
                const hwEffectiveCommission = otaCommission > 0 ? otaCommission : 0;
                const newTotalFixed = Number(totalPrice.toFixed(2));
                const newNetFixed = Number((totalPrice - hwEffectiveCommission).toFixed(2));

                const modChanges = [];
                if (currentData.checkIn !== checkIn || currentData.checkOut !== checkOut) {
                    modChanges.push(`Dates: ${currentData.checkIn} -> ${currentData.checkOut} => ${checkIn} -> ${checkOut}`);
                }
                if ((Number(currentData.pax) || 1) !== pax) {
                    modChanges.push(`Pax: ${currentData.pax || 1} => ${pax}`);
                }
                if (Math.abs((Number(currentData.totalPrice) || 0) - newTotalFixed) > 0.01) {
                    modChanges.push(`Total: ${currentData.totalPrice || 0} => ${newTotalFixed}`);
                }
                if ((currentData.bookedType || '') !== bookedTypeStr) {
                    modChanges.push(`Type: ${currentData.bookedType || ''} => ${bookedTypeStr}`);
                }
                const modSummary = modChanges.length > 0 ? modChanges.join(' • ') : 'Reservation details updated';

                const origUnitsCount = (Array.isArray(currentData.rooms) && currentData.rooms.length > 0)
                    ? currentData.rooms.length
                    : assignedRooms.length;
                const origGross = currentData.totalPrice ?? newTotalFixed;
                const origComm = (currentData.totalPrice != null && currentData.netPrice != null)
                    ? Math.max(0, Number(currentData.totalPrice) - Number(currentData.netPrice))
                    : hwEffectiveCommission;

                const snapshotBlock = buildOriginalSnapshotBlock({
                    src: currentData.source || source,
                    refId: currentData.bookId || bookId,
                    bookDate: currentData.bookDate || bookDateStr,
                    inDate: currentData.checkIn || checkIn,
                    outDate: currentData.checkOut || checkOut,
                    roomType: currentData.bookedType || bookedTypeStr,
                    unitsCount: origUnitsCount,
                    guestPax: currentData.pax || pax,
                    eta: etaStr,
                    grossAmt: origGross,
                    netAmt: currentData.netPrice ?? Math.max(0, Number(origGross) - origComm),
                    commissionAmt: origComm,
                    currency,
                    policy: policyStr,
                    country: countryStr,
                    otherGuests: otherGuestsStr,
                    addons: addonsStr,
                    guestNotes: cleanedGuestNotes
                });

                const notesWithSnapshot = upsertSnapshotOnce(currentData.notes || detailNotes, snapshotBlock);
                const finalNotes = `${notesWithSnapshot}\n\n[MODIFIED VIA CHANNEX (${modSummary}) - ${new Date().toISOString()}]`.trim();

                const vaulted = (!currentData.stripePaymentMethodId && guaranteeParsed)
                    ? await tryVaultChannexCard(docSnap.id, { ...currentData, email: rawEmail || currentData.email, phone: rawPhone || currentData.phone })
                    : null;

                const updateFields = {
                    checkIn,
                    checkOut,
                    pax,
                    email: rawEmail || cleanMaskedPii(currentData.email) || "",
                    phone: rawPhone || cleanMaskedPii(currentData.phone) || "",
                    country: resolvedCountry || cleanMaskedPii(currentData.country) || "",
                    refundability: detectedRefundability !== 'unknown' ? detectedRefundability : (currentData.refundability || 'unknown'),
                    totalPrice: newTotalFixed,
                    netPrice: newNetFixed,
                    bookedType: bookedTypeStr,
                    room: currentData.room || primaryRoom,
                    rooms: (currentData.rooms && currentData.rooms[0]) ? currentData.rooms : assignedRooms,
                    otaAlert: 'modified',
                    otaAlertSummary: modSummary,
                    otaAlertAt: new Date().toISOString(),
                    notes: finalNotes,
                    stripeGuaranteeToken: currentData.stripeGuaranteeToken || generateGuaranteeToken(),
                    lastEditedAt: admin.firestore.FieldValue.serverTimestamp(),
                    lastEditedBy: "CHANNEX_BOT"
                };
                if (!String(currentData.firstName || "").trim() && firstName) updateFields.firstName = firstName;
                if (!String(currentData.lastName || "").trim() && lastName) updateFields.lastName = lastName;
                if (guaranteeParsed?.meta) updateFields.otaCardMeta = guaranteeParsed.meta;
                if (vaulted) {
                    updateFields.stripeCustomerId = vaulted.stripeCustomerId;
                    updateFields.stripePaymentMethodId = vaulted.stripePaymentMethodId;
                    updateFields.stripeCard = vaulted.stripeCard;
                    updateFields.badCC = false;
                }

                batch.update(docSnap.ref, updateFields);
            }
        } else {
            const recordId = "CX" + Math.random().toString(36).substr(2, 9);
            const newDocRef = staffRef.doc(recordId);
            const hwEffectiveCommission = otaCommission > 0 ? otaCommission : 0;
            const grossFixed = Number(totalPrice.toFixed(2));
            const netFixed = Number((totalPrice - hwEffectiveCommission).toFixed(2));

            const snapshotBlock = buildOriginalSnapshotBlock({
                src: source,
                refId: bookId,
                bookDate: bookDateStr,
                inDate: checkIn,
                outDate: checkOut,
                roomType: bookedTypeStr,
                unitsCount: assignedRooms.length,
                guestPax: pax,
                eta: etaStr,
                grossAmt: grossFixed,
                netAmt: netFixed,
                commissionAmt: hwEffectiveCommission,
                currency,
                policy: policyStr,
                country: countryStr,
                otherGuests: otherGuestsStr,
                addons: addonsStr,
                guestNotes: cleanedGuestNotes
            });

            const vaulted = await tryVaultChannexCard(recordId, {
                property: targetPropId,
                bookId,
                firstName,
                lastName,
                email: rawEmail,
                phone: rawPhone
            });

            batch.set(newDocRef, {
                id: recordId,
                property: targetPropId,
                firstName,
                lastName,
                phone: rawPhone,
                email: rawEmail,
                country: resolvedCountry,
                checkIn,
                checkOut,
                bookedType: bookedTypeStr,
                room: primaryRoom,
                rooms: assignedRooms,
                pax,
                source,
                bookDate: bookDateStr,
                bookId,
                linkedId: autoLinkedId,
                totalPrice: grossFixed,
                netPrice: netFixed,
                netOverride: false,
                badCC: false,
                payments,
                refundability: detectedRefundability,
                status: 'new',
                notes: snapshotBlock,
                stripeGuaranteeToken: generateGuaranteeToken(),
                ...(guaranteeParsed?.meta ? { otaCardMeta: guaranteeParsed.meta } : {}),
                ...(vaulted ? {
                    stripeCustomerId: vaulted.stripeCustomerId,
                    stripePaymentMethodId: vaulted.stripePaymentMethodId,
                    stripeCard: vaulted.stripeCard
                } : {}),
                createdAt: admin.firestore.FieldValue.serverTimestamp(),
                createdBy: "CHANNEX_BOT",
                lastEditedAt: admin.firestore.FieldValue.serverTimestamp(),
                lastEditedBy: "CHANNEX_BOT",
                auditLog: [{
                    ts: new Date().toISOString(),
                    user: "CHANNEX_BOT",
                    msg: `Ingested from ${source} (Auto-assigned: ${primaryRoom || 'Unassigned'})${vaulted ? ` | Card vaulted (${vaulted.stripeCard.brand.toUpperCase()} •••• ${vaulted.stripeCard.last4})` : ''}`
                }]
            });
        }

        await batch.commit();
        console.log(`[CHANNEX] Successfully parsed and saved booking ${bookId} for ${firstName} ${lastName}`);
        await ackRevision();

        return res.status(200).send({ ok: true, msg: "Booking successfully processed" });

    } catch (error) {
        console.error("Channex Webhook Error:", error);
        return res.status(200).send({ ok: true, error: error.message });
    }
});

// 4. CHANNEX DELTA SYNC
exports.channexDeltaSync = onCall({
    region: "asia-southeast1",
    memory: "256MiB"
}, async (request) => {
    const data = request.data;
    const canonPropId = toCanonicalProp(data.propId);
    const startStr = data.checkIn;
    const endStr = data.checkOut;

    if (!canonPropId) return { ok: false, msg: "Missing Property ID" };
    if (!startStr || !endStr) return { ok: false, msg: "Missing Date Range" };

    try {
        const propRef = db.collection("artifacts").doc("hotel-pms-v1").collection("public").doc("data").collection("properties").doc(canonPropId);
        const propSnap = await propRef.get();
        if (!propSnap.exists) return { ok: false };

        const propData = propSnap.data();
        if (!propData.channex || !propData.channex.apiKey || !propData.channexMap || propData.channexMap.length === 0) {
            return { ok: false, msg: "Property not configured for Channex" };
        }

        const pricingSnap = await db.collection("artifacts").doc("hotel-pms-v1").collection("public").doc("data").collection("pricing").doc(`master_${canonPropId}`).get();
        const rawPricing = pricingSnap.exists ? (pricingSnap.data() || {}) : {};
        const masterPricing = {
            ...rawPricing,
            timeline: (rawPricing.timeline && typeof rawPricing.timeline === 'object') ? rawPricing.timeline : {}
        };

        const activeRooms = (propData.rooms || []).filter(r => !r.inactive && r.id);
        const bedsByCategory = new Map();
        const deltaAliasToRoomId = new Map();
        const stripDeltaKey = v => String(v || '').trim().toUpperCase().replace(/[№#\-_:\s]/g, '');
        activeRooms.forEach(r => {
            const catUpper = String(r.type || r.category || "").toUpperCase().trim();
            const canonUp = String(r.id).trim().toUpperCase();
            [r.id, r.name, ...(Array.isArray(r.aliases) ? r.aliases : []), ...(Array.isArray(r.legacyIds) ? r.legacyIds : [])]
                .filter(Boolean)
                .forEach(k => {
                    const up = String(k).trim().toUpperCase();
                    const cl = stripDeltaKey(k);
                    if (up && !deltaAliasToRoomId.has(up)) deltaAliasToRoomId.set(up, canonUp);
                    if (cl && !deltaAliasToRoomId.has(cl)) deltaAliasToRoomId.set(cl, canonUp);
                });
            if (!catUpper) return;
            if (!bedsByCategory.has(catUpper)) bedsByCategory.set(catUpper, new Set());
            bedsByCategory.get(catUpper).add(canonUp);
        });

        const affectedDates = new Set();
        const curr = new Date(startStr + "T12:00:00Z");
        const endD = new Date(endStr + "T12:00:00Z");

        if (startStr === endStr) {
            affectedDates.add(startStr);
        } else {
            while (curr < endD) {
                affectedDates.add(curr.toISOString().split('T')[0]);
                curr.setUTCDate(curr.getUTCDate() + 1);
            }
        }
        if (affectedDates.size === 0) affectedDates.add(startStr);

        const sortedDates = Array.from(affectedDates).sort();
        const minDate = sortedDates[0];
        const maxDate = sortedDates[sortedDates.length - 1];

        const staffSnap = await db.collection("artifacts").doc("hotel-pms-v1").collection("public").doc("data").collection("staff").get();
        const NON_OCCUPYING = new Set(['cancelled', 'no-show', 'noshow', 'unconfirmed', 'vol']);

        const activeBookings = staffSnap.docs
            .map(d => d.data())
            .filter(s => {
                if (toCanonicalProp(s.property) !== canonPropId) return false;
                if (s.isMockTest) return false;
                const st = String(s.status || 'future').toLowerCase().trim();
                if (NON_OCCUPYING.has(st)) return false;
                if (!s.checkIn || !s.checkOut) return false;
                return s.checkOut > minDate && s.checkIn <= maxDate;
            });

        const rawTargetRooms = data.roomTypes || (data.roomType ? [data.roomType] : []);
        const targetRooms = Array.isArray(rawTargetRooms)
            ? rawTargetRooms.map(r => (r || "").toUpperCase().trim()).filter(Boolean)
            : [];

        const mapRulesToProcess = targetRooms.length > 0
            ? propData.channexMap.filter(m => {
                const pCat = (m.pmsCategory || "").toUpperCase().trim();
                return targetRooms.some(tr => tr === pCat || pCat.includes(tr) || tr.includes(pCat));
            })
            : propData.channexMap;

        const payloadValues = [];

        mapRulesToProcess.forEach(mapRule => {
            const pmsCat = (mapRule.pmsCategory || "").toUpperCase().trim();
            const chanId = mapRule.channexId;
            if (!pmsCat || !chanId) return;

            const isDorm = pmsCat.includes("DORM") || pmsCat.includes("BED");
            const categoryBedIds = bedsByCategory.get(pmsCat) || new Set();

            let rangeStart = null;
            let currentAvail = -1;
            const processDates = [...sortedDates, 'CLOSE_RANGE'];

            processDates.forEach((dStr, idx) => {
                if (dStr === 'CLOSE_RANGE') {
                    if (rangeStart !== null) {
                        const prevDStr = sortedDates[idx - 1];
                        payloadValues.push({ property_id: propData.channex.propId, room_type_id: chanId, date_from: rangeStart, date_to: prevDStr, availability: currentAvail });
                    }
                    return;
                }

                const dMs = new Date(dStr + "T12:00:00Z").getTime();
                const occupiedBedIds = new Set();
                let unassignedCount = 0;

                activeBookings.forEach(s => {
                    const sIn = new Date(s.checkIn + "T12:00:00Z").getTime();
                    const sOut = new Date(s.checkOut + "T12:00:00Z").getTime();
                    if (dMs < sIn || dMs >= sOut) return;

                    const assignedRooms = (Array.isArray(s.rooms) && s.rooms.length ? s.rooms : (s.room ? [s.room] : []))
                        .map(r => String(r || '').trim().toUpperCase())
                        .filter(Boolean)
                        .map(up => deltaAliasToRoomId.get(up) || deltaAliasToRoomId.get(stripDeltaKey(up)) || up);

                    if (assignedRooms.length > 0) {
                        assignedRooms.forEach(rid => {
                            if (categoryBedIds.has(rid)) occupiedBedIds.add(rid);
                        });
                    } else {
                        if (String(s.status || '').toLowerCase().trim() === 'special') return;
                        const bType = String(s.bookedType || s.category || '').toUpperCase().trim();
                        if (bType === pmsCat || bType.includes(pmsCat) || pmsCat.includes(bType)) {
                            const perBedCap = (isDorm && /\b(double|queen|king|couple|2\s*pax)\b/i.test(`${pmsCat} ${bType}`)) ? 2 : 1;
                            const slotUnits = (Array.isArray(s.rooms) && s.rooms.length > 1) ? s.rooms.length : (parseInt(s.unitCount, 10) || 0);
                            unassignedCount += slotUnits > 0
                                ? slotUnits
                                : (isDorm ? Math.max(1, Math.ceil((parseInt(s.pax, 10) || 1) / perBedCap)) : 1);
                        }
                    }
                });

                const occupiedCount = occupiedBedIds.size + unassignedCount;
                const dayData = masterPricing.timeline[dStr] || {};
                const otaCap = dayData.otaOverrides?.[`${mapRule.pmsCategory}_cap`] ?? dayData.otaOverrides?.[`${pmsCat}_cap`];
                const otaAvail = dayData.otaOverrides?.[`${mapRule.pmsCategory}_avail`] ?? dayData.otaOverrides?.[`${pmsCat}_avail`];

                let maxCap = categoryBedIds.size;
                if (otaCap !== undefined) {
                    maxCap = parseInt(otaCap, 10);
                } else if (otaAvail !== undefined) {
                    maxCap = parseInt(otaAvail, 10) + occupiedCount;
                }

                const availToday = Math.max(0, maxCap - occupiedCount);

                if (availToday !== currentAvail) {
                    if (rangeStart !== null) {
                        const prevDStr = sortedDates[idx - 1];
                        payloadValues.push({ property_id: propData.channex.propId, room_type_id: chanId, date_from: rangeStart, date_to: prevDStr, availability: currentAvail });
                    }
                    rangeStart = dStr;
                    currentAvail = availToday;
                }
            });
        });

        const channexHost = (propData.channex.env === 'staging' || propData.channex.isStaging)
            ? "staging.channex.io"
            : "app.channex.io";

        if (payloadValues.length > 0) {
            const response = await axios.post(`https://${channexHost}/api/v1/availability`, { values: payloadValues }, { headers: { "user-api-key": propData.channex.apiKey, "Content-Type": "application/json" } });
            console.log(`Delta Sync Pushed for ${canonPropId}. Updates: ${payloadValues.length}, Target rooms: ${targetRooms.join(',') || 'ALL'}`);

            const taskId = response.data?.data?.[0]?.id || null;
            return { ok: true, taskId: taskId, count: payloadValues.length };
        }

        return { ok: true, msg: "No changes needed" };

    } catch (err) {
        console.error("Delta Sync Error:", err.message);
        throw new HttpsError('internal', err.message);
    }
});

// 5. DIRECT MOBILE PASSPORT SCANNER OCR CALLABLE
exports.parsePassportScan = onCall({
    secrets: [geminiApiKey],
    region: "asia-southeast1",
    memory: "512MiB",
    timeoutSeconds: 120,
    cors: true,
    invoker: "public"
}, async (request) => {
    const data = request.data || {};
    const imageBase64 = data.imageBase64;

    if (!imageBase64) {
        throw new HttpsError("invalid-argument", "Missing image base64 data");
    }

    try {
        const parsed = await extractPassportWithGemini(
            geminiApiKey.value(),
            imageBase64,
            data.mimeType || "image/jpeg",
            { maxAttemptsPerModel: 1, timeoutMs: 12000 }
        );

        if (!parsed.firstName && !parsed.lastName && !parsed.passportNumber) {
            throw new HttpsError("failed-precondition", "Could not read passport text from photo.");
        }

        return { ok: true, data: parsed };
    } catch (err) {
        if (err instanceof HttpsError) throw err;
        const msg = String(err?.message || "Passport OCR failed");
        console.error("[Mobile OCR Fatal Error]:", msg);
        if (/API_KEY_INVALID|PERMISSION_DENIED|\b403\b|missing or empty/i.test(msg)) {
            throw new HttpsError("failed-precondition", msg);
        }
        if (/RESOURCE_EXHAUSTED|quota|\b429\b/i.test(msg)) {
            throw new HttpsError("resource-exhausted", msg);
        }
        if (/timed out/i.test(msg)) {
            throw new HttpsError("deadline-exceeded", msg);
        }
        throw new HttpsError("internal", msg);
    }
});

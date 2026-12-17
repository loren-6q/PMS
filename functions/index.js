const { onRequest, onCall, HttpsError } = require("firebase-functions/v2/https");
const { onTaskDispatched } = require("firebase-functions/v2/tasks");
const { onSchedule } = require("firebase-functions/v2/scheduler");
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

function propsColRef() {
    return db.collection("artifacts").doc(APP_ID).collection("public").doc("data").collection("properties");
}

function propDocRef(propId) {
    return propsColRef().doc(toCanonicalProp(propId));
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

const YMD_RE = /^\d{4}-\d{2}-\d{2}$/;

function toCanonicalProp(raw) {
    if (!raw) return "";
    return String(raw).trim().toLowerCase();
}

function parseJsonArrayServer(val) {
    if (Array.isArray(val)) return val;
    if (typeof val === "string" && val.trim()) {
        try {
            const parsed = JSON.parse(val);
            return Array.isArray(parsed) ? parsed : [];
        } catch (_) {
            return [];
        }
    }
    return [];
}

function toSafeFirestoreDocId(raw) {
    const cleaned = String(raw ?? "")
        .trim()
        .replace(/[\u0000-\u001F\u007F\/\s]+/g, "_")
        .replace(/^\.+$/, "")
        .slice(0, 200);
    return cleaned;
}

function getAllowedChannexHost(channexCfg) {
    return (channexCfg?.env === "staging" || channexCfg?.isStaging)
        ? "staging.channex.io"
        : "app.channex.io";
}

function formatAxiosErrorSummary(err) {
    if (!err) return "Unknown error";
    const status = err.response?.status;
    const apiTitle = err.response?.data?.errors?.title || err.response?.data?.message || "";
    const code = err.code || "";
    const baseMsg = String(apiTitle || err.message || "Request failed").slice(0, 240);
    if (status) return `HTTP ${status}: ${baseMsg}`;
    if (code) return `${code}: ${baseMsg}`;
    return baseMsg;
}

async function resolvePropertySnap(rawPropId) {
    const raw = String(rawPropId || "").trim();
    if (!raw) return null;
    if (!raw.includes("/") && raw !== "." && raw !== "..") {
        const directSnap = await propsColRef().doc(raw).get();
        if (directSnap.exists) return directSnap;
    }
    const lower = toCanonicalProp(raw);
    if (lower && lower !== raw && !lower.includes("/") && lower !== "." && lower !== "..") {
        const lowerSnap = await propsColRef().doc(lower).get();
        if (lowerSnap.exists) return lowerSnap;
    }
    const allSnap = await propsColRef().get();
    for (const dSnap of allSnap.docs) {
        const d = dSnap.data() || {};
        const aliases = [dSnap.id, d.id, d.short, d.shortCode, d.code, d.name]
            .map(toCanonicalProp)
            .filter(Boolean);
        if (aliases.includes(lower)) return dSnap;
    }
    return null;
}

function matchesPropertyDoc(rawProp, canonPropId, propData = null, options = null) {
    const p = toCanonicalProp(rawProp);
    const target = toCanonicalProp(canonPropId);
    if (!target) return false;
    if (!p) {
        if (options?.allowBlankForSingleProperty === true) return true;
        if (options?.opaqueRoomIds instanceof Set && options.opaqueRoomIds.size > 0 && Array.isArray(options?.bookingRooms)) {
            return options.bookingRooms.some(r => options.opaqueRoomIds.has(String(r || "").trim().toUpperCase()));
        }
        return false;
    }
    if (p === target) return true;
    if (propData && typeof propData === "object") {
        const aliases = [
            propData.id,
            propData.short,
            propData.shortCode,
            propData.code,
            propData.name
        ].map(toCanonicalProp).filter(Boolean);
        if (aliases.includes(p)) return true;
    }
    return false;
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

// --------------------------------------------------------------------------
// 0A. BOOKING CONFIRMATION EMAIL ENGINE (GOOGLE WORKSPACE SMTP / NODEMAILER)
// --------------------------------------------------------------------------

const EMAIL_SIMPLE_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function sanitizeEmailHeader(val) {
    return String(val || "").replace(/[\r\n\0]+/g, " ").trim();
}

function escapeHtmlEmail(val) {
    return String(val === null || val === undefined ? "" : val)
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;")
        .replace(/"/g, "&quot;")
        .replace(/'/g, "&#39;");
}

function isSafePublicHttpUrl(rawUrl) {
    const str = String(rawUrl || "").trim();
    if (!str) return null;
    try {
        const parsed = new URL(str);
        if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
        const host = parsed.hostname.toLowerCase();
        if (
            !host ||
            host === "localhost" ||
            host === "127.0.0.1" ||
            host === "0.0.0.0" ||
            host === "::1" ||
            host === "[::1]" ||
            host === "169.254.169.254" ||
            host.startsWith("10.") ||
            host.startsWith("192.168.") ||
            /^172\.(1[6-9]|2\d|3[01])\./.test(host)
        ) {
            return null;
        }
        return parsed.toString();
    } catch (_) {
        return null;
    }
}

function privateEmailConfigRef(canonPropId) {
    return db.collection("system").doc("email_configs").collection("props").doc(toCanonicalProp(canonPropId));
}

async function getPropertySmtpConfig(canonPropId) {
    const cleanProp = toCanonicalProp(canonPropId);
    let user = "";
    let pass = "";
    let senderOverride = "";
    if (cleanProp) {
        try {
            const snap = await privateEmailConfigRef(cleanProp).get();
            if (snap.exists) {
                const d = snap.data() || {};
                user = sanitizeEmailHeader(d.smtpUser || "").toLowerCase();
                pass = String(d.smtpAppPass || "").replace(/\s+/g, "").trim();
                senderOverride = sanitizeEmailHeader(d.confirmationEmail || "").toLowerCase();
            }
        } catch (err) {
            console.warn("[Email Config Read Warning]:", err.message);
        }
    }
    if (!user || !pass) {
        const envUser = sanitizeSecret(process.env.SMTP_USER || "").toLowerCase();
        const envPass = String(process.env.SMTP_PASS || "").replace(/\s+/g, "").trim();
        if (envUser && envPass) {
            user = user || envUser;
            pass = pass || envPass;
        }
    }
    return { user, pass, senderOverride };
}

function isOtaProxyEmail(email) {
    const lower = String(email || "").trim().toLowerCase();
    if (!lower) return false;
    return (
        lower.includes("booking.com") ||
        lower.includes("agoda") ||
        lower.includes("expedia") ||
        lower.includes("@m.trip.com") ||
        lower.includes("@reply.") ||
        lower.includes("@messages.")
    );
}

function stripHtmlAndLinksForOta(rawText) {
    let out = String(rawText || "");
    out = out.replace(/<br\s*\/?>/gi, "\n").replace(/<\/p>/gi, "\n\n").replace(/<\/div>/gi, "\n");
    out = out.replace(/<[^>]+>/g, "");
    out = out.replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/gi, "$1");
    out = out.replace(/https?:\/\/[^\s<>"{}|\\^`\[\]]+/gi, "[link removed]");
    out = out.replace(/\bwww\.[^\s<>"{}|\\^`\[\]]+/gi, "[link removed]");
    out = out.replace(/\r\n/g, "\n").replace(/\n{3,}/g, "\n\n").trim();
    return out;
}

function formatReadableShortDate(ymdStr) {
    if (!ymdStr || !/^\d{4}-\d{2}-\d{2}$/.test(ymdStr)) return ymdStr || "--";
    try {
        const dt = new Date(`${ymdStr}T12:00:00Z`);
        return dt.toLocaleDateString("en-US", { day: "numeric", month: "short", year: "numeric", timeZone: "UTC" });
    } catch (_) {
        return ymdStr;
    }
}

function resolvePropertySenderEmail(propData = {}, canonPropId = "", smtpAuthUser = "", privateSenderOverride = "") {
    const explicitOverride = sanitizeEmailHeader(cleanMaskedPii(privateSenderOverride || propData.confirmationEmail || ""));
    if (EMAIL_SIMPLE_RE.test(explicitOverride)) {
        return explicitOverride.toLowerCase();
    }

    const authEmail = sanitizeEmailHeader(smtpAuthUser).toLowerCase();
    const propContactEmail = sanitizeEmailHeader(cleanMaskedPii(propData.email || "")).toLowerCase();
    const envDomain = sanitizeEmailHeader(process.env.SMTP_FROM_DOMAIN || "").toLowerCase();
    const authDomain = authEmail.includes("@") ? authEmail.split("@")[1] : "";
    const propDomain = EMAIL_SIMPLE_RE.test(propContactEmail) ? propContactEmail.split("@")[1] : "";
    const resolvedDomain = envDomain || authDomain || propDomain;

    const rawTag = String(propData.short || canonPropId || "")
        .toLowerCase()
        .replace(/[^a-z0-9_-]/g, "");
    const envPrefix = sanitizeEmailHeader(process.env.SMTP_FROM_PREFIX || propData.confirmationSenderPrefix || "info")
        .toLowerCase()
        .replace(/[^a-z0-9._-]/g, "") || "info";

    if (resolvedDomain && rawTag && !resolvedDomain.endsWith("gmail.com")) {
        return `${envPrefix}+${rawTag}@${resolvedDomain}`;
    }
    if (EMAIL_SIMPLE_RE.test(authEmail)) {
        const local = authEmail.split("@")[0].split("+")[0];
        const dom = authEmail.split("@")[1];
        return rawTag ? `${local}+${rawTag}@${dom}` : authEmail;
    }
    if (EMAIL_SIMPLE_RE.test(propContactEmail)) return propContactEmail;
    return "";
}

function formatHumanDateEmail(ymdStr) {
    if (!ymdStr || !/^\d{4}-\d{2}-\d{2}$/.test(ymdStr)) return ymdStr || "--";
    try {
        const dt = new Date(`${ymdStr}T12:00:00Z`);
        return dt.toLocaleDateString("en-US", {
            weekday: "short",
            day: "numeric",
            month: "short",
            year: "numeric",
            timeZone: "UTC"
        });
    } catch (_) {
        return ymdStr;
    }
}

function formatBookingSourceLabel(src) {
    const raw = String(src || "direct").trim().toLowerCase();
    if (!raw || raw === "direct") return "Direct Booking";
    if (raw.includes("booking")) return "Booking.com";
    if (raw.includes("hostelworld")) return "Hostelworld";
    if (raw.includes("agoda")) return "Agoda";
    if (raw.includes("airbnb")) return "Airbnb";
    if (raw.includes("expedia")) return "Expedia";
    if (raw.includes("ctrip") || raw.includes("trip")) return "Trip.com";
    if (raw.includes("walk")) return "Walk-In";
    return raw.toUpperCase();
}

function resolveAssignedRoomLabels(booking = {}, propData = {}) {
    const rawRooms = Array.isArray(booking.rooms) && booking.rooms.length > 0
        ? booking.rooms.filter(Boolean)
        : (booking.room ? [booking.room] : []);
    if (rawRooms.length === 0) return [];
    const propRooms = Array.isArray(propData.rooms) ? propData.rooms : [];
    const byId = new Map();
    propRooms.forEach(r => {
        if (!r) return;
        if (r.id) byId.set(String(r.id).trim().toUpperCase(), r);
        if (r.name) byId.set(String(r.name).trim().toUpperCase(), r);
    });
    return rawRooms.map(rId => {
        const found = byId.get(String(rId).trim().toUpperCase());
        return found ? (found.name || found.id) : rId;
    });
}

function buildConfirmationGuaranteeUrl({ bookingId, guaranteeToken, propData = {}, guaranteeBaseUrl = "" }) {
    if (!bookingId || !guaranteeToken) return "";
    const safeCandidate =
        isSafePublicHttpUrl(guaranteeBaseUrl) ||
        isSafePublicHttpUrl(propData.bookingEngineUrl) ||
        isSafePublicHttpUrl(process.env.PUBLIC_BOOKING_BASE_URL);
    if (!safeCandidate) return "";
    try {
        const u = new URL(safeCandidate);
        u.search = "";
        u.hash = "";
        u.searchParams.set("guarantee", bookingId);
        u.searchParams.set("t", guaranteeToken);
        return u.toString();
    } catch (_) {
        return "";
    }
}

function renderMessageTemplateString(tplStr, varsMap = {}) {
    const lookup = {};
    Object.entries(varsMap).forEach(([k, v]) => {
        lookup[k.toLowerCase()] = v === undefined || v === null ? "" : String(v);
    });
    return String(tplStr || "").replace(/\{\{\s*([a-zA-Z0-9_]+)\s*\}\}/g, (_, key) => {
        const norm = String(key).toLowerCase();
        return Object.prototype.hasOwnProperty.call(lookup, norm) ? lookup[norm] : "";
    });
}

function buildBookingConfirmationEmail({
    bookingId,
    booking = {},
    propData = {},
    canonPropId = "",
    masterPricing = null,
    senderEmail = "",
    customSubject = "",
    customBody = "",
    customNote = "",
    templateObj = null,
    plainTextOnly = false,
    stripLinks = false,
    includeSummaryBox = true,
    guaranteeUrl = ""
}) {
    const propName = String(propData.name || propData.short || canonPropId || "Property").trim();
    const propShort = String(propData.short || canonPropId || "PROP").toUpperCase().trim();
    const currency = String(propData.currency || "THB").toUpperCase().trim();
    const checkIn = String(booking.checkIn || "").trim();
    const checkOut = String(booking.checkOut || "").trim();
    const stayDates = (checkIn && checkOut && checkIn < checkOut) ? getStayDateStrings(checkIn, checkOut) : [];
    const nights = stayDates.length || Number(booking.nights) || 1;
    const pax = Math.max(1, parseInt(booking.pax, 10) || 1);
    const refCode = String(booking.bookId || bookingId || "--").trim();
    const guestFirst = String(booking.firstName || "").trim();
    const guestLast = String(booking.lastName || "").trim();
    const guestFullName = `${guestFirst} ${guestLast}`.trim() || "Guest";
    const greetingName = guestFirst || guestLast || "Guest";

    const assignedRoomNames = resolveAssignedRoomLabels(booking, propData);
    const roomSummary = assignedRoomNames.length > 0
        ? `${booking.bookedType ? `${booking.bookedType} (${assignedRoomNames.join(", ")})` : assignedRoomNames.join(", ")}`
        : (booking.bookedType || "Standard Accommodation");

    const eventPeakDates = getNormalizedEventPeakDates(propData, masterPricing);
    const isEventsEnabled = propData.enableEventRates !== undefined
        ? Boolean(propData.enableEventRates)
        : (eventPeakDates.length > 0);
    const hasPropertyEvents = isEventsEnabled && eventPeakDates.length > 0;
    const isEventStay = hasPropertyEvents && stayDates.some(d => isPeakEventDateServer(d, eventPeakDates));

    const totalNum = Number(booking.totalPrice || 0);
    const paidNum = Array.isArray(booking.payments)
        ? booking.payments.reduce((sum, p) => sum + (Number(p?.amt) || 0), 0)
        : 0;
    const dueNum = Math.max(0, roundMoneyServer(totalNum - paidNum, currency));
    const overpaidNum = paidNum > totalNum + 0.01 ? roundMoneyServer(paidNum - totalNum, currency) : 0;

    const totalFormatted = formatMoneyWithCurrency(totalNum, currency);
    const paidFormatted = formatMoneyWithCurrency(paidNum, currency);
    const dueFormatted = formatMoneyWithCurrency(dueNum, currency);

    const checkInTime = String(propData.checkInTime || "14:00").trim();
    const checkOutTime = String(propData.checkOutTime || "11:00").trim();
    const sourceLabel = formatBookingSourceLabel(booking.source);
    const policyLabel = booking.refundability === "non-ref"
        ? "Non-Refundable"
        : (booking.refundability === "ref" ? "Flexible / Refundable" : "");

    const logoUrlSafe = isSafePublicHttpUrl(propData.logoUrl || propData.iconUrl || "");
    const cleanCustomNote = String(customNote || "").trim().slice(0, 1500);
    const propAddress = String(propData.address || propData.location || "").trim();
    const propPhone = String(propData.phone || "").trim();
    const contactEmail = senderEmail || cleanMaskedPii(propData.email || "");

    const templateVars = {
        firstName: greetingName,
        lastName: guestLast || "",
        fullName: guestFullName,
        propertyName: propName,
        propertyShort: propShort,
        bookId: refCode,
        source: sourceLabel,
        checkIn: formatHumanDateEmail(checkIn),
        checkInShort: formatReadableShortDate(checkIn),
        checkInRaw: checkIn,
        checkOut: formatHumanDateEmail(checkOut),
        checkOutShort: formatReadableShortDate(checkOut),
        checkOutRaw: checkOut,
        nights: String(nights),
        pax: String(pax),
        room: assignedRoomNames.join(", ") || booking.bookedType || "Assigned on arrival",
        bookedType: booking.bookedType || "Standard",
        roomSummary,
        totalPrice: totalFormatted,
        paid: paidFormatted,
        balanceDue: overpaidNum > 0 ? `Credit ${formatMoneyWithCurrency(overpaidNum, currency)}` : (dueNum > 0 ? dueFormatted : "Paid in Full"),
        policy: policyLabel || "Standard",
        checkInTime,
        checkOutTime,
        phone: propPhone,
        address: propAddress,
        senderEmail: contactEmail,
        guaranteeLink: (plainTextOnly || stripLinks) ? "" : (guaranteeUrl || "")
    };

    const effectiveSubjectTpl = customSubject
        || (templateObj?.subject ? renderMessageTemplateString(templateObj.subject, templateVars) : "")
        || `Booking Confirmation - ${propName} (${refCode})`;
    let subject = sanitizeEmailHeader(renderMessageTemplateString(effectiveSubjectTpl, templateVars));
    if (stripLinks) {
        subject = sanitizeEmailHeader(stripHtmlAndLinksForOta(subject));
    }

    let rawMessageText = "";
    if (customBody && String(customBody).trim()) {
        rawMessageText = renderMessageTemplateString(customBody, templateVars);
    } else if (plainTextOnly && templateObj?.otaPlainBody && String(templateObj.otaPlainBody).trim()) {
        rawMessageText = renderMessageTemplateString(templateObj.otaPlainBody, templateVars);
    } else if (templateObj?.body && String(templateObj.body).trim()) {
        rawMessageText = renderMessageTemplateString(templateObj.body, templateVars);
    } else {
        rawMessageText = [
            `Hi ${greetingName},`,
            ``,
            `Thank you for choosing ${propName}! Your reservation #${refCode} is confirmed.`,
            ``,
            `Check-In: ${formatHumanDateEmail(checkIn)} (from ${checkInTime})`,
            `Check-Out: ${formatHumanDateEmail(checkOut)} (before ${checkOutTime})`,
            `Stay: ${nights} night(s) · ${pax} guest(s)`,
            `Accommodation: ${roomSummary}`,
            policyLabel ? `Policy: ${policyLabel}` : null,
            `Total: ${totalFormatted}`,
            paidNum > 0 ? `Paid: ${paidFormatted}` : null,
            overpaidNum > 0 ? `Credit on Folio: ${formatMoneyWithCurrency(overpaidNum, currency)}` : `Balance Due: ${dueNum > 0 ? dueFormatted : "Paid in Full"}`,
            cleanCustomNote ? `\nNote from ${propName}:\n${cleanCustomNote}` : null
        ].filter(line => line !== null).join("\n");
    }

    if (plainTextOnly || stripLinks) {
        const cleanPlainBody = stripLinks ? stripHtmlAndLinksForOta(rawMessageText) : rawMessageText.trim();
        const plainFooter = [
            ``,
            `---`,
            `Ref: #${refCode} | ${formatHumanDateEmail(checkIn)} -> ${formatHumanDateEmail(checkOut)} (${nights} nt${nights === 1 ? "" : "s"})`,
            `Total: ${totalFormatted} | ${overpaidNum > 0 ? `Credit: ${formatMoneyWithCurrency(overpaidNum, currency)}` : `Balance Due: ${dueNum > 0 ? dueFormatted : "Paid in Full"}`}`,
            propPhone ? `${propName} | ${propPhone}` : propName
        ].join("\n");

        return {
            subject,
            text: `${cleanPlainBody}\n${plainFooter}`,
            html: null,
            isEventStay,
            hasPropertyEvents
        };
    }

    const esc = escapeHtmlEmail;
    const formattedMessageHtml = String(rawMessageText || "")
        .trim()
        .split(/\n{2,}/)
        .map(para => `<p style="margin:0 0 14px;font-size:14px;line-height:1.65;color:#1e293b;">${esc(para).replace(/\n/g, "<br>")}</p>`)
        .join("");

    const htmlCustomNote = cleanCustomNote && !customBody
        ? `<div style="margin:18px 0;padding:14px 16px;background:#f8fafc;border-left:4px solid #4f46e5;border-radius:6px;">
             <div style="font-size:11px;font-weight:700;text-transform:uppercase;letter-spacing:0.06em;color:#4f46e5;margin-bottom:4px;">Note from ${esc(propName)}</div>
             <div style="font-size:14px;line-height:1.5;color:#1e293b;white-space:pre-line;">${esc(cleanCustomNote)}</div>
           </div>`
        : "";

    const htmlSummaryCard = includeSummaryBox
        ? `<table role="presentation" style="width:100%;border-collapse:separate;border-spacing:0;background:#f8fafc;border:1px solid #e2e8f0;border-radius:10px;overflow:hidden;margin:18px 0;">
             <tr>
               <td style="width:50%;padding:12px 14px;border-right:1px solid #e2e8f0;vertical-align:top;">
                 <div style="font-size:10px;font-weight:800;text-transform:uppercase;letter-spacing:0.06em;color:#64748b;">Check-In</div>
                 <div style="font-size:14px;font-weight:800;color:#0f172a;margin-top:3px;">${esc(formatHumanDateEmail(checkIn))}</div>
                 <div style="font-size:11px;color:#64748b;margin-top:2px;">From ${esc(checkInTime)}</div>
               </td>
               <td style="width:50%;padding:12px 14px;vertical-align:top;">
                 <div style="font-size:10px;font-weight:800;text-transform:uppercase;letter-spacing:0.06em;color:#64748b;">Check-Out</div>
                 <div style="font-size:14px;font-weight:800;color:#0f172a;margin-top:3px;">${esc(formatHumanDateEmail(checkOut))}</div>
                 <div style="font-size:11px;color:#64748b;margin-top:2px;">Before ${esc(checkOutTime)}</div>
               </td>
             </tr>
           </table>
           <div style="background:#f8fafc;border:1px solid #e2e8f0;border-radius:10px;padding:12px 14px;margin-bottom:18px;">
             <table role="presentation" style="width:100%;border-collapse:collapse;font-size:12.5px;">
               <tr><td style="padding:3px 0;color:#64748b;">Reference</td><td style="padding:3px 0;text-align:right;font-weight:700;font-family:monospace;color:#0f172a;">#${esc(refCode)} (${esc(sourceLabel)})</td></tr>
               <tr><td style="padding:3px 0;color:#64748b;">Room &amp; Guests</td><td style="padding:3px 0;text-align:right;font-weight:700;color:#0f172a;">${esc(roomSummary)} &middot; ${nights} Nt${nights === 1 ? "" : "s"}, ${pax} Pax</td></tr>
               ${policyLabel ? `<tr><td style="padding:3px 0;color:#64748b;">Policy</td><td style="padding:3px 0;text-align:right;font-weight:600;color:#0f172a;">${esc(policyLabel)}</td></tr>` : ""}
               <tr><td style="padding:6px 0 2px;border-top:1px solid #cbd5e1;font-weight:800;color:#0f172a;">${overpaidNum > 0 ? "Credit on Folio" : "Balance Due"}</td><td style="padding:6px 0 2px;border-top:1px solid #cbd5e1;text-align:right;font-size:14px;font-weight:900;color:${dueNum > 0 ? "#b91c1c" : "#059669"};">${overpaidNum > 0 ? esc(formatMoneyWithCurrency(overpaidNum, currency)) : (dueNum > 0 ? esc(dueFormatted) : "Paid in Full")} <span style="font-size:11px;font-weight:600;color:#64748b;">(Total ${esc(totalFormatted)})</span></td></tr>
             </table>
           </div>`
        : "";

    const htmlGuaranteeBlock = guaranteeUrl && !stripLinks
        ? `<div style="margin:20px 0;padding:15px;background:#eef2ff;border:1px solid #c7d2fe;border-radius:10px;text-align:center;">
             <div style="font-size:13px;font-weight:700;color:#1e1b4b;margin-bottom:5px;">Secure Your Reservation Card</div>
             <div style="font-size:12px;color:#4338ca;margin-bottom:10px;">Use our encrypted Stripe link below to keep a valid card on file.</div>
             <a href="${esc(guaranteeUrl)}" style="display:inline-block;padding:10px 20px;background:#4f46e5;color:#ffffff;text-decoration:none;font-weight:700;font-size:13px;border-radius:8px;">Complete Card Guarantee</a>
           </div>`
        : "";

    const html = `<!DOCTYPE html>
<html>
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1.0"></head>
<body style="margin:0;padding:0;background:#f1f5f9;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;color:#0f172a;">
  <div style="max-width:600px;margin:24px auto;background:#ffffff;border-radius:14px;overflow:hidden;border:1px solid #e2e8f0;box-shadow:0 4px 16px rgba(15,23,42,0.06);">
    <div style="background:#0f172a;padding:22px 26px;color:#ffffff;">
      <table role="presentation" style="width:100%;border-collapse:collapse;">
        <tr>
          <td style="vertical-align:middle;">
            ${logoUrlSafe ? `<img src="${esc(logoUrlSafe)}" alt="${esc(propName)}" style="height:38px;max-width:160px;object-fit:contain;display:block;margin-bottom:8px;border-radius:6px;">` : ""}
            <div style="font-size:19px;font-weight:800;letter-spacing:-0.02em;color:#ffffff;">${esc(propName)}</div>
            <div style="font-size:12px;color:#94a3b8;margin-top:2px;">Guest Reservation Message</div>
          </td>
          <td style="text-align:right;vertical-align:top;">
            <span style="display:inline-block;background:#10b981;color:#ffffff;font-size:11px;font-weight:800;text-transform:uppercase;letter-spacing:0.06em;padding:4px 10px;border-radius:999px;">#${esc(refCode)}</span>
          </td>
        </tr>
      </table>
    </div>
    <div style="padding:24px 26px;">
      ${formattedMessageHtml}
      ${htmlCustomNote}
      ${htmlSummaryCard}
      ${htmlGuaranteeBlock}
      <div style="margin-top:20px;padding-top:16px;border-top:1px solid #e2e8f0;font-size:12px;line-height:1.6;color:#64748b;">
        <div>Reply directly to this email${contactEmail ? ` (<a href="mailto:${esc(contactEmail)}" style="color:#4f46e5;text-decoration:none;">${esc(contactEmail)}</a>)` : ""}${propPhone ? ` or contact us at ${esc(propPhone)}` : ""}.</div>
        ${propAddress ? `<div style="margin-top:4px;color:#94a3b8;">${esc(propName)} &middot; ${esc(propAddress)}</div>` : ""}
      </div>
    </div>
  </div>
</body>
</html>`;

    const textLines = [
        rawMessageText.trim(),
        "",
        `--- Reservation Summary ---`,
        `Reference: #${refCode} (${sourceLabel})`,
        `Guest: ${guestFullName}`,
        `Check-In: ${formatHumanDateEmail(checkIn)} (from ${checkInTime})`,
        `Check-Out: ${formatHumanDateEmail(checkOut)} (before ${checkOutTime})`,
        `Accommodation: ${roomSummary} (${nights} nt${nights === 1 ? "" : "s"}, ${pax} pax)`,
        `Total: ${totalFormatted}${paidNum > 0 ? ` | Paid: ${paidFormatted}` : ""} | Balance: ${dueNum > 0 ? dueFormatted : "Paid in Full"}`,
        guaranteeUrl && !stripLinks ? `\nCard Guarantee Link: ${guaranteeUrl}` : null,
        "",
        `${propName}${propPhone ? ` · ${propPhone}` : ""}${contactEmail ? ` · ${contactEmail}` : ""}`
    ].filter(line => line !== null);

    return {
        subject,
        html,
        text: textLines.join("\n"),
        isEventStay,
        hasPropertyEvents
    };
}

function createGmailSmtpTransport(authUser, authPass) {
    const nodemailer = require("nodemailer");
    return nodemailer.createTransport({
        host: "smtp.gmail.com",
        port: 465,
        secure: true,
        disableFileAccess: true,
        disableUrlAccess: true,
        auth: {
            user: authUser,
            pass: authPass
        }
    });
}

async function sendBookingConfirmationCore({
    bookingId,
    bookingData,
    propData,
    canonPropId,
    masterPricing = null,
    actor = "PMS",
    toEmailOverride = "",
    templateId = "",
    customSubject = "",
    customBody = "",
    customNote = "",
    plainTextOnly = false,
    stripLinks = false,
    includeSummaryBox = true,
    includeGuaranteeLink = false,
    guaranteeBaseUrl = "",
    badgeTarget = "auto",
    allowSkipIfUnconfigured = false
}) {
    const resolvedCanonProp = toCanonicalProp(canonPropId || bookingData?.property || "");
    const { user: smtpAuthUser, pass: smtpAuthPass, senderOverride } = await getPropertySmtpConfig(resolvedCanonProp);

    if (!smtpAuthUser || !smtpAuthPass) {
        if (allowSkipIfUnconfigured) {
            console.log(`[Email Confirmation] Gmail SMTP not configured for ${resolvedCanonProp}; skipping auto-email for ${bookingId}.`);
            return { ok: false, skipped: true, reason: "smtp_not_configured" };
        }
        throw new HttpsError(
            "failed-precondition",
            "Gmail credentials are not saved for this property yet. Open Setup Wizard -> Step 1 -> Guest Email & Templates to connect Gmail."
        );
    }

    const candidateEmail = sanitizeEmailHeader(
        cleanMaskedPii(toEmailOverride || bookingData?.email || "")
    ).toLowerCase();
    if (!EMAIL_SIMPLE_RE.test(candidateEmail)) {
        if (allowSkipIfUnconfigured) {
            return { ok: false, skipped: true, reason: "no_valid_guest_email" };
        }
        throw new HttpsError("invalid-argument", "Guest email address is missing or invalid.");
    }

    const senderEmail = resolvePropertySenderEmail(propData, resolvedCanonProp, smtpAuthUser, senderOverride);
    if (!EMAIL_SIMPLE_RE.test(senderEmail)) {
        if (allowSkipIfUnconfigured) {
            return { ok: false, skipped: true, reason: "no_sender_email" };
        }
        throw new HttpsError("failed-precondition", "Could not resolve a sender email address for this property.");
    }

    const templatesList = Array.isArray(propData?.emailTemplates) ? propData.emailTemplates : [];
    const templateObj = templateId ? templatesList.find(t => t && t.id === templateId) || null : null;
    const isProxy = isOtaProxyEmail(candidateEmail);
    const effectivePlainOnly = Boolean(plainTextOnly || (isProxy && templateObj?.stripLinksForProxy !== false));
    const effectiveStripLinks = Boolean(stripLinks || effectivePlainOnly || isProxy);

    const pricingData = masterPricing || await loadShardedMasterPricing(resolvedCanonProp);
    let guaranteeToken = bookingData?.stripeGuaranteeToken || "";
    if (includeGuaranteeLink && !effectiveStripLinks && !guaranteeToken) {
        guaranteeToken = generateGuaranteeToken();
    }

    const guaranteeUrl = (includeGuaranteeLink && !effectiveStripLinks)
        ? buildConfirmationGuaranteeUrl({
            bookingId,
            guaranteeToken,
            propData,
            guaranteeBaseUrl
        })
        : "";

    const emailContent = buildBookingConfirmationEmail({
        bookingId,
        booking: bookingData,
        propData,
        canonPropId: resolvedCanonProp,
        masterPricing: pricingData,
        senderEmail,
        customSubject,
        customBody,
        customNote,
        templateObj,
        plainTextOnly: effectivePlainOnly,
        stripLinks: effectiveStripLinks,
        includeSummaryBox,
        guaranteeUrl
    });

    const transporter = createGmailSmtpTransport(smtpAuthUser, smtpAuthPass);
    const displayFromName = sanitizeEmailHeader(propData?.name || propData?.short || resolvedCanonProp || "Reservations").replace(/"/g, "'");
    const mailOptions = {
        from: `"${displayFromName}" <${senderEmail}>`,
        replyTo: senderEmail,
        to: candidateEmail,
        subject: emailContent.subject,
        text: emailContent.text
    };
    if (emailContent.html) {
        mailOptions.html = emailContent.html;
    }

    let info;
    try {
        info = await transporter.sendMail(mailOptions);
    } catch (smtpErr) {
        const msg = String(smtpErr?.message || "SMTP send error");
        if (/invalid login|username and password not accepted|535/i.test(msg)) {
            throw new HttpsError("failed-precondition", "Gmail rejected login. Make sure 2-Step Verification is ON and use a 16-character Google App Password (in Setup Wizard -> Step 1).");
        }
        throw new HttpsError("internal", `Email send failed: ${msg}`);
    }

    const nowIso = new Date().toISOString();
    const effectiveBadge = badgeTarget || templateObj?.badgeTarget || "auto";
    const updatePayload = {
        confirmationSentAt: nowIso,
        confirmationSentTo: candidateEmail,
        confirmationSentFrom: senderEmail,
        lastEmailTemplateName: templateObj?.name || (customSubject ? "Custom Message" : "Confirmation")
    };

    if (effectiveBadge === "confirm_peak") {
        updatePayload.emailConfirm = 1;
    } else if (effectiveBadge === "confirm_std") {
        updatePayload.emailConfirm = 2;
    } else if (effectiveBadge === "prepost") {
        updatePayload.emailPrePost = "sent";
    } else if (effectiveBadge === "special") {
        updatePayload.emailSpecial = true;
    } else if (effectiveBadge === "auto") {
        const prevEc = bookingData?.emailConfirm;
        if (prevEc === 2 || prevEc === "not_fmp") updatePayload.emailConfirm = 2;
        else if (prevEc) updatePayload.emailConfirm = 1;
        else updatePayload.emailConfirm = (emailContent.hasPropertyEvents && !emailContent.isEventStay) ? 2 : 1;
    }

    const tplLabel = templateObj?.name ? ` [${templateObj.name}]` : "";
    const modeLabel = emailContent.html ? "" : " (Plain Text / OTA Safe)";
    updatePayload.auditLog = admin.firestore.FieldValue.arrayUnion({
        ts: nowIso,
        user: actor,
        msg: `Email sent${tplLabel}${modeLabel} to ${candidateEmail} from ${senderEmail}`
    });

    if (guaranteeToken && !bookingData?.stripeGuaranteeToken) {
        updatePayload.stripeGuaranteeToken = guaranteeToken;
    }
    if (toEmailOverride && candidateEmail !== String(bookingData?.email || "").trim().toLowerCase()) {
        updatePayload.email = candidateEmail;
    }

    await staffColRef().doc(bookingId).update(updatePayload);

    return {
        ok: true,
        sentTo: candidateEmail,
        sentFrom: senderEmail,
        sentAt: nowIso,
        emailConfirm: updatePayload.emailConfirm ?? bookingData?.emailConfirm ?? 0,
        emailPrePost: updatePayload.emailPrePost ?? bookingData?.emailPrePost ?? false,
        emailSpecial: updatePayload.emailSpecial ?? bookingData?.emailSpecial ?? false,
        plainTextSent: !emailContent.html,
        isEventStay: emailContent.isEventStay,
        messageId: info?.messageId || ""
    };
}

exports.savePropertyEmailConfig = onCall({
    region: "asia-southeast1",
    memory: "256MiB",
    cors: true
}, async (request) => {
    if (!request.auth) {
        throw new HttpsError("unauthenticated", "Sign in required to save email configuration.");
    }
    const data = request.data || {};
    const canonPropId = toCanonicalProp(String(data.propertyId || "").trim());
    if (!canonPropId) {
        throw new HttpsError("invalid-argument", "Missing propertyId.");
    }

    const propSnap = await propDocRef(canonPropId).get();
    if (!propSnap.exists) {
        throw new HttpsError("not-found", "Property not found.");
    }

    if (data.action === "clear") {
        await privateEmailConfigRef(canonPropId).delete();
        await propDocRef(canonPropId).set({
            smtpConfigured: false,
            smtpUserDisplay: "",
            updatedAt: new Date().toISOString()
        }, { merge: true });
        return { ok: true, smtpConfigured: false, smtpUserDisplay: "" };
    }

    const smtpUserInput = sanitizeEmailHeader(data.smtpUser || "").toLowerCase();
    const rawAppPass = String(data.smtpAppPass || "").replace(/\s+/g, "").trim();
    const senderOverride = sanitizeEmailHeader(data.confirmationEmail || "").toLowerCase();

    if (!EMAIL_SIMPLE_RE.test(smtpUserInput)) {
        throw new HttpsError("invalid-argument", "Enter a valid Gmail / Google Workspace email address.");
    }

    const existingSnap = await privateEmailConfigRef(canonPropId).get();
    const existingPass = existingSnap.exists ? String(existingSnap.data()?.smtpAppPass || "").trim() : "";
    const finalPass = rawAppPass || existingPass;

    if (!finalPass) {
        throw new HttpsError("invalid-argument", "Paste your 16-character Google App Password.");
    }

    await privateEmailConfigRef(canonPropId).set({
        propertyId: canonPropId,
        smtpUser: smtpUserInput,
        smtpAppPass: finalPass,
        confirmationEmail: EMAIL_SIMPLE_RE.test(senderOverride) ? senderOverride : "",
        updatedAt: new Date().toISOString()
    }, { merge: true });

    await propDocRef(canonPropId).set({
        smtpConfigured: true,
        smtpUserDisplay: smtpUserInput,
        updatedAt: new Date().toISOString()
    }, { merge: true });

    return {
        ok: true,
        smtpConfigured: true,
        smtpUserDisplay: smtpUserInput
    };
});

exports.testPropertyEmailConfig = onCall({
    region: "asia-southeast1",
    memory: "256MiB",
    cors: true
}, async (request) => {
    if (!request.auth) {
        throw new HttpsError("unauthenticated", "Sign in required to send a test email.");
    }
    const data = request.data || {};
    const canonPropId = toCanonicalProp(String(data.propertyId || "").trim());
    if (!canonPropId) {
        throw new HttpsError("invalid-argument", "Missing propertyId.");
    }

    const propSnap = await propDocRef(canonPropId).get();
    if (!propSnap.exists) {
        throw new HttpsError("not-found", "Property not found.");
    }
    const propData = propSnap.data() || {};
    const saved = await getPropertySmtpConfig(canonPropId);

    const smtpUserToUse = sanitizeEmailHeader(data.smtpUserOverride || saved.user || "").toLowerCase();
    const smtpPassToUse = String(data.smtpAppPassOverride || "").replace(/\s+/g, "").trim() || saved.pass;
    const toEmail = sanitizeEmailHeader(data.testToEmail || smtpUserToUse || "").toLowerCase();

    if (!EMAIL_SIMPLE_RE.test(smtpUserToUse) || !smtpPassToUse) {
        throw new HttpsError("failed-precondition", "Enter both Gmail address and 16-character App Password first.");
    }
    if (!EMAIL_SIMPLE_RE.test(toEmail)) {
        throw new HttpsError("invalid-argument", "Enter a valid destination email address for the test.");
    }

    const senderOverride = sanitizeEmailHeader(data.confirmationEmailOverride || saved.senderOverride || propData.confirmationEmail || "").toLowerCase();
    const resolvedFrom = resolvePropertySenderEmail(
        { ...propData, confirmationEmail: senderOverride },
        canonPropId,
        smtpUserToUse,
        senderOverride
    ) || smtpUserToUse;

    const propName = sanitizeEmailHeader(propData.name || propData.short || canonPropId);
    const transporter = createGmailSmtpTransport(smtpUserToUse, smtpPassToUse);

    try {
        const info = await transporter.sendMail({
            from: `"${propName.replace(/"/g, "'")}" <${resolvedFrom}>`,
            replyTo: resolvedFrom,
            to: toEmail,
            subject: `PMS Test Email — ${propName}`,
            text: `Success! Your PMS Gmail connection for ${propName} is working.\n\nAuthenticated Mailbox: ${smtpUserToUse}\nResolved Property Sender (From): ${resolvedFrom}\n\nNote: If your inbox shows "${smtpUserToUse}" instead of "${resolvedFrom}", add "${resolvedFrom}" under Gmail -> Settings -> Accounts -> Send mail as (with "Treat as an alias" checked).`
        });

        return {
            ok: true,
            sentTo: toEmail,
            sentFrom: resolvedFrom,
            smtpUserUsed: smtpUserToUse,
            messageId: info?.messageId || ""
        };
    } catch (err) {
        const msg = String(err?.message || "SMTP connection failed");
        if (/invalid login|username and password not accepted|535/i.test(msg)) {
            throw new HttpsError(
                "failed-precondition",
                "Gmail rejected the username or App Password. Verify 2-Step Verification is ON and use a 16-character App Password from myaccount.google.com -> Security -> App passwords."
            );
        }
        throw new HttpsError("internal", `Test email failed: ${msg}`);
    }
});

exports.sendBookingConfirmation = onCall({
    region: "asia-southeast1",
    memory: "256MiB",
    cors: true
}, async (request) => {
    if (!request.auth) {
        throw new HttpsError("unauthenticated", "Authentication required to send confirmation emails.");
    }
    const data = request.data || {};
    const bookingId = String(data.bookingId || "").trim();
    if (!bookingId) {
        throw new HttpsError("invalid-argument", "Missing bookingId.");
    }

    const docSnap = await staffColRef().doc(bookingId).get();
    if (!docSnap.exists) {
        throw new HttpsError("not-found", "Reservation not found.");
    }
    const bookingData = docSnap.data() || {};
    const canonPropId = toCanonicalProp(bookingData.property);
    const propSnap = canonPropId ? await propDocRef(canonPropId).get() : null;
    const propData = propSnap && propSnap.exists ? (propSnap.data() || {}) : {};
    const actor = String(request.auth.token?.email || "STAFF").toUpperCase();

    return await sendBookingConfirmationCore({
        bookingId,
        bookingData,
        propData,
        canonPropId,
        actor,
        toEmailOverride: String(data.toEmailOverride || "").trim(),
        templateId: String(data.templateId || "").trim(),
        customSubject: String(data.customSubject || "").trim(),
        customBody: String(data.customBody || ""),
        customNote: String(data.customNote || "").trim(),
        plainTextOnly: Boolean(data.plainTextOnly),
        stripLinks: Boolean(data.stripLinks),
        includeSummaryBox: data.includeSummaryBox !== false,
        includeGuaranteeLink: Boolean(data.includeGuaranteeLink),
        guaranteeBaseUrl: String(data.guaranteeBaseUrl || "").trim(),
        badgeTarget: String(data.badgeTarget || "auto").trim(),
        allowSkipIfUnconfigured: false
    });
});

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

const PASSPORT_OCR_PROMPT = `Analyze this passport biographical page photo carefully. Use BOTH the visual fields and the 2-line machine-readable zone (MRZ) at the bottom of the passport page to cross-verify accuracy. Return a flat JSON object with:
- firstName: First given name word only, uppercase (empty string if unreadable)
- middleName: Any remaining given name words separated by spaces, uppercase (empty string if none)
- lastName: Surname / family name, uppercase (empty string if unreadable)
- gender: Exactly "M" or "F" from Sex field or MRZ
- passportNumber: Document / passport number without spaces or "<" filler characters, uppercase
- nationality: Exactly the 3-letter ISO-style country code from Nationality or MRZ (e.g. "GBR", "USA", "THA", "D" -> "DEU")
- dobDay: Strictly 2-digit day of birth ("01"-"31")
- dobMonth: Strictly 2-digit month of birth ("01"-"12")
- dobYear: Strictly 4-digit year of birth (e.g. "1994")`;

const PASSPORT_OCR_SCHEMA = {
    type: Type.OBJECT,
    properties: {
        firstName: { type: Type.STRING, description: "First given name only, uppercase" },
        middleName: { type: Type.STRING, description: "Remaining given names if any, else empty string" },
        lastName: { type: Type.STRING, description: "Surname / family name, uppercase" },
        gender: { type: Type.STRING, description: "M or F" },
        passportNumber: { type: Type.STRING, description: "Passport document number without spaces" },
        nationality: { type: Type.STRING, description: "3-letter nationality code" },
        dobDay: { type: Type.STRING, description: "2-digit birth day" },
        dobMonth: { type: Type.STRING, description: "2-digit birth month" },
        dobYear: { type: Type.STRING, description: "4-digit birth year" }
    }
};

const PASSPORT_OCR_MODELS = ["gemini-2.5-flash", "gemini-4-hydrogen", "gemini-3.1-flash-lite"];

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
    const dataUrlMatch = cleanBase64.match(/^data:(image\/(?:jpeg|jpg|png|webp));base64,(.+)$/is);
    if (dataUrlMatch) {
        mimeType = dataUrlMatch[1].toLowerCase() === "image/jpg" ? "image/jpeg" : dataUrlMatch[1].toLowerCase();
        cleanBase64 = dataUrlMatch[2];
    }
    cleanBase64 = cleanBase64.replace(/\s+/g, "");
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
                if (/NOT_FOUND|not found|is not supported|\b404\b|GenerateRequestsPerDay|quotaValue|RESOURCE_EXHAUSTED|\b429\b|UNAVAILABLE|\b503\b|high demand|timed out|abort/i.test(msg)) {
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
        const body = (req.body && typeof req.body === "object") ? req.body : {};
        const rawChanPropId = body.property_id || body.payload?.property_id || body.raw_message?.property_id || body.booking?.property_id;
        const chanPropId = typeof rawChanPropId === "string" ? rawChanPropId.trim() : "";
        const rawRevId = body.revision_id || body.booking_revision_id || body.payload?.revision_id || body.payload?.booking_revision_id || body.id;
        const revId = (rawRevId !== undefined && rawRevId !== null) ? String(rawRevId).trim() : "";
        const rawChannexBookingId = body.booking_id || body.payload?.booking_id || body.booking?.id;
        const channexBookingId = (rawChannexBookingId !== undefined && rawChannexBookingId !== null) ? String(rawChannexBookingId).trim() : "";

        const safeRevDocId = toSafeFirestoreDocId(revId);
        if (safeRevDocId) {
            await db.collection("raw_channex_webhooks").doc(safeRevDocId).set({
                receivedAt: admin.firestore.FieldValue.serverTimestamp(),
                payload: body
            }, { merge: true });
        }

        const propsSnap = await propsColRef().get();

        let targetProperty = null;
        let targetPropId = null;

        if (chanPropId) {
            propsSnap.forEach(docSnap => {
                const data = docSnap.data();
                if (data?.channex?.apiKey && String(data.channex.propId || "").trim() === chanPropId) {
                    targetProperty = data;
                    targetPropId = docSnap.id;
                }
            });
        } else {
            const configuredProps = propsSnap.docs.filter(d => d.data()?.channex?.apiKey && d.data()?.channex?.propId);
            if (configuredProps.length === 1) {
                targetProperty = configuredProps[0].data();
                targetPropId = configuredProps[0].id;
            }
        }

        if (!targetProperty || !targetProperty.channex?.apiKey) {
            console.error("Unmapped or missing Channex Property ID:", chanPropId || "(empty)");
            return res.status(200).send({ ok: true, msg: "Property not mapped in PMS" });
        }

        const apiKey = targetProperty.channex.apiKey;
        const channexHost = getAllowedChannexHost(targetProperty.channex);

        const ackRevision = async () => {
            if (revId && revId !== channexBookingId) {
                try {
                    await axios.post(`https://${channexHost}/api/v1/booking_revisions/${encodeURIComponent(revId)}/ack`, {}, {
                        headers: { "user-api-key": apiKey },
                        timeout: 15000
                    });
                    console.log(`[CHANNEX] Successfully acknowledged revision ${revId} on ${channexHost}`);
                } catch (ackErr) {
                    console.warn(`[CHANNEX] Ack notice for ${revId}:`, formatAxiosErrorSummary(ackErr));
                }
            }
        };

        let booking = body.raw_message || body.booking || body.payload?.booking || body.data?.attributes;
        if (!booking || !booking.rooms) {
            if (revId) {
                try {
                    const revRes = await axios.get(`https://${channexHost}/api/v1/booking_revisions/${encodeURIComponent(revId)}`, {
                        headers: { "user-api-key": apiKey },
                        timeout: 15000
                    });
                    booking = revRes.data?.data?.attributes || booking || body;
                } catch (fetchErr) {
                    console.warn(`[CHANNEX] Could not fetch revision ${revId}, checking direct booking...`);
                }
            }

            if ((!booking || !booking.rooms) && channexBookingId) {
                try {
                    const bRes = await axios.get(`https://${channexHost}/api/v1/bookings/${encodeURIComponent(channexBookingId)}`, {
                        headers: { "user-api-key": apiKey },
                        timeout: 15000
                    });
                    booking = bRes.data?.data?.attributes || booking || body;
                } catch (bErr) {
                    console.warn(`[CHANNEX] Direct booking fetch notice:`, formatAxiosErrorSummary(bErr));
                }
            }
        }

        const propAliasMap = new Map();
        propsSnap.forEach(dSnap => {
            const pData = dSnap.data() || {};
            [dSnap.id, pData.short, pData.shortCode, pData.name].filter(Boolean).forEach(alias => {
                const k = String(alias).trim().toLowerCase();
                if (k && !propAliasMap.has(k)) propAliasMap.set(k, dSnap.id);
            });
        });
        const matchesWebhookProperty = rawProp => {
            if (!rawProp) return false;
            const k = String(rawProp).trim().toLowerCase();
            return k === targetPropId.toLowerCase() || propAliasMap.get(k) === targetPropId;
        };

        if (!booking) {
            await ackRevision();
            return res.status(200).send({ ok: true, msg: "Acknowledged ping (no booking payload)" });
        }

        const bookId = booking.ota_reservation_code || booking.channel_reservation_code || booking.ota_booking_id || booking.channel_booking_id || channexBookingId || revId;
        const staffRef = staffColRef();
        const batch = db.batch();

        if (booking.status === 'cancelled' || booking.status === 'canceled' || body.event === 'booking_cancelled') {
            const existingByBookId = await staffRef.where("bookId", "==", bookId).get();
            const cancelRoomIndex = buildActiveRoomIndex(targetProperty);
            let cancelMinIn = null;
            let cancelMaxOut = null;
            const cancelCats = new Set();
            existingByBookId.forEach(docSnap => {
                const cur = docSnap.data();
                if (!matchesWebhookProperty(cur.property)) return;
                const freedRooms = (Array.isArray(cur.rooms) && cur.rooms.length ? cur.rooms : (cur.room ? [cur.room] : [])).filter(Boolean);
                const freedText = freedRooms.length > 0 ? `Freed: ${freedRooms.join(', ')}` : 'Was unassigned';
                const cIn = cur.checkIn || cur.start;
                const cOut = cur.checkOut || cur.end;
                if (cIn && (!cancelMinIn || cIn < cancelMinIn)) cancelMinIn = cIn;
                if (cOut && (!cancelMaxOut || cOut > cancelMaxOut)) cancelMaxOut = cOut;
                collectServerBookingCategories(cur, cancelRoomIndex).forEach(cat => cancelCats.add(cat));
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
            if (cancelMinIn && cancelMaxOut) {
                try {
                    await syncChannexAvailabilityReliable({
                        propId: targetPropId,
                        propData: targetProperty,
                        checkIn: cancelMinIn,
                        checkOut: cancelMaxOut,
                        roomTypes: Array.from(cancelCats),
                        source: "webhook_cancel",
                        dedupeRecent: false,
                        allowQueue: true,
                        inlineRetries: 2
                    });
                } catch (syncErr) {
                    console.warn(`[CHANNEX] Cancel availability push warning for ${bookId}:`, formatAxiosErrorSummary(syncErr));
                }
            }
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

        const channexMap = parseJsonArrayServer(targetProperty.channexMap);
        const channexRateMap = parseJsonArrayServer(targetProperty.channexRateMap);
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
        const otaExtraCharges = allServices
            .map((srv, idx) => {
                if (!srv || typeof srv !== 'object') return null;
                const amt = Number(parseMoney(srv.total_price ?? srv.price).toFixed(2));
                const qty = Math.max(1, parseInt(srv.quantity ?? srv.qty ?? 1, 10) || 1);
                const desc = String(srv.name || srv.title || 'OTA ADD-ON').trim().toUpperCase();
                if (!desc || !(amt > 0)) return null;
                return {
                    id: `ota_${idx}_${Date.now()}`,
                    desc,
                    amt,
                    qty,
                    date: checkIn !== "9999-99-99" ? checkIn : new Date().toISOString().split('T')[0],
                    source: "ota"
                };
            })
            .filter(Boolean);
        const otaExtraTotal = Number(otaExtraCharges.reduce((sum, c) => sum + c.amt, 0).toFixed(2));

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
        const webhookRoomIndex = buildActiveRoomIndex(targetProperty);
        const { aliasToRoomId, stripKey } = webhookRoomIndex;

        const isDormBooking = bookedTypeStr.toLowerCase().includes('dorm');
        const findCategoryRooms = catQuery => {
            const qUp = String(catQuery || "").toUpperCase().trim();
            if (!qUp) return [];
            const exact = targetRooms.filter(r => (r.type || r.category || "").toUpperCase().trim() === qUp);
            if (exact.length > 0) return exact;
            return targetRooms.filter(r => {
                const rType = (r.type || r.category || "").toUpperCase().trim();
                return rType && (qUp.includes(rType) || rType.includes(qUp));
            });
        };
        const matchedSampleRoom = findCategoryRooms(bookedTypeStr)[0] || null;
        const isDoubleDormBed = isDormBooking && (
            /\b(double|queen|king|couple|2\s*pax)\b/i.test(bookedTypeStr) ||
            (parseInt(matchedSampleRoom?.capacity, 10) || 1) >= 2
        );
        const perBedPaxCap = isDoubleDormBed ? Math.max(2, parseInt(matchedSampleRoom?.capacity, 10) || 2) : 1;
        const unitsNeeded = isDormBooking
            ? Math.max(1, rooms.length, Math.ceil(pax / perBedPaxCap))
            : Math.max(1, rooms.length);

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
        const preCheckByBookId = await staffRef.where("bookId", "==", bookId).get();
        const preMatchedDoc = preCheckByBookId.docs.find(d => matchesWebhookProperty(d.data()?.property)) || null;
        const recordId = preMatchedDoc ? preMatchedDoc.id : ("CX" + Math.random().toString(36).substr(2, 9));
        const preVaulted = (!preMatchedDoc || !preMatchedDoc.data()?.stripePaymentMethodId)
            ? await tryVaultChannexCard(recordId, {
                property: targetPropId,
                bookId,
                firstName,
                lastName,
                email: rawEmail || preMatchedDoc?.data()?.email || "",
                phone: rawPhone || preMatchedDoc?.data()?.phone || ""
            })
            : null;

        const resolveCanonicalRoomKey = rid => {
            if (!rid) return "";
            const up = String(rid).trim().toUpperCase();
            return aliasToRoomId.get(up) || aliasToRoomId.get(stripKey(up)) || up;
        };

        const allocateFreeRooms = (occupiedSet, excludedKeys = []) => {
            const chosen = [];
            const chosenUpper = new Set(excludedKeys.map(k => String(k || "").toUpperCase()));
            for (let i = 0; i < unitsNeeded; i++) {
                const slotCat = roomCategories[i] || bookedTypeStr;
                const candidates = findCategoryRooms(slotCat);
                const freeRoom = candidates.find(r => {
                    const canonKey = resolveCanonicalRoomKey(r.id);
                    const rawUp = String(r.id || "").trim().toUpperCase();
                    return canonKey && !occupiedSet.has(canonKey) && !occupiedSet.has(rawUp) && !chosenUpper.has(canonKey) && !chosenUpper.has(rawUp);
                });
                if (freeRoom) {
                    const canonKey = resolveCanonicalRoomKey(freeRoom.id);
                    chosen.push(freeRoom.id);
                    occupiedSet.add(canonKey);
                    occupiedSet.add(String(freeRoom.id).trim().toUpperCase());
                    chosenUpper.add(canonKey);
                } else {
                    chosen.push("");
                }
            }
            return chosen;
        };

        const lockRef = db.collection("system").doc("booking_locks").collection("props").doc(targetPropId);
        let autoConfirmTarget = null;
        let webhookSyncMinIn = null;
        let webhookSyncMaxOut = null;
        const webhookSyncCats = new Set();
        const expandWebhookSync = (cIn, cOut, ...cats) => {
            if (YMD_RE.test(String(cIn || "")) && (!webhookSyncMinIn || cIn < webhookSyncMinIn)) webhookSyncMinIn = cIn;
            if (YMD_RE.test(String(cOut || "")) && (!webhookSyncMaxOut || cOut > webhookSyncMaxOut)) webhookSyncMaxOut = cOut;
            cats.filter(Boolean).forEach(c => webhookSyncCats.add(c));
        };

        await db.runTransaction(async (tx) => {
            webhookSyncMinIn = null;
            webhookSyncMaxOut = null;
            webhookSyncCats.clear();
            await tx.get(lockRef);
            const allStaffSnap = await tx.get(staffRef);
            const existingMatchedDocs = [];
            const activePropBookings = [];

            allStaffSnap.forEach(dSnap => {
                const b = dSnap.data() || {};
                if (!matchesWebhookProperty(b.property)) return;
                if (b.bookId === bookId) existingMatchedDocs.push(dSnap);
                activePropBookings.push({ _docId: dSnap.id, ...b });
            });

            const buildOccupiedSet = (excludeDocIds = new Set()) => {
                const occ = new Set();
                activePropBookings.forEach(b => {
                    if (excludeDocIds.has(b._docId)) return;
                    const bRooms = (Array.isArray(b.rooms) && b.rooms.length > 0 ? b.rooms : (b.room ? [b.room] : []))
                        .map(r => String(r || "").trim())
                        .filter(Boolean);
                    if (bRooms.length === 0) return;
                    if (!isOccupyingServerBooking(b.status, true)) return;
                    if (b.checkIn < checkOut && b.checkOut > checkIn) {
                        bRooms.forEach(rid => {
                            const up = String(rid).toUpperCase().trim();
                            occ.add(up);
                            const mapped = resolveCanonicalRoomKey(rid);
                            if (mapped) occ.add(mapped);
                        });
                    }
                });
                return occ;
            };

            const nowIsoTx = new Date().toISOString();
            tx.set(lockRef, { lastWebhookAt: nowIsoTx, lastWebhookBookId: bookId }, { merge: true });

            if (existingMatchedDocs.length > 0) {
                for (const docSnap of existingMatchedDocs) {
                    const currentData = docSnap.data();
                    const hwEffectiveCommission = otaCommission > 0 ? otaCommission : 0;
                    const newTotalFixed = Number(totalPrice.toFixed(2));
                    const newNetFixed = Number((totalPrice - hwEffectiveCommission).toFixed(2));

                    const occExcludingSelf = buildOccupiedSet(new Set([docSnap.id]));
                    const existingRoomsRaw = (Array.isArray(currentData.rooms) && currentData.rooms.length > 0
                        ? currentData.rooms
                        : (currentData.room ? [currentData.room] : [])).filter(Boolean);

                    let resolvedModRooms = [];
                    const conflictDroppedRooms = [];
                    if (existingRoomsRaw.length > 0) {
                        for (let i = 0; i < existingRoomsRaw.length; i++) {
                            const curRid = existingRoomsRaw[i];
                            const curKey = resolveCanonicalRoomKey(curRid);
                            const alreadyUsed = resolvedModRooms.some(r => resolveCanonicalRoomKey(r) === curKey);
                            if (curKey && !occExcludingSelf.has(curKey) && !alreadyUsed) {
                                resolvedModRooms.push(curRid);
                                occExcludingSelf.add(curKey);
                            } else {
                                conflictDroppedRooms.push(curRid);
                                const slotCat = roomCategories[i] || bookedTypeStr;
                                const replacement = findCategoryRooms(slotCat).find(cand => {
                                    const candKey = resolveCanonicalRoomKey(cand.id);
                                    return candKey && !occExcludingSelf.has(candKey) && !resolvedModRooms.some(r => resolveCanonicalRoomKey(r) === candKey);
                                });
                                if (replacement) {
                                    resolvedModRooms.push(replacement.id);
                                    occExcludingSelf.add(resolveCanonicalRoomKey(replacement.id));
                                } else {
                                    resolvedModRooms.push("");
                                }
                            }
                        }
                    } else {
                        resolvedModRooms = allocateFreeRooms(occExcludingSelf);
                    }
                    const resolvedPrimaryRoom = resolvedModRooms.find(Boolean) || "";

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
                    if (conflictDroppedRooms.length > 0) {
                        modChanges.push(`Reassigned due to date conflict: ${conflictDroppedRooms.join(', ')} -> ${resolvedModRooms.filter(Boolean).join(', ') || 'UNASSIGNED'}`);
                    }
                    const modSummary = modChanges.length > 0 ? modChanges.join(' • ') : 'Reservation details updated';

                    const origUnitsCount = (Array.isArray(currentData.rooms) && currentData.rooms.length > 0)
                        ? currentData.rooms.length
                        : resolvedModRooms.length;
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
                        room: resolvedPrimaryRoom,
                        rooms: resolvedModRooms,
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
                    if (preVaulted && !currentData.stripePaymentMethodId) {
                        updateFields.stripeCustomerId = preVaulted.stripeCustomerId;
                        updateFields.stripePaymentMethodId = preVaulted.stripePaymentMethodId;
                        updateFields.stripeCard = preVaulted.stripeCard;
                        updateFields.badCC = false;
                    }
                    if (!Array.isArray(currentData.extraCharges) && otaExtraCharges.length > 0 && otaExtraTotal <= newTotalFixed + 0.01) {
                        updateFields.extraCharges = otaExtraCharges;
                    }

                    tx.update(docSnap.ref, updateFields);
                    expandWebhookSync(
                        currentData.checkIn || currentData.start,
                        currentData.checkOut || currentData.end,
                        ...collectServerBookingCategories(currentData, webhookRoomIndex)
                    );
                    expandWebhookSync(
                        checkIn,
                        checkOut,
                        ...collectServerBookingCategories({ rooms: resolvedModRooms, bookedType: bookedTypeStr }, webhookRoomIndex),
                        ...roomCategories
                    );
                }
            } else {
                const occupiedSet = buildOccupiedSet();
                const assignedRooms = allocateFreeRooms(occupiedSet);
                const primaryRoom = assignedRooms.find(r => r !== "") || "";
                const autoLinkedId = assignedRooms.length > 1 ? (lastName || String(bookId || "")) : "";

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

                const newBookingRecord = {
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
                    ...(otaExtraCharges.length > 0 && otaExtraTotal <= grossFixed + 0.01 ? { extraCharges: otaExtraCharges } : {}),
                    refundability: detectedRefundability,
                    status: 'new',
                    notes: snapshotBlock,
                    stripeGuaranteeToken: generateGuaranteeToken(),
                    ...(guaranteeParsed?.meta ? { otaCardMeta: guaranteeParsed.meta } : {}),
                    ...(preVaulted ? {
                        stripeCustomerId: preVaulted.stripeCustomerId,
                        stripePaymentMethodId: preVaulted.stripePaymentMethodId,
                        stripeCard: preVaulted.stripeCard
                    } : {}),
                    createdAt: admin.firestore.FieldValue.serverTimestamp(),
                    createdBy: "CHANNEX_BOT",
                    lastEditedAt: admin.firestore.FieldValue.serverTimestamp(),
                    lastEditedBy: "CHANNEX_BOT",
                    auditLog: [{
                        ts: new Date().toISOString(),
                        user: "CHANNEX_BOT",
                        msg: `Ingested from ${source} (Auto-assigned: ${primaryRoom || 'Unassigned'})${preVaulted ? ` | Card vaulted (${preVaulted.stripeCard.brand.toUpperCase()} •••• ${preVaulted.stripeCard.last4})` : ''}`
                    }]
                };
                tx.set(newDocRef, newBookingRecord);
                autoConfirmTarget = { bookingId: recordId, bookingData: newBookingRecord };
                expandWebhookSync(
                    checkIn,
                    checkOut,
                    ...collectServerBookingCategories(newBookingRecord, webhookRoomIndex),
                    ...roomCategories
                );
            }
        });

        console.log(`[CHANNEX] Successfully parsed and saved booking ${bookId} for ${firstName} ${lastName}`);
        if (webhookSyncMinIn && webhookSyncMaxOut) {
            try {
                await syncChannexAvailabilityReliable({
                    propId: targetPropId,
                    propData: targetProperty,
                    checkIn: webhookSyncMinIn,
                    checkOut: webhookSyncMaxOut,
                    roomTypes: Array.from(webhookSyncCats),
                    source: autoConfirmTarget ? "webhook_create" : "webhook_modify",
                    dedupeRecent: false,
                    allowQueue: true,
                    inlineRetries: 2
                });
            } catch (syncErr) {
                console.warn(`[CHANNEX] Webhook availability push warning for ${bookId}:`, formatAxiosErrorSummary(syncErr));
            }
        }
        await ackRevision();

        if (autoConfirmTarget && targetProperty.autoEmailConfirmation === true) {
            try {
                const guestAddr = String(autoConfirmTarget.bookingData?.email || "").trim().toLowerCase();
                const isProxy = isOtaProxyEmail(guestAddr);
                if (isProxy && targetProperty.autoEmailOtaTemplateId === "__SKIP__") {
                    console.log(`[CHANNEX Auto-Confirm] Skipping OTA proxy email for ${bookId} per property setting.`);
                } else {
                    const mPricing = await loadShardedMasterPricing(targetPropId);
                    const stayDates = getStayDateStrings(autoConfirmTarget.bookingData.checkIn, autoConfirmTarget.bookingData.checkOut);
                    const evtDates = getNormalizedEventPeakDates(targetProperty, mPricing);
                    const isEvt = (targetProperty.enableEventRates !== false) && evtDates.length > 0 && stayDates.some(d => isPeakEventDateServer(d, evtDates));
                    const pickedTplId = isProxy
                        ? (targetProperty.autoEmailOtaTemplateId || targetProperty.autoEmailTemplateId || "")
                        : (isEvt && targetProperty.autoEmailEventTemplateId ? targetProperty.autoEmailEventTemplateId : (targetProperty.autoEmailTemplateId || ""));

                    await sendBookingConfirmationCore({
                        bookingId: autoConfirmTarget.bookingId,
                        bookingData: autoConfirmTarget.bookingData,
                        propData: targetProperty,
                        canonPropId: targetPropId,
                        masterPricing: mPricing,
                        actor: "AUTO_CONFIRM",
                        templateId: pickedTplId,
                        plainTextOnly: isProxy,
                        stripLinks: isProxy,
                        includeGuaranteeLink: false,
                        allowSkipIfUnconfigured: true
                    });
                }
            } catch (emailErr) {
                console.warn(`[CHANNEX Auto-Confirm Warning for ${bookId}]:`, emailErr.message);
            }
        }

        return res.status(200).send({ ok: true, msg: "Booking successfully processed" });

    } catch (error) {
        const summary = formatAxiosErrorSummary(error);
        console.error("Channex Webhook Error:", summary);
        return res.status(200).send({ ok: true, error: summary });
    }
});

const CURRENCY_SYMBOLS = {
    THB: "฿", USD: "$", EUR: "€", GBP: "£",
    AUD: "A$", CAD: "C$", SGD: "S$", JPY: "¥",
    KRW: "₩", VND: "₫", NZD: "NZ$", CHF: "CHF"
};

function getCurrencySymbolServer(currencyCode = "THB") {
    const cur = String(currencyCode || "THB").toUpperCase().trim();
    return CURRENCY_SYMBOLS[cur] || cur;
}

function roundMoneyServer(val, currency = "THB") {
    if (val === "" || val === null || val === undefined || isNaN(val)) return 0;
    const num = Number(val);
    const factor = getCurrencyFactor(currency);
    return Math.round(num * factor) / factor;
}

function applyMathServer(baseVal, type, modifier, currency = "THB") {
    if (baseVal === "" || baseVal == null || isNaN(parseFloat(baseVal))) return null;
    const val = parseFloat(baseVal);
    let mod = parseFloat(modifier);
    if (isNaN(mod)) mod = 0;

    let res = val;
    if (type === "+" || type === "+$" || type === "add") res = Math.max(0, val + mod);
    else if (type === "-" || type === "-$" || type === "sub") res = Math.max(0, val - mod);
    else if (type === "+%" || type === "add_pct") res = val * (1 + (mod / 100));
    else if (type === "-%" || type === "sub_pct") res = Math.max(0, val * (1 - (mod / 100)));
    return roundMoneyServer(res, currency);
}

async function loadShardedMasterPricing(canonPropId) {
    const pricingCol = db.collection("artifacts").doc(APP_ID).collection("public").doc("data").collection("pricing");
    const pricingSnap = await pricingCol.doc(`master_${canonPropId}`).get();
    const rawPricing = pricingSnap.exists ? (pricingSnap.data() || {}) : {};

    let baseTimeline = rawPricing.timeline || {};
    if (typeof baseTimeline === "string") {
        try { baseTimeline = JSON.parse(baseTimeline); } catch (_) { baseTimeline = {}; }
    }
    const mergedTimeline = { ...(baseTimeline && typeof baseTimeline === "object" ? baseTimeline : {}) };

    const shardSuffixes = Array.from(new Set([
        ...(Array.isArray(rawPricing.shardKeys) ? rawPricing.shardKeys : []),
        ...(Array.isArray(rawPricing.shardMonths) ? rawPricing.shardMonths : [])
    ])).filter(Boolean);

    if (shardSuffixes.length > 0) {
        const shardSnaps = await Promise.all(
            shardSuffixes.map(suffix => pricingCol.doc(`master_${canonPropId}_${suffix}`).get())
        );
        shardSnaps.forEach(sSnap => {
            if (!sSnap.exists) return;
            let sTimeline = sSnap.data()?.timeline || {};
            if (typeof sTimeline === "string") {
                try { sTimeline = JSON.parse(sTimeline); } catch (_) { sTimeline = {}; }
            }
            if (sTimeline && typeof sTimeline === "object") {
                Object.assign(mergedTimeline, sTimeline);
            }
        });
    }

    let pricingRules = rawPricing.pricingRules || {};
    if (typeof pricingRules === "string") {
        try { pricingRules = JSON.parse(pricingRules); } catch (_) { pricingRules = {}; }
    }

    return {
        ...rawPricing,
        pricingRules: (pricingRules && typeof pricingRules === "object") ? pricingRules : {},
        timeline: mergedTimeline
    };
}

function utcYmdOffset(daysOffset = 0) {
    const d = new Date(Date.now() + (daysOffset * 86400000));
    return d.toISOString().split("T")[0];
}

function getPropertyTodayYmd(timeZone) {
    const tz = String(timeZone || "").trim();
    if (tz) {
        try {
            const formatted = new Intl.DateTimeFormat("en-CA", {
                timeZone: tz,
                year: "numeric",
                month: "2-digit",
                day: "2-digit"
            }).format(new Date(Date.now()));
            if (YMD_RE.test(formatted)) return formatted;
        } catch (_) {}
    }
    return utcYmdOffset(0);
}

function addUtcDaysYmd(ymd, days) {
    const ms = Date.parse(`${String(ymd).trim()}T12:00:00Z`);
    if (isNaN(ms)) return "";
    return new Date(ms + (days * 86400000)).toISOString().split("T")[0];
}

function getStayDateStrings(checkIn, checkOut, maxDays = 500) {
    const dates = [];
    if (!YMD_RE.test(String(checkIn || "")) || !YMD_RE.test(String(checkOut || ""))) return dates;
    const curr = new Date(checkIn + "T12:00:00Z");
    const endD = new Date(checkOut + "T12:00:00Z");
    if (isNaN(curr.getTime()) || isNaN(endD.getTime())) return dates;
    const cap = Math.max(1, Math.min(500, parseInt(maxDays, 10) || 500));
    if (checkIn === checkOut) {
        dates.push(checkIn);
        return dates;
    }
    while (curr < endD && dates.length < cap) {
        dates.push(curr.toISOString().split("T")[0]);
        curr.setUTCDate(curr.getUTCDate() + 1);
    }
    if (dates.length === 0 && checkOut >= checkIn) dates.push(checkIn);
    return dates;
}

const SERVER_OCCUPYING_STATUSES = new Set(["here", "future", "new", "blocked"]);
function isOccupyingServerBooking(status, hasAssignedRoom = false) {
    if (!status) return false;
    const s = String(status).trim().toLowerCase();
    if (s === "special") return Boolean(hasAssignedRoom);
    return SERVER_OCCUPYING_STATUSES.has(s);
}

const isOpaqueGeneratedRoomIdServer = str => /^(RM|BED)_/i.test(String(str || "").trim());
const stripRoomPunctServer = str => String(str || "").trim().toUpperCase().replace(/[№#\-_:\s]/g, "");

function tokenizeRoomServer(str) {
    if (!str) return [];
    return (String(str).toUpperCase().replace(/^ROOM\s+/, "").match(/[A-Z]+|\d+/g) || []).map(t => {
        const n = parseInt(t, 10);
        return isNaN(n) ? t : n;
    });
}

function tokensMatchServer(t1, t2) {
    if (!t1.length || !t2.length || t1.length !== t2.length) return false;
    return t1.every((v, i) => v === t2[i]);
}

function isDormRoomObjServer(hr) {
    if (!hr || typeof hr !== "object") return false;
    const cat = String(hr.category || hr.type || "").toLowerCase();
    const bunk = String(hr.bunk || hr.bed || "").toLowerCase();
    const isPrivate = bunk.includes("private") || cat.includes("private") || hr.rule === "private" || hr.isDorm === false;
    if (isPrivate) return false;
    return hr.isDorm === true ||
        (hr.rule && hr.rule !== "private") ||
        cat.includes("dorm") ||
        bunk.includes("top") ||
        bunk.includes("bottom") ||
        bunk.includes("bot") ||
        (Boolean(hr.parentRoom) && hr.parentRoom !== hr.id);
}

function formatResolvedRoomNameServer(hr) {
    if (!hr || typeof hr !== "object") return "";
    if (isDormRoomObjServer(hr)) {
        if (hr.parentRoom && hr.bedNumber !== undefined && hr.bedNumber !== null) {
            return `${String(hr.parentRoom).trim()} № ${String(hr.bedNumber).padStart(2, "0")}`;
        }
        if (hr.name && !/\bBed\s+\d+$/i.test(hr.name)) return hr.name;
        if (hr.parentRoom && hr.bedLabel) return `${hr.parentRoom} ${hr.bedLabel}`;
    }
    return hr.name || hr.id || "";
}

function normalizeDormBedTokensServer(tokens) {
    if (!Array.isArray(tokens) || tokens.length < 3) return tokens || [];
    const last = tokens[tokens.length - 1];
    const prev = tokens[tokens.length - 2];
    if (typeof last === "number" && typeof prev === "string" && /^(BED|NO|NUM|NR)$/.test(prev)) {
        return [...tokens.slice(0, -2), last];
    }
    return tokens;
}

function humanTokensMatchServer(candidateTokens, inputTokens, isDormCandidate) {
    if (!candidateTokens.length || !inputTokens.length) return false;
    if (tokensMatchServer(candidateTokens, inputTokens)) return true;
    if (!isDormCandidate) return false;
    return tokensMatchServer(normalizeDormBedTokensServer(candidateTokens), normalizeDormBedTokensServer(inputTokens));
}

function normalizeCatKeyServer(str) {
    return String(str || "")
        .trim()
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, " ")
        .trim();
}

function resolveServerRoomCategory(rawName, roomTypes = []) {
    if (!rawName || !Array.isArray(roomTypes) || roomTypes.length === 0) return "";
    const clean = String(rawName).trim().toLowerCase();
    const exact = roomTypes.find(r => String(r).trim().toLowerCase() === clean);
    if (exact) return exact;
    const norm = normalizeCatKeyServer(rawName);
    if (!norm) return "";
    return roomTypes.find(r => normalizeCatKeyServer(r) === norm) || "";
}

function matchesServerCategoryName(candidate, pmsCat, resolvedCat) {
    const clean = String(candidate || "").trim().toLowerCase();
    if (!clean) return false;
    const rawTarget = String(pmsCat || "").trim().toLowerCase();
    const resTarget = String(resolvedCat || "").trim().toLowerCase();
    if (clean === rawTarget || (Boolean(resTarget) && clean === resTarget)) return true;
    const normCand = normalizeCatKeyServer(candidate);
    if (!normCand) return false;
    const normRaw = normalizeCatKeyServer(pmsCat);
    const normRes = normalizeCatKeyServer(resolvedCat);
    return (Boolean(normRaw) && normCand === normRaw) || (Boolean(normRes) && normCand === normRes);
}

function containsBoundedNormServer(haystack, needle) {
    if (!haystack || !needle) return false;
    const escaped = needle.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    return new RegExp(`(?:^|\\s)${escaped}(?:\\s|$|s(?:\\s|$))`).test(haystack)
        || haystack.includes(` ${needle} `);
}

function matchesSingleServerBookingCategory(segment, pmsCat, resolvedCat, roomTypes = []) {
    const cleanSeg = String(segment || "").trim();
    if (!cleanSeg) return false;
    const canonBookingCat = resolveServerRoomCategory(cleanSeg, roomTypes);
    if (matchesServerCategoryName(cleanSeg, pmsCat, resolvedCat)
        || (Boolean(canonBookingCat) && matchesServerCategoryName(canonBookingCat, pmsCat, resolvedCat))) {
        return true;
    }
    if (canonBookingCat) return false;
    const normB = normalizeCatKeyServer(cleanSeg);
    if (!normB) return false;
    const normRes = normalizeCatKeyServer(resolvedCat || pmsCat);
    const normRaw = normalizeCatKeyServer(pmsCat);
    return (Boolean(normRes) && (containsBoundedNormServer(normB, normRes) || containsBoundedNormServer(normRes, normB)))
        || (Boolean(normRaw) && (containsBoundedNormServer(normB, normRaw) || containsBoundedNormServer(normRaw, normB)));
}

function matchesServerBookingCategory(bookingCat, pmsCat, resolvedCat, roomTypes = []) {
    const raw = String(bookingCat || "").trim();
    if (!raw) return false;
    if (matchesSingleServerBookingCategory(raw, pmsCat, resolvedCat, roomTypes)) return true;
    if (raw.includes(",")) {
        return raw.split(",").some(seg => matchesSingleServerBookingCategory(seg, pmsCat, resolvedCat, roomTypes));
    }
    return false;
}

function resolveServerHotelRoom(rid, roomsList = []) {
    if (!rid || !Array.isArray(roomsList) || roomsList.length === 0) return null;
    const raw = String(rid).trim();
    if (!raw) return null;
    const upper = raw.toUpperCase();
    const clean = stripRoomPunctServer(raw);
    const orderedRooms = [
        ...roomsList.filter(r => r && !r.inactive),
        ...roomsList.filter(r => r && r.inactive)
    ];

    const exactCs = orderedRooms.find(r => r.id === raw);
    if (exactCs) return exactCs;
    const exactCi = orderedRooms.find(r => String(r.id || "").trim().toUpperCase() === upper);
    if (exactCi) return exactCi;

    if (clean) {
        const cleanIdMatch = orderedRooms.find(r => stripRoomPunctServer(r.id) === clean);
        if (cleanIdMatch) return cleanIdMatch;
    }

    const targetTokens = tokenizeRoomServer(raw);
    if (!isOpaqueGeneratedRoomIdServer(raw) && targetTokens.length > 0) {
        const tokenIdMatch = orderedRooms.find(r => !isOpaqueGeneratedRoomIdServer(r.id) && tokensMatchServer(tokenizeRoomServer(r.id), targetTokens));
        if (tokenIdMatch) return tokenIdMatch;
    }

    const nameMatch = orderedRooms.find(r => {
        const disp = formatResolvedRoomNameServer(r).trim().toUpperCase();
        const nm = String(r.name || "").trim().toUpperCase();
        return (disp && disp === upper) || (nm && nm === upper);
    });
    if (nameMatch) return nameMatch;

    const getAliases = r => [
        ...(Array.isArray(r.aliases) ? r.aliases : []),
        ...(Array.isArray(r.legacyIds) ? r.legacyIds : [])
    ].filter(Boolean);

    const aliasExact = orderedRooms.find(r => getAliases(r).some(a => String(a).trim().toUpperCase() === upper));
    if (aliasExact) return aliasExact;

    if (!isOpaqueGeneratedRoomIdServer(raw) && targetTokens.length > 0) {
        const tokenNameMatch = orderedRooms.find(r => {
            const dorm = isDormRoomObjServer(r);
            const disp = formatResolvedRoomNameServer(r);
            const nm = String(r.name || "").trim();
            if (disp && humanTokensMatchServer(tokenizeRoomServer(disp), targetTokens, dorm)) return true;
            if (nm && humanTokensMatchServer(tokenizeRoomServer(nm), targetTokens, dorm)) return true;
            return getAliases(r).some(a => !isOpaqueGeneratedRoomIdServer(a) && humanTokensMatchServer(tokenizeRoomServer(a), targetTokens, dorm));
        });
        if (tokenNameMatch) return tokenNameMatch;
    }

    if (clean) {
        const aliasClean = orderedRooms.find(r => getAliases(r).some(a => stripRoomPunctServer(a) === clean));
        if (aliasClean) return aliasClean;

        const nameClean = orderedRooms.find(r => {
            const dispClean = stripRoomPunctServer(formatResolvedRoomNameServer(r));
            const nmClean = stripRoomPunctServer(r.name);
            return (dispClean && dispClean === clean) || (nmClean && nmClean === clean);
        });
        if (nameClean) return nameClean;
    }

    return null;
}

function buildActiveRoomIndex(propData) {
    const allRooms = Array.isArray(propData?.rooms) ? propData.rooms.filter(Boolean) : [];
    const activeRooms = allRooms.filter(r => !r.inactive && r.id);
    const orderedRooms = [...activeRooms, ...allRooms.filter(r => r.inactive && r.id)];
    const bedsByCategory = new Map();
    const roomObjsByCategory = new Map();
    const bedsByNormCategory = new Map();
    const roomObjsByNormCategory = new Map();
    const aliasToRoomId = new Map();
    const opaqueRoomIds = new Set();
    const roomTypes = [];
    const seenNormTypes = new Set();
    const stripKey = stripRoomPunctServer;

    orderedRooms.forEach(r => {
        const canonUp = String(r.id).trim().toUpperCase();
        if (isOpaqueGeneratedRoomIdServer(r.id)) opaqueRoomIds.add(canonUp);
        const formattedDorm = formatResolvedRoomNameServer(r);
        [r.id, r.name, formattedDorm, ...(Array.isArray(r.aliases) ? r.aliases : []), ...(Array.isArray(r.legacyIds) ? r.legacyIds : [])]
            .filter(Boolean)
            .forEach(k => {
                const up = String(k).trim().toUpperCase();
                const cl = stripKey(k);
                if (up && !aliasToRoomId.has(up)) aliasToRoomId.set(up, canonUp);
                if (cl && !aliasToRoomId.has(cl)) aliasToRoomId.set(cl, canonUp);
            });
    });

    activeRooms.forEach(r => {
        const rawCat = String(r.category || r.type || "").trim();
        const catUpper = rawCat.toUpperCase();
        const catNorm = normalizeCatKeyServer(rawCat);
        const canonUp = String(r.id).trim().toUpperCase();
        if (!catUpper) return;
        if (!bedsByCategory.has(catUpper)) bedsByCategory.set(catUpper, new Set());
        bedsByCategory.get(catUpper).add(canonUp);
        if (!roomObjsByCategory.has(catUpper)) roomObjsByCategory.set(catUpper, []);
        roomObjsByCategory.get(catUpper).push(r);
        if (catNorm) {
            if (!bedsByNormCategory.has(catNorm)) bedsByNormCategory.set(catNorm, new Set());
            bedsByNormCategory.get(catNorm).add(canonUp);
            if (!roomObjsByNormCategory.has(catNorm)) roomObjsByNormCategory.set(catNorm, []);
            roomObjsByNormCategory.get(catNorm).push(r);
            if (!seenNormTypes.has(catNorm)) {
                seenNormTypes.add(catNorm);
                roomTypes.push(rawCat);
            }
        }
    });

    return {
        allRooms,
        activeRooms,
        roomTypes,
        bedsByCategory,
        roomObjsByCategory,
        bedsByNormCategory,
        roomObjsByNormCategory,
        aliasToRoomId,
        opaqueRoomIds,
        stripKey,
        resolveRoom: rid => resolveServerHotelRoom(rid, orderedRooms),
        resolveActiveRoom: rid => resolveServerHotelRoom(rid, activeRooms)
    };
}

function collectServerBookingCategories(booking, roomIndex) {
    if (!booking || typeof booking !== "object") return [];
    const cats = new Set();
    const rawRooms = (Array.isArray(booking.rooms) && booking.rooms.length)
        ? booking.rooms
        : (booking.room ? [booking.room] : []);
    rawRooms.map(r => String(r || "").trim()).filter(Boolean).forEach(rid => {
        const hr = roomIndex?.resolveRoom ? roomIndex.resolveRoom(rid) : null;
        const c = hr?.category || hr?.type;
        if (c) cats.add(c);
    });
    const rawType = String(booking.bookedType || "").trim();
    if (rawType) {
        rawType.split(",").map(s => s.trim()).filter(Boolean).forEach(s => cats.add(s));
    }
    if (booking.category) cats.add(String(booking.category).trim());
    if (booking.roomType) cats.add(String(booking.roomType).trim());
    return Array.from(cats).filter(Boolean);
}

function parseManualOverrideInt(overrides, candidateKeys = []) {
    if (!overrides || typeof overrides !== "object") return undefined;
    for (const key of candidateKeys) {
        if (!key) continue;
        const rawVal = overrides[key];
        if (rawVal === undefined || rawVal === null || rawVal === "") continue;
        const parsed = parseInt(rawVal, 10);
        if (!isNaN(parsed)) return Math.max(0, parsed);
    }
    return undefined;
}

function computeServerCategoryOccupancyForDate({ activeBookings, dStr, pmsCat, resolvedCat, categoryBedIds, roomIndex, isDorm }) {
    const occupiedBedIds = new Set();
    let unassignedCount = 0;
    const catUpper = String(resolvedCat || pmsCat || "").toUpperCase().trim();

    for (let i = 0; i < activeBookings.length; i++) {
        const s = activeBookings[i];
        const cIn = s.checkIn || s.start;
        const cOut = s.checkOut || s.end;
        if (!cIn || !cOut || dStr < cIn || dStr >= cOut) continue;

        const rawSlots = (Array.isArray(s.rooms) && s.rooms.length)
            ? s.rooms
            : (s.room ? [s.room] : [""]);
        const assignedRooms = rawSlots.map(r => String(r || "").trim()).filter(Boolean);
        if (!isOccupyingServerBooking(s.status, assignedRooms.length > 0)) continue;

        const bookingCat = String(s.bookedType || s.category || s.roomType || "").trim();

        // Step 1: Match assigned physical rooms (mirrors V4/channex.js active-room resolution + bookedType fallback)
        assignedRooms.forEach(rawRid => {
            const hr = roomIndex.resolveActiveRoom(rawRid);
            if (hr) {
                const hrId = String(hr.id || "").trim().toUpperCase();
                const hrCat = hr.category || hr.type;
                if ((hrId && categoryBedIds.has(hrId)) || matchesServerCategoryName(hrCat, pmsCat, resolvedCat)) {
                    if (hrId) occupiedBedIds.add(hrId);
                    else unassignedCount += 1;
                }
            } else {
                const up = rawRid.toUpperCase();
                if (categoryBedIds.has(up)) {
                    occupiedBedIds.add(up);
                } else if (matchesServerBookingCategory(bookingCat, pmsCat, resolvedCat, roomIndex.roomTypes)) {
                    unassignedCount += 1;
                }
            }
        });

        // Step 2: Count any unassigned slots belonging to this category (never matches empty bookedType)
        const unassignedSlots = Math.max(0, rawSlots.length - assignedRooms.length);
        if (unassignedSlots > 0
            && String(s.status || "").toLowerCase().trim() !== "special"
            && matchesServerBookingCategory(bookingCat, pmsCat, resolvedCat, roomIndex.roomTypes)) {
            const segments = bookingCat.includes(",")
                ? bookingCat.split(",").map(seg => seg.trim()).filter(Boolean)
                : [bookingCat];
            const matchingSegs = segments.filter(seg => matchesSingleServerBookingCategory(seg, pmsCat, resolvedCat, roomIndex.roomTypes));
            const isMultiDistinctCat = segments.length > 1 && matchingSegs.length < segments.length;

            if (assignedRooms.length > 0) {
                unassignedCount += isMultiDistinctCat ? Math.min(unassignedSlots, matchingSegs.length) : unassignedSlots;
            } else if (isMultiDistinctCat) {
                unassignedCount += Math.max(1, matchingSegs.length);
            } else {
                const perBedCap = (isDorm && /\b(double|queen|king|couple|2\s*pax)\b/i.test(`${catUpper} ${bookingCat.toUpperCase()}`)) ? 2 : 1;
                const slotUnits = (Array.isArray(s.rooms) && s.rooms.length > 1) ? s.rooms.length : (parseInt(s.unitCount, 10) || 0);
                unassignedCount += slotUnits > 0
                    ? slotUnits
                    : (isDorm ? Math.max(1, Math.ceil((parseInt(s.pax, 10) || 1) / perBedCap)) : 1);
            }
        }
    }

    return {
        occupiedBedIds,
        unassignedCount,
        occupiedCount: occupiedBedIds.size + unassignedCount
    };
}

function compressAvailabilitySlots(propertyId, slotEntries) {
    if (!Array.isArray(slotEntries) || slotEntries.length === 0) return [];
    const byRoom = new Map();
    slotEntries.forEach(entry => {
        if (!byRoom.has(entry.room_type_id)) byRoom.set(entry.room_type_id, []);
        byRoom.get(entry.room_type_id).push(entry);
    });
    const compressed = [];
    for (const [roomTypeId, entries] of byRoom.entries()) {
        entries.sort((a, b) => a.date.localeCompare(b.date));
        let rangeStart = null;
        let rangeEnd = null;
        let curAvail = -1;
        const flush = () => {
            if (rangeStart === null) return;
            if (rangeStart === rangeEnd) {
                compressed.push({ property_id: propertyId, room_type_id: roomTypeId, date: rangeStart, availability: curAvail });
            } else {
                compressed.push({ property_id: propertyId, room_type_id: roomTypeId, date_from: rangeStart, date_to: rangeEnd, availability: curAvail });
            }
        };
        for (const item of entries) {
            if (rangeStart === null) {
                rangeStart = item.date;
                rangeEnd = item.date;
                curAvail = item.availability;
                continue;
            }
            const prevMs = Date.parse(rangeEnd + "T12:00:00Z");
            const curMs = Date.parse(item.date + "T12:00:00Z");
            if ((curMs - prevMs) === 86400000 && item.availability === curAvail) {
                rangeEnd = item.date;
            } else {
                flush();
                rangeStart = item.date;
                rangeEnd = item.date;
                curAvail = item.availability;
            }
        }
        flush();
    }
    return compressed;
}

function computeChannexAvailabilityPayloads({ canonPropId, propData, masterPricing, staffDocs, startStr, endStr, targetRooms = [], skipPast = true, includeSlots = false, allowBlankForSingleProperty = false }) {
    const channexPropId = String(propData?.channex?.propId || "").trim();
    const channexMap = parseJsonArrayServer(propData?.channexMap);
    if (!channexPropId || channexMap.length === 0) {
        return includeSlots ? { payloadValues: [], slotEntries: [] } : [];
    }

    let effectiveStart = String(startStr || "").trim();
    const effectiveEnd = String(endStr || "").trim();
    if (!YMD_RE.test(effectiveStart) || !YMD_RE.test(effectiveEnd)) {
        return includeSlots ? { payloadValues: [], slotEntries: [] } : [];
    }
    if (skipPast) {
        const minHorizon = getPropertyTodayYmd(propData?.timezone);
        if (effectiveStart < minHorizon) {
            if (effectiveEnd <= minHorizon && effectiveEnd !== effectiveStart) {
                return includeSlots ? { payloadValues: [], slotEntries: [] } : [];
            }
            if (effectiveEnd < minHorizon) {
                return includeSlots ? { payloadValues: [], slotEntries: [] } : [];
            }
            effectiveStart = minHorizon;
        }
    }

    const roomIndex = buildActiveRoomIndex(propData);
    const sortedDates = getStayDateStrings(effectiveStart, effectiveEnd, 500);
    if (sortedDates.length === 0) {
        return includeSlots ? { payloadValues: [], slotEntries: [] } : [];
    }
    const minDate = sortedDates[0];
    const maxDate = sortedDates[sortedDates.length - 1];

    const activeBookings = (staffDocs || []).filter(s => {
        if (!s || s.isMockTest) return false;
        const rList = (Array.isArray(s.rooms) && s.rooms.length) ? s.rooms : (s.room ? [s.room] : []);
        const assignedList = rList.map(r => String(r || "").trim()).filter(Boolean);
        if (!matchesPropertyDoc(s.property, canonPropId, propData, {
            allowBlankForSingleProperty,
            opaqueRoomIds: roomIndex.opaqueRoomIds,
            bookingRooms: assignedList
        })) return false;
        if (!isOccupyingServerBooking(s.status, assignedList.length > 0)) return false;
        const cIn = s.checkIn || s.start;
        const cOut = s.checkOut || s.end;
        if (!cIn || !cOut) return false;
        return cOut > minDate && cIn <= maxDate;
    });

    const normalizedTargets = Array.isArray(targetRooms)
        ? targetRooms.flatMap(r => String(r || "").split(",")).map(r => r.trim()).filter(Boolean)
        : [];

    const validMapRules = channexMap.filter(m => m && m.channexId && m.pmsCategory);
    let mapRulesToProcess = validMapRules;
    if (normalizedTargets.length > 0) {
        const matchedRules = validMapRules.filter(m => {
            const rawCat = String(m.pmsCategory || "").trim();
            const resolvedCat = resolveServerRoomCategory(rawCat, roomIndex.roomTypes) || rawCat;
            return normalizedTargets.some(tr =>
                matchesServerCategoryName(tr, rawCat, resolvedCat)
                || matchesServerBookingCategory(tr, rawCat, resolvedCat, roomIndex.roomTypes)
            );
        });
        if (matchedRules.length > 0) {
            mapRulesToProcess = matchedRules;
        } else {
            // Only fall back to all mapped rules when a target label is unrecognized (not an intentionally unmapped PMS category)
            const hasUnrecognizedTarget = normalizedTargets.some(tr => !resolveServerRoomCategory(tr, roomIndex.roomTypes));
            mapRulesToProcess = hasUnrecognizedTarget ? validMapRules : [];
        }
    }

    const slotEntries = [];
    const timeline = masterPricing?.timeline || {};

    mapRulesToProcess.forEach(mapRule => {
        const rawCat = String(mapRule.pmsCategory || "").trim();
        const resolvedCat = resolveServerRoomCategory(rawCat, roomIndex.roomTypes) || rawCat;
        const pmsCatUpper = resolvedCat.toUpperCase();
        const rawCatUpper = rawCat.toUpperCase();
        const normCat = normalizeCatKeyServer(resolvedCat);
        const chanId = String(mapRule.channexId || "").trim();
        if (!rawCat || !chanId) return;

        const isDorm = pmsCatUpper.includes("DORM") || pmsCatUpper.includes("BED");
        const categoryBedIds = new Set();
        roomIndex.activeRooms.forEach(r => {
            if (r.id && matchesServerCategoryName(r.category || r.type, rawCat, resolvedCat)) {
                categoryBedIds.add(String(r.id).trim().toUpperCase());
            }
        });
        if (categoryBedIds.size === 0 && normCat && roomIndex.bedsByNormCategory.has(normCat)) {
            roomIndex.bedsByNormCategory.get(normCat).forEach(id => categoryBedIds.add(id));
        }

        sortedDates.forEach(dStr => {
            const { occupiedCount } = computeServerCategoryOccupancyForDate({
                activeBookings,
                dStr,
                pmsCat: rawCat,
                resolvedCat,
                categoryBedIds,
                roomIndex,
                isDorm
            });

            const overrides = timeline[dStr]?.otaOverrides;
            const otaCap = parseManualOverrideInt(overrides, [`${resolvedCat}_cap`, `${rawCat}_cap`, `${pmsCatUpper}_cap`, `${rawCatUpper}_cap`]);
            const otaAvail = parseManualOverrideInt(overrides, [`${resolvedCat}_avail`, `${rawCat}_avail`, `${pmsCatUpper}_avail`, `${rawCatUpper}_avail`]);

            const liveAvail = Math.max(0, (otaCap !== undefined ? otaCap : categoryBedIds.size) - occupiedCount);
            const availToday = otaAvail !== undefined ? otaAvail : liveAvail;

            slotEntries.push({
                room_type_id: chanId,
                date: dStr,
                availability: availToday
            });
        });
    });

    const payloadValues = compressAvailabilitySlots(channexPropId, slotEntries);
    return includeSlots ? { payloadValues, slotEntries } : payloadValues;
}

const CHANNEX_AVAIL_TASK_PATH = "locations/asia-southeast1/functions/processChannexAvailSyncTask";
const CHANNEX_AVAIL_MIN_SPACING_MS = 3400;
const CHANNEX_AVAIL_LEASE_MS = 25000;
const CHANNEX_AVAIL_DEDUPE_MS = 20000;
const CHANNEX_AVAIL_CACHE_TTL_MS = 20 * 60 * 1000;
const CHANNEX_AVAIL_CACHE_MAX = 400;
const CHANNEX_RECONCILE_DAYS = 120;

function channexAvailStateRef(propId) {
    return db.collection("system").doc("channex_avail_state").collection("props").doc(toSafeFirestoreDocId(propId) || "default");
}

function mergePendingSyncWindows(existing, incoming) {
    if (!existing) {
        return {
            checkIn: incoming.checkIn,
            checkOut: incoming.checkOut,
            roomTypes: Array.isArray(incoming.roomTypes) ? Array.from(new Set(incoming.roomTypes.filter(Boolean))) : [],
            dedupeOnly: Boolean(incoming.dedupeOnly)
        };
    }
    const checkIn = (!existing.checkIn || (incoming.checkIn && incoming.checkIn < existing.checkIn))
        ? incoming.checkIn
        : existing.checkIn;
    const checkOut = (!existing.checkOut || (incoming.checkOut && incoming.checkOut > existing.checkOut))
        ? incoming.checkOut
        : existing.checkOut;
    const exTypes = Array.isArray(existing.roomTypes) ? existing.roomTypes.filter(Boolean) : [];
    const inTypes = Array.isArray(incoming.roomTypes) ? incoming.roomTypes.filter(Boolean) : [];
    const roomTypes = (exTypes.length === 0 || inTypes.length === 0)
        ? []
        : Array.from(new Set([...exTypes, ...inTypes]));
    return {
        checkIn,
        checkOut,
        roomTypes,
        dedupeOnly: existing.dedupeOnly === true && incoming.dedupeOnly === true
    };
}

function pruneLastPushedMap(rawMap, nowMs) {
    const entries = Object.entries(rawMap && typeof rawMap === "object" ? rawMap : {})
        .filter(([, v]) => v && typeof v.atMs === "number" && (nowMs - v.atMs) <= CHANNEX_AVAIL_CACHE_TTL_MS)
        .sort((a, b) => b[1].atMs - a[1].atMs)
        .slice(0, CHANNEX_AVAIL_CACHE_MAX);
    return Object.fromEntries(entries);
}

async function enqueueChannexAvailSyncTask({ propId, checkIn, checkOut, roomTypes = [], delaySeconds = 4, reason = "retry", dedupeRecent = false }) {
    const queue = getFunctions().taskQueue(CHANNEX_AVAIL_TASK_PATH);
    const scheduleDelaySeconds = Math.max(0, Math.min(900, Math.ceil(Number(delaySeconds) || 4)));
    await queue.enqueue({
        propId: String(propId),
        checkIn: String(checkIn),
        checkOut: String(checkOut),
        roomTypes: Array.isArray(roomTypes) ? roomTypes.filter(Boolean).slice(0, 50) : [],
        reason: String(reason || "retry"),
        dedupeRecent: Boolean(dedupeRecent)
    }, {
        scheduleDelaySeconds
    });
}

async function postChannexAvailabilityWithRetry({ channexHost, apiKey, payloadValues, inlineRetries = 2 }) {
    const CHUNK_SIZE = 2500;
    let firstTaskId = null;

    for (let offset = 0; offset < payloadValues.length; offset += CHUNK_SIZE) {
        const chunk = payloadValues.slice(offset, offset + CHUNK_SIZE);
        let attempt = 0;
        while (true) {
            try {
                const response = await axios.post(
                    `https://${channexHost}/api/v1/availability`,
                    { values: chunk },
                    {
                        headers: { "user-api-key": apiKey, "Content-Type": "application/json" },
                        timeout: 15000
                    }
                );
                if (!firstTaskId) {
                    firstTaskId = response.data?.data?.[0]?.id || response.data?.id || null;
                }
                break;
            } catch (err) {
                const status = err.response?.status;
                const retryAfterRaw = err.response?.headers?.["retry-after"];
                const retryAfterSec = retryAfterRaw ? parseInt(retryAfterRaw, 10) : NaN;
                const isRetryable = !status || status === 429 || status === 408 || status >= 500;

                if (!isRetryable) {
                    const wrapped = new Error(formatAxiosErrorSummary(err));
                    wrapped.nonRetryable = true;
                    wrapped.status = status;
                    if (status === 422) {
                        const errBody = (() => { try { return JSON.stringify(err.response?.data || ""); } catch (_) { return ""; } })();
                        if (/\bpast\b/i.test(errBody) || /\bpast\b/i.test(wrapped.message)) {
                            wrapped.isPastDateError = true;
                        }
                    }
                    throw wrapped;
                }

                if (attempt >= inlineRetries || (status === 429 && Number.isFinite(retryAfterSec) && retryAfterSec > 10)) {
                    const wrapped = new Error(formatAxiosErrorSummary(err));
                    wrapped.nonRetryable = false;
                    wrapped.status = status;
                    if (Number.isFinite(retryAfterSec) && retryAfterSec > 0) {
                        wrapped.retryAfterSec = retryAfterSec;
                    }
                    throw wrapped;
                }

                const backoffMs = (status === 429 && Number.isFinite(retryAfterSec) && retryAfterSec > 0)
                    ? retryAfterSec * 1000
                    : Math.min(5000, 1000 * Math.pow(2, attempt));
                attempt += 1;
                await new Promise(resolve => setTimeout(resolve, backoffMs));
            }
        }
    }

    return firstTaskId;
}

async function syncChannexAvailabilityReliable({
    propId,
    canonPropId = null,
    propData = null,
    checkIn,
    checkOut,
    roomTypes = [],
    masterPricing = null,
    staffDocs = null,
    source = "manual",
    dedupeRecent = false,
    allowQueue = true,
    inlineRetries = 2,
    allowBlankForSingleProperty = false
}) {
    let resolvedPropId = String(propId || canonPropId || "").trim();
    let resolvedPropData = propData;
    if (!resolvedPropData && resolvedPropId) {
        const snap = await resolvePropertySnap(resolvedPropId);
        if (!snap) return { ok: false, skipped: true, msg: "Property not found" };
        resolvedPropId = snap.id;
        resolvedPropData = snap.data() || {};
    }
    if (!resolvedPropId || !resolvedPropData) {
        return { ok: false, skipped: true, msg: "Property not found" };
    }

    const apiKey = String(resolvedPropData?.channex?.apiKey || "").trim();
    const channexPropId = String(resolvedPropData?.channex?.propId || "").trim();
    const channexMap = parseJsonArrayServer(resolvedPropData?.channexMap);
    if (!apiKey || !channexPropId || channexMap.length === 0) {
        return { ok: false, skipped: true, msg: "Property not configured for channel sync" };
    }

    const cleanIn = String(checkIn || "").trim();
    const cleanOut = String(checkOut || "").trim();
    if (!YMD_RE.test(cleanIn) || !YMD_RE.test(cleanOut)) {
        return { ok: false, skipped: true, msg: "Invalid date range" };
    }

    const minHorizon = getPropertyTodayYmd(resolvedPropData?.timezone);
    if (cleanOut < minHorizon || (cleanIn < minHorizon && cleanOut <= minHorizon && cleanOut !== cleanIn)) {
        return { ok: true, skipped: true, count: 0, msg: "Past dates skipped" };
    }

    const incomingWindow = {
        checkIn: cleanIn < minHorizon ? minHorizon : cleanIn,
        checkOut: cleanOut < cleanIn ? (cleanIn < minHorizon ? minHorizon : cleanIn) : cleanOut,
        roomTypes: Array.isArray(roomTypes) ? Array.from(new Set(roomTypes.filter(Boolean))) : [],
        dedupeOnly: Boolean(dedupeRecent)
    };

    const stateRef = channexAvailStateRef(resolvedPropId);
    const leaseOwner = `${source}_${Date.now()}_${crypto.randomBytes(4).toString("hex")}`;
    const nowMs = Date.now();

    let leaseResult = null;
    try {
        leaseResult = await db.runTransaction(async (tx) => {
            const snap = await tx.get(stateRef);
            const state = snap.exists ? (snap.data() || {}) : {};
            const merged = mergePendingSyncWindows(state.pending || null, incomingWindow);
            const inFlight = typeof state.inFlightUntilMs === "number" && state.inFlightUntilMs > nowMs;
            const elapsedSinceLast = typeof state.lastAttemptAtMs === "number" ? (nowMs - state.lastAttemptAtMs) : Infinity;
            const coolingDown = elapsedSinceLast < CHANNEX_AVAIL_MIN_SPACING_MS;

            if ((inFlight || coolingDown) && allowQueue) {
                const waitMs = inFlight
                    ? Math.max(CHANNEX_AVAIL_MIN_SPACING_MS, Math.min(8000, state.inFlightUntilMs - nowMs))
                    : (CHANNEX_AVAIL_MIN_SPACING_MS - elapsedSinceLast + 400);
                const delaySec = Math.max(2, Math.ceil(waitMs / 1000));
                const alreadyScheduled = state.taskScheduled === true
                    && typeof state.nextTaskAtMs === "number"
                    && state.nextTaskAtMs > nowMs;
                tx.set(stateRef, {
                    pending: merged,
                    taskScheduled: true,
                    nextTaskAtMs: alreadyScheduled ? state.nextTaskAtMs : (nowMs + (delaySec * 1000)),
                    updatedAt: new Date(nowMs).toISOString()
                }, { merge: true });
                return { deferred: true, shouldEnqueue: !alreadyScheduled, delaySec, merged };
            }

            tx.set(stateRef, {
                inFlightUntilMs: nowMs + CHANNEX_AVAIL_LEASE_MS,
                leaseOwner,
                pending: null,
                taskScheduled: false,
                nextTaskAtMs: 0,
                updatedAt: new Date(nowMs).toISOString()
            }, { merge: true });
            const pendingDedupeOnly = !state.pending || state.pending.dedupeOnly === true;
            return {
                deferred: false,
                hadPending: Boolean(state.pending),
                effectiveDedupe: Boolean(dedupeRecent) && pendingDedupeOnly,
                merged,
                lastPushed: state.lastPushed || {}
            };
        });
    } catch (leaseErr) {
        console.warn(`[Channex Sync Lease Notice for ${resolvedPropId}]:`, formatAxiosErrorSummary(leaseErr));
        leaseResult = {
            deferred: false,
            hadPending: false,
            effectiveDedupe: Boolean(dedupeRecent),
            merged: incomingWindow,
            lastPushed: {},
            bypassLease: true
        };
    }

    const dispatchFollowUp = async (followUp, reason) => {
        if (!followUp) return false;
        try {
            await enqueueChannexAvailSyncTask({
                propId: resolvedPropId,
                checkIn: followUp.window.checkIn,
                checkOut: followUp.window.checkOut,
                roomTypes: followUp.window.roomTypes,
                delaySeconds: followUp.delaySec,
                reason,
                dedupeRecent: followUp.window.dedupeOnly === true
            });
            return true;
        } catch (qErr) {
            console.warn(`[Channex Sync Queue Notice for ${resolvedPropId}]:`, formatAxiosErrorSummary(qErr));
            if (!leaseResult.bypassLease) {
                await stateRef.set({ taskScheduled: false, nextTaskAtMs: 0 }, { merge: true }).catch(() => {});
            }
            return false;
        }
    };

    if (leaseResult.deferred) {
        if (leaseResult.shouldEnqueue) {
            await dispatchFollowUp(
                { window: leaseResult.merged, delaySec: leaseResult.delaySec },
                `coalesce_${source}`
            );
        }
        return { ok: true, queued: true, count: 0, msg: "Coalesced and queued for serialized sync" };
    }

    const windowToSync = leaseResult.merged;
    const channexHost = getAllowedChannexHost(resolvedPropData.channex);

    const releaseLease = async ({ attempted = false, pushedSlots = null, errorSummary = null, nonRetryable = false, requeueWindow = null, requeueDelaySec = 10 }) => {
        if (leaseResult.bypassLease) return { followUp: null };
        const endMs = Date.now();
        try {
            return await db.runTransaction(async (tx) => {
                const snap = await tx.get(stateRef);
                const state = snap.exists ? (snap.data() || {}) : {};
                if (state.leaseOwner && state.leaseOwner !== leaseOwner) {
                    return { followUp: null };
                }
                const nextState = {
                    inFlightUntilMs: 0,
                    leaseOwner: "",
                    updatedAt: new Date(endMs).toISOString()
                };
                if (attempted) nextState.lastAttemptAtMs = endMs;
                if (pushedSlots && pushedSlots.length > 0) {
                    const updatedCache = pruneLastPushedMap(state.lastPushed || {}, endMs);
                    pushedSlots.forEach(slot => {
                        updatedCache[`${slot.room_type_id}|${slot.date}`] = { avail: slot.availability, atMs: endMs };
                    });
                    nextState.lastPushed = pruneLastPushedMap(updatedCache, endMs);
                    nextState.lastSuccessAtMs = endMs;
                    nextState.lastError = "";
                    nextState.pendingRetry = false;
                } else if (!errorSummary) {
                    nextState.lastError = "";
                }
                if (errorSummary) {
                    nextState.lastError = String(errorSummary).slice(0, 300);
                    nextState.lastErrorAt = new Date(endMs).toISOString();
                    nextState.pendingRetry = !nonRetryable;
                }

                let mergedFollowUp = state.pending || null;
                if (requeueWindow) {
                    mergedFollowUp = mergePendingSyncWindows(mergedFollowUp, requeueWindow);
                }

                let followUp = null;
                if (mergedFollowUp && allowQueue) {
                    const delaySec = requeueWindow ? Math.max(5, requeueDelaySec) : Math.ceil(CHANNEX_AVAIL_MIN_SPACING_MS / 1000) + 1;
                    const alreadyScheduled = state.taskScheduled === true
                        && typeof state.nextTaskAtMs === "number"
                        && state.nextTaskAtMs > endMs;
                    nextState.pending = mergedFollowUp;
                    nextState.taskScheduled = true;
                    nextState.nextTaskAtMs = alreadyScheduled ? state.nextTaskAtMs : (endMs + (delaySec * 1000));
                    if (!alreadyScheduled) {
                        followUp = { window: mergedFollowUp, delaySec };
                    }
                }

                tx.set(stateRef, nextState, { merge: true });
                return { followUp };
            });
        } catch (relErr) {
            console.warn(`[Channex Sync Lease Release Notice for ${resolvedPropId}]:`, formatAxiosErrorSummary(relErr));
            return { followUp: null };
        }
    };

    try {
        let pricing = masterPricing;
        if (!pricing) {
            pricing = await loadShardedMasterPricing(toCanonicalProp(resolvedPropId));
            if ((!pricing.timeline || Object.keys(pricing.timeline).length === 0) && toCanonicalProp(resolvedPropId) !== resolvedPropId) {
                pricing = await loadShardedMasterPricing(resolvedPropId);
            }
        }
        const docs = (staffDocs && !leaseResult.hadPending)
            ? staffDocs
            : (await staffColRef().get()).docs.map(d => d.data());

        const { payloadValues, slotEntries } = computeChannexAvailabilityPayloads({
            canonPropId: resolvedPropId,
            propData: resolvedPropData,
            masterPricing: pricing,
            staffDocs: docs,
            startStr: windowToSync.checkIn,
            endStr: windowToSync.checkOut,
            targetRooms: windowToSync.roomTypes,
            skipPast: true,
            includeSlots: true,
            allowBlankForSingleProperty
        });

        let slotsToPush = slotEntries;
        let finalPayload = payloadValues;
        if (leaseResult.effectiveDedupe && slotEntries.length > 0) {
            const checkNow = Date.now();
            slotsToPush = slotEntries.filter(slot => {
                const prev = leaseResult.lastPushed?.[`${slot.room_type_id}|${slot.date}`];
                return !(prev && prev.avail === slot.availability && (checkNow - prev.atMs) < CHANNEX_AVAIL_DEDUPE_MS);
            });
            finalPayload = compressAvailabilitySlots(channexPropId, slotsToPush);
        }

        if (finalPayload.length === 0) {
            const { followUp } = await releaseLease({ attempted: false });
            await dispatchFollowUp(followUp, "drain_pending");
            return { ok: true, count: 0, deduplicated: slotEntries.length > 0, msg: "No changes needed" };
        }

        let taskId = null;
        for (let trimAttempt = 0; trimAttempt < 3; trimAttempt++) {
            try {
                taskId = await postChannexAvailabilityWithRetry({
                    channexHost,
                    apiKey,
                    payloadValues: finalPayload,
                    inlineRetries
                });
                break;
            } catch (postErr) {
                const earliestDate = slotsToPush.reduce((min, s) => (!min || s.date < min ? s.date : min), null);
                if (postErr?.isPastDateError && earliestDate && earliestDate <= utcYmdOffset(1) && trimAttempt < 2) {
                    slotsToPush = slotsToPush.filter(s => s.date > earliestDate);
                    finalPayload = compressAvailabilitySlots(channexPropId, slotsToPush);
                    if (finalPayload.length === 0) {
                        const { followUp } = await releaseLease({ attempted: false });
                        await dispatchFollowUp(followUp, "drain_pending");
                        return { ok: true, count: 0, skipped: true, msg: "Past dates skipped" };
                    }
                    continue;
                }
                throw postErr;
            }
        }

        const { followUp } = await releaseLease({ attempted: true, pushedSlots: slotsToPush });
        await dispatchFollowUp(followUp, "drain_pending");

        console.log(`[Channex Avail Sync] prop=${resolvedPropId} source=${source} ranges=${finalPayload.length} targets=${windowToSync.roomTypes.join(",") || "ALL"}`);
        return { ok: true, taskId, count: finalPayload.length };
    } catch (err) {
        const summary = formatAxiosErrorSummary(err);
        const nonRetryable = Boolean(err?.nonRetryable);
        const shouldEnqueueRetry = !nonRetryable && allowQueue && source !== "task_queue";
        const retryDelaySec = Math.max(10, Number(err?.retryAfterSec) || 10);

        const { followUp } = await releaseLease({
            attempted: true,
            errorSummary: summary,
            nonRetryable,
            requeueWindow: shouldEnqueueRetry ? { ...windowToSync, dedupeOnly: false } : null,
            requeueDelaySec: retryDelaySec
        });

        if (followUp) {
            const enqueued = await dispatchFollowUp(followUp, shouldEnqueueRetry ? `retry_${source}` : "drain_pending");
            if (enqueued && shouldEnqueueRetry) {
                console.warn(`[Channex Avail Sync] prop=${resolvedPropId} source=${source} failed (${summary}); queued retry in ${followUp.delaySec}s`);
                return { ok: true, queued: true, retrying: true, msg: "Scheduled automatic retry" };
            }
        }

        console.error(`[Channex Avail Sync Error] prop=${resolvedPropId} source=${source}: ${summary}`);
        if (source === "task_queue" && !nonRetryable) {
            throw err;
        }
        return { ok: false, nonRetryable, msg: summary };
    }
}

async function pushChannexAvailabilityDelta({ canonPropId, propData, checkIn, checkOut, roomTypes = [], masterPricing = null, staffDocs = null, source = "delta" }) {
    return await syncChannexAvailabilityReliable({
        propId: canonPropId,
        propData,
        checkIn,
        checkOut,
        roomTypes,
        masterPricing,
        staffDocs,
        source,
        dedupeRecent: false,
        allowQueue: true,
        inlineRetries: 2
    });
}

function expandCompressedAvailabilityRanges(rawJson, minDateYmd) {
    const map = new Map();
    const seenRoomTypes = new Set();
    if (!rawJson || typeof rawJson !== "string") return { map, seenRoomTypes };
    let parsed;
    try { parsed = JSON.parse(rawJson); } catch (_) { return { map, seenRoomTypes }; }
    if (!Array.isArray(parsed)) return { map, seenRoomTypes };
    for (const item of parsed) {
        const rtId = String(item?.room_type_id || "").trim();
        const avail = item?.availability;
        if (!rtId || typeof avail !== "number") continue;
        seenRoomTypes.add(rtId);
        if (item.date && YMD_RE.test(item.date)) {
            if (!minDateYmd || item.date >= minDateYmd) map.set(`${rtId}|${item.date}`, avail);
        } else if (item.date_from && item.date_to && YMD_RE.test(item.date_from) && YMD_RE.test(item.date_to)) {
            const start = (minDateYmd && item.date_from < minDateYmd) ? minDateYmd : item.date_from;
            if (start > item.date_to) continue;
            const endExcl = addUtcDaysYmd(item.date_to, 1);
            const dates = getStayDateStrings(start, endExcl, 500);
            for (const d of dates) {
                map.set(`${rtId}|${d}`, avail);
            }
        }
    }
    return { map, seenRoomTypes };
}

// 4. CHANNEX DELTA SYNC (CALLABLE)
exports.channexDeltaSync = onCall({
    region: "asia-southeast1",
    memory: "256MiB",
    cors: true
}, async (request) => {
    if (!request.auth) {
        throw new HttpsError("unauthenticated", "Authentication required to sync availability.");
    }
    const data = request.data || {};
    const rawPropId = String(data.propId || "").trim();
    const startStr = String(data.checkIn || "").trim();
    const endStr = String(data.checkOut || "").trim();

    if (!rawPropId) return { ok: false, msg: "Missing Property ID" };
    if (!YMD_RE.test(startStr) || !YMD_RE.test(endStr)) {
        return { ok: false, msg: "Invalid Date Range" };
    }

    try {
        const propSnap = await resolvePropertySnap(rawPropId);
        if (!propSnap || !propSnap.exists) return { ok: false, msg: "Property not found" };

        const propData = propSnap.data() || {};
        const rawTargetRooms = data.roomTypes || (data.roomType ? [data.roomType] : []);
        const targetRooms = Array.isArray(rawTargetRooms) ? rawTargetRooms.filter(Boolean).slice(0, 50) : [];

        return await syncChannexAvailabilityReliable({
            propId: propSnap.id,
            propData,
            checkIn: startStr,
            checkOut: endStr,
            roomTypes: targetRooms,
            source: "callable",
            dedupeRecent: false,
            allowQueue: true,
            inlineRetries: 2
        });
    } catch (err) {
        console.error("Delta Sync Error:", formatAxiosErrorSummary(err));
        throw new HttpsError("internal", formatAxiosErrorSummary(err));
    }
});

// 4b. AUTOMATIC SCHEDULED AVAILABILITY SAFETY NET (avoids unsupported Firestore Eventarc trigger regions such as asia-southeast3)
exports.reconcileChannexAvailability = onSchedule({
    schedule: "every 10 minutes",
    timeZone: "UTC",
    region: "asia-southeast1",
    memory: "256MiB",
    timeoutSeconds: 120
}, async () => {
    const runStartMs = Date.now();
    const allPropsSnap = await propsColRef().get();
    const allowBlankForSingleProperty = allPropsSnap.docs.length === 1;
    const configuredProps = allPropsSnap.docs.filter(dSnap => {
        const d = dSnap.data() || {};
        return Boolean(String(d?.channex?.apiKey || "").trim()
            && String(d?.channex?.propId || "").trim()
            && parseJsonArrayServer(d?.channexMap).length > 0);
    });
    if (configuredProps.length === 0) return;

    // Fetch only active/future bookings across all properties (single-field index, no composite index needed)
    let earliestToday = utcYmdOffset(0);
    configuredProps.forEach(dSnap => {
        const tzToday = getPropertyTodayYmd(dSnap.data()?.timezone);
        if (tzToday && tzToday < earliestToday) earliestToday = tzToday;
    });

    const [byCheckOutSnap, byEndSnap] = await Promise.all([
        staffColRef().where("checkOut", ">", earliestToday).get(),
        staffColRef().where("end", ">", earliestToday).get()
    ]);
    const bookingById = new Map();
    byCheckOutSnap.docs.forEach(d => bookingById.set(d.id, d.data() || {}));
    byEndSnap.docs.forEach(d => { if (!bookingById.has(d.id)) bookingById.set(d.id, d.data() || {}); });
    const staffDocs = Array.from(bookingById.values());

    for (const propSnap of configuredProps) {
        const propId = propSnap.id;
        const propData = propSnap.data() || {};
        const channexMap = parseJsonArrayServer(propData.channexMap);
        const todayYmd = getPropertyTodayYmd(propData.timezone);
        const endExclYmd = addUtcDaysYmd(todayYmd, CHANNEX_RECONCILE_DAYS);
        const stateRef = channexAvailStateRef(propId);

        try {
            const stateSnap = await stateRef.get();
            const state = stateSnap.exists ? (stateSnap.data() || {}) : {};
            const nowMs = Date.now();

            // Skip while an active push holds the lease or is in its 3.4s cooldown; next cycle checks it cleanly
            const inFlight = typeof state.inFlightUntilMs === "number" && state.inFlightUntilMs > nowMs;
            const coolingDown = typeof state.lastAttemptAtMs === "number" && (nowMs - state.lastAttemptAtMs) < CHANNEX_AVAIL_MIN_SPACING_MS;
            if (inFlight || coolingDown) continue;

            // Drain any orphaned pending window whose scheduled task window elapsed without running
            if (state.pending && (!state.taskScheduled || (typeof state.nextTaskAtMs === "number" && state.nextTaskAtMs < nowMs - 60000))) {
                await syncChannexAvailabilityReliable({
                    propId,
                    propData,
                    checkIn: state.pending.checkIn || todayYmd,
                    checkOut: state.pending.checkOut || endExclYmd,
                    roomTypes: Array.isArray(state.pending.roomTypes) ? state.pending.roomTypes : [],
                    staffDocs,
                    source: "reconciler_drain",
                    dedupeRecent: state.pending.dedupeOnly === true,
                    allowQueue: true,
                    inlineRetries: 1,
                    allowBlankForSingleProperty
                });
                continue;
            }

            let pricing = await loadShardedMasterPricing(toCanonicalProp(propId));
            if ((!pricing.timeline || Object.keys(pricing.timeline).length === 0) && toCanonicalProp(propId) !== propId) {
                pricing = await loadShardedMasterPricing(propId);
            }

            const { payloadValues, slotEntries } = computeChannexAvailabilityPayloads({
                canonPropId: propId,
                propData,
                masterPricing: pricing,
                staffDocs,
                startStr: todayYmd,
                endStr: endExclYmd,
                targetRooms: [],
                skipPast: true,
                includeSlots: true,
                allowBlankForSingleProperty
            });

            const compactRanges = payloadValues.map(r => {
                const { property_id, ...rest } = r;
                return rest;
            });
            const compactJson = JSON.stringify(compactRanges);
            const hasBaseline = typeof state.reconciledRangesJson === "string" && state.reconciledRangesJson.length > 0;
            const lastReconciledAtMs = typeof state.lastReconciledAtMs === "number" ? state.lastReconciledAtMs : 0;

            let minChanged = null;
            let maxChanged = null;
            const changedRoomTypeIds = new Set();
            let hadFreshServerPush = false;

            if (!hasBaseline) {
                if (slotEntries.length > 0) {
                    minChanged = todayYmd;
                    maxChanged = addUtcDaysYmd(endExclYmd, -1);
                }
            } else {
                const { map: prevMap, seenRoomTypes } = expandCompressedAvailabilityRanges(state.reconciledRangesJson, todayYmd);
                const lastPushed = (state.lastPushed && typeof state.lastPushed === "object") ? state.lastPushed : {};
                for (const [key, entry] of Object.entries(lastPushed)) {
                    if (entry && typeof entry.avail === "number" && typeof entry.atMs === "number" && entry.atMs >= lastReconciledAtMs) {
                        const rtId = key.split("|")[0];
                        if (!seenRoomTypes.has(rtId) || prevMap.get(key) !== entry.avail) {
                            hadFreshServerPush = true;
                        }
                        prevMap.set(key, entry.avail);
                        seenRoomTypes.add(rtId);
                    }
                }

                for (const slot of slotEntries) {
                    const key = `${slot.room_type_id}|${slot.date}`;
                    const isNewMappedRoom = !seenRoomTypes.has(slot.room_type_id);
                    const changed = isNewMappedRoom || (prevMap.has(key) && prevMap.get(key) !== slot.availability);
                    if (changed) {
                        if (!minChanged || slot.date < minChanged) minChanged = slot.date;
                        if (!maxChanged || slot.date > maxChanged) maxChanged = slot.date;
                        changedRoomTypeIds.add(slot.room_type_id);
                    }
                }
            }

            if (minChanged && maxChanged) {
                const targetCats = hasBaseline && changedRoomTypeIds.size > 0
                    ? Array.from(new Set(channexMap
                        .filter(m => m && m.channexId && changedRoomTypeIds.has(m.channexId) && m.pmsCategory)
                        .map(m => m.pmsCategory)))
                    : [];

                const res = await syncChannexAvailabilityReliable({
                    propId,
                    propData,
                    checkIn: minChanged,
                    checkOut: addUtcDaysYmd(maxChanged, 1),
                    roomTypes: targetCats,
                    masterPricing: pricing,
                    staffDocs,
                    source: hasBaseline ? "reconciler" : "reconciler_baseline",
                    dedupeRecent: false,
                    allowQueue: true,
                    inlineRetries: 1,
                    allowBlankForSingleProperty
                });

                if (res?.ok && !res.queued) {
                    await stateRef.set({
                        reconciledRangesJson: compactJson,
                        lastReconciledAtMs: Date.now(),
                        lastReconciledDay: todayYmd
                    }, { merge: true });
                }
            } else if (!hasBaseline || hadFreshServerPush || state.lastReconciledDay !== todayYmd) {
                await stateRef.set({
                    reconciledRangesJson: compactJson,
                    lastReconciledAtMs: runStartMs,
                    lastReconciledDay: todayYmd
                }, { merge: true });
            }
        } catch (err) {
            console.error(`[reconcileChannexAvailability] prop=${propId}:`, formatAxiosErrorSummary(err));
        }
    }
});

// 4c. SERIALIZED, RATE-LIMITED AVAILABILITY RETRY & COALESCE WORKER
exports.processChannexAvailSyncTask = onTaskDispatched({
    region: "asia-southeast1",
    memory: "256MiB",
    timeoutSeconds: 60,
    rateLimits: {
        maxConcurrentDispatches: 1,
        maxDispatchesPerSecond: 0.3
    },
    retryConfig: {
        maxAttempts: 6,
        minBackoffSeconds: 10,
        maxBackoffSeconds: 600,
        maxDoublings: 4
    }
}, async (req) => {
    const data = req.data || {};
    const propId = String(data.propId || "").trim();
    const checkIn = String(data.checkIn || "").trim();
    const checkOut = String(data.checkOut || "").trim();
    const roomTypes = Array.isArray(data.roomTypes) ? data.roomTypes.filter(Boolean).slice(0, 50) : [];

    if (!propId || !YMD_RE.test(checkIn) || !YMD_RE.test(checkOut)) {
        console.warn("[processChannexAvailSyncTask] Dropping malformed task payload.");
        return;
    }

    await syncChannexAvailabilityReliable({
        propId,
        checkIn,
        checkOut,
        roomTypes,
        source: "task_queue",
        dedupeRecent: Boolean(data.dedupeRecent),
        allowQueue: true,
        inlineRetries: 1
    });
});

// 5. DIRECT MOBILE PASSPORT SCANNER OCR CALLABLE
exports.parsePassportScan = onCall({
    secrets: [geminiApiKey],
    region: "asia-southeast1",
    memory: "1GiB",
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
            { maxAttemptsPerModel: 1, timeoutMs: 25000 }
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
        if (/UNAVAILABLE|\b503\b|high demand/i.test(msg)) {
            throw new HttpsError("unavailable", msg);
        }
        if (/timed out/i.test(msg)) {
            throw new HttpsError("deadline-exceeded", msg);
        }
        throw new HttpsError("internal", msg);
    }
});

// ==========================================================================
// 6. MULTI-PROPERTY DIRECT BOOKING ENGINE CALLABLES
// ==========================================================================

function resolveDirectChannelRuleServer(pricingRules = {}) {
    const rulesList = Array.isArray(pricingRules.channelRules) ? pricingRules.channelRules : [];
    let rule = rulesList.find(r => {
        const code = String(r?.code || "").toUpperCase().trim();
        return code === "WEB" || code === "DIR" || code === "DIRECT" || code === "B2C";
    })
        || pricingRules.channels?.WEB
        || pricingRules.channels?.DIR
        || pricingRules.channels?.DIRECT
        || null;

    if (!rule) {
        const legacyDirPct = parseFloat(pricingRules.directDiscountPct ?? pricingRules.webDiscountPct);
        if (!isNaN(legacyDirPct) && legacyDirPct !== 0) {
            rule = { op: "-%", val: Math.abs(legacyDirPct) };
        }
    }
    return rule;
}

function getNormalizedEventPeakDates(propData, pricingData) {
    const raw = propData?.fmpDates || propData?.events || propData?.eventDates
        || pricingData?.fmpDates || pricingData?.events || pricingData?.eventDates || [];
    if (!Array.isArray(raw)) return [];
    const out = [];
    raw.forEach(item => {
        if (typeof item === "string" && YMD_RE.test(item.trim())) {
            out.push(item.trim());
        } else if (item && typeof item === "object") {
            const d = item.peakDate || item.date || item.peak || item.start || "";
            if (typeof d === "string" && YMD_RE.test(d.trim())) out.push(d.trim());
        }
    });
    return out;
}

function isPeakEventDateServer(dateStr, eventPeakDates) {
    if (!dateStr || !Array.isArray(eventPeakDates) || eventPeakDates.length === 0) return false;
    return eventPeakDates.includes(dateStr);
}

function computeNightRateServer({ timeline, roomCategories, dateStr, category, planType, fallbackPlan, pricingRules, eventPeakDates, currency }) {
    const dayObj = timeline[dateStr] || {};
    const canonCat = roomCategories.find(c => c.toLowerCase() === String(category || "").toLowerCase()) || category;
    const roomObj = dayObj[canonCat] || dayObj[category] || {};

    const applyDirIfNeeded = (val) => {
        if (val === null || val === undefined || isNaN(val)) return null;
        if (planType !== "DIR_NON_REF" && planType !== "DIR_EVT_NON_REF") return roundMoneyServer(val, currency);
        const dirRule = resolveDirectChannelRuleServer(pricingRules);
        if (!dirRule) return roundMoneyServer(val, currency);
        return applyMathServer(val, dirRule.op || dirRule.type || "sync", dirRule.val ?? dirRule.markupPct ?? 0, currency);
    };

    if (planType === "DEF_EVT_NON_REF" || planType === "DIR_EVT_NON_REF") {
        if (roomObj.fmp !== undefined && roomObj.fmp !== "" && !isNaN(parseFloat(roomObj.fmp))) {
            return applyDirIfNeeded(parseFloat(roomObj.fmp));
        }
        if (isPeakEventDateServer(dateStr, eventPeakDates) && roomObj.std !== undefined && roomObj.std !== "" && !isNaN(parseFloat(roomObj.std))) {
            return applyDirIfNeeded(parseFloat(roomObj.std));
        }
        if (fallbackPlan) {
            return computeNightRateServer({
                timeline,
                roomCategories,
                dateStr,
                category: canonCat,
                planType: fallbackPlan,
                fallbackPlan: null,
                pricingRules,
                eventPeakDates,
                currency
            });
        }
        return null;
    }

    if (roomObj.std === undefined || roomObj.std === "" || isNaN(parseFloat(roomObj.std))) return null;
    return applyDirIfNeeded(parseFloat(roomObj.std));
}

function computeStayQuoteServer({ timeline, roomCategories, checkIn, stayDates, category, planType, fallbackPlan, pricingRules, eventPeakDates, currency }) {
    const numNights = stayDates.length;
    const canonCat = roomCategories.find(c => c.toLowerCase() === String(category || "").toLowerCase()) || category;
    const isEvtPlan = planType === "DEF_EVT_NON_REF" || planType === "DIR_EVT_NON_REF";

    let total = 0;
    let foundNights = 0;
    let stop = false;
    let cta = false;
    let maxMinStay = 0;
    let hasFmpRates = false;
    let hasEventPeak = false;

    const pickFirstInt = (...vals) => {
        for (const v of vals) {
            if (v !== undefined && v !== null && v !== "") return parseInt(v, 10) || 0;
        }
        return 0;
    };

    stayDates.forEach((dStr, idx) => {
        const dayObj = timeline[dStr] || {};
        const dayRoom = dayObj[canonCat] || dayObj[category] || {};
        const globalObj = dayObj.GLOBAL || {};
        const evtRestr = dayObj.evtRestrictions || {};

        if (dayRoom.fmp !== undefined && dayRoom.fmp !== "" && !isNaN(parseFloat(dayRoom.fmp))) {
            hasFmpRates = true;
        }
        if (isPeakEventDateServer(dStr, eventPeakDates)) {
            hasEventPeak = true;
        }

        const nightStop = (isEvtPlan && (dayRoom.evt_stop ?? evtRestr.stop))
            ? true
            : Boolean(dayRoom.stop || dayRoom.stopSell || globalObj.stop);
        if (nightStop) stop = true;

        if (idx === 0) {
            const nightCta = (isEvtPlan && dayRoom.evt_cta !== undefined && dayRoom.evt_cta !== null && dayRoom.evt_cta !== "")
                ? Boolean(dayRoom.evt_cta)
                : ((isEvtPlan && evtRestr.cta !== undefined && evtRestr.cta !== null && evtRestr.cta !== "")
                    ? Boolean(evtRestr.cta)
                    : Boolean(dayRoom.cta || globalObj.cta));
            if (nightCta) cta = true;
        }

        const mStay = isEvtPlan
            ? pickFirstInt(dayRoom.evt_min_arr, dayRoom.evt_min, evtRestr.min_arr, evtRestr.min, dayRoom.min_arr, dayRoom.min, globalObj.min_arr, globalObj.min)
            : pickFirstInt(dayRoom.min_arr, dayRoom.min, globalObj.min_arr, globalObj.min);
        if (mStay > maxMinStay) maxMinStay = mStay;

        const rate = computeNightRateServer({
            timeline,
            roomCategories,
            dateStr: dStr,
            category: canonCat,
            planType,
            fallbackPlan,
            pricingRules,
            eventPeakDates,
            currency
        });
        if (rate !== null && !isNaN(rate)) {
            total += rate;
            foundNights++;
        }
    });

    if (foundNights === numNights) {
        return {
            complete: true,
            total: roundMoneyServer(total, currency),
            hasFmpRates,
            hasEventPeak,
            restrictions: { stop, cta, maxMinStay }
        };
    }

    // Linked-category fallback (mirrors resolveLinkedFallbackQuote in PMS dashboard)
    const links = pricingRules?.catLinks || {};
    const rel = links[canonCat] || links[category];
    if (rel) {
        const anchorCat = rel.anchor || rel.source || rel.from || rel.roomA;
        if (anchorCat && anchorCat !== category) {
            const anchorQuote = computeStayQuoteServer({
                timeline,
                roomCategories,
                checkIn,
                stayDates,
                category: anchorCat,
                planType,
                fallbackPlan,
                pricingRules,
                eventPeakDates,
                currency
            });
            if (anchorQuote.complete && anchorQuote.total !== null) {
                const op = isEvtPlan ? (rel.opFmp || rel.typeFmp || rel.op || rel.type || "+") : (rel.op || rel.type || "+");
                const rawVal = isEvtPlan ? (rel.valFmp ?? rel.modifierFmp ?? rel.val ?? rel.modifier ?? 0) : (rel.val ?? rel.modifier ?? 0);
                const val = parseFloat(rawVal) || 0;
                let derivedTotal = anchorQuote.total;
                if (op === "+" || op === "+$" || op === "add") derivedTotal = anchorQuote.total + (val * numNights);
                else if (op === "-" || op === "-$" || op === "sub") derivedTotal = Math.max(0, anchorQuote.total - (val * numNights));
                else if (op === "+%" || op === "add_pct") derivedTotal = anchorQuote.total * (1 + val / 100);
                else if (op === "-%" || op === "sub_pct") derivedTotal = Math.max(0, anchorQuote.total * (1 - val / 100));
                else if (op === "=" || op === "sync") derivedTotal = val * numNights;

                return {
                    complete: true,
                    total: roundMoneyServer(derivedTotal, currency),
                    hasFmpRates: anchorQuote.hasFmpRates,
                    hasEventPeak: anchorQuote.hasEventPeak,
                    restrictions: {
                        stop: stop || anchorQuote.restrictions.stop,
                        cta: cta || anchorQuote.restrictions.cta,
                        maxMinStay: Math.max(maxMinStay, anchorQuote.restrictions.maxMinStay || 0)
                    }
                };
            }
        }
    }

    return {
        complete: false,
        total: null,
        hasFmpRates,
        hasEventPeak,
        restrictions: { stop, cta, maxMinStay }
    };
}

function buildPublicPropertySummary(docId, propData) {
    const currency = String(propData.currency || "THB").toUpperCase().trim();
    const activeRooms = (propData.rooms || []).filter(r => !r.inactive && r.id);
    const derivedCats = Array.from(new Set(activeRooms.map(r => String(r.type || r.category || "").trim()).filter(Boolean)));
    const orderedCats = Array.isArray(propData.roomTypes) && propData.roomTypes.length > 0
        ? propData.roomTypes.filter(rt => derivedCats.some(dc => dc.toLowerCase() === String(rt).toLowerCase()))
        : derivedCats;

    return {
        id: docId,
        short: propData.short || docId.toUpperCase(),
        name: propData.name || propData.short || docId.toUpperCase(),
        currency,
        currencySymbol: propData.currencySymbol || getCurrencySymbolServer(currency),
        logoUrl: propData.logoUrl || propData.iconUrl || "",
        address: propData.address || propData.location || "",
        phone: propData.phone || "",
        email: propData.email || "",
        tagline: propData.tagline || "",
        description: propData.description || "",
        checkInTime: propData.checkInTime || "14:00",
        checkOutTime: propData.checkOutTime || "11:00",
        stripeEnabled: Boolean(cleanMaskedPii(propData.stripePublishableKey) || process.env.STRIPE_PUBLISHABLE_KEY),
        roomTypes: orderedCats
    };
}

function evaluatePropertyAvailability({ canonPropId, propData, masterPricing, staffDocs, checkIn, checkOut, pax = 1 }) {
    const currency = String(propData.currency || "THB").toUpperCase().trim();
    const stayDates = getStayDateStrings(checkIn, checkOut, 500);
    const nights = stayDates.length;
    const roomIndex = buildActiveRoomIndex(propData);
    const { bedsByCategory, roomObjsByCategory, bedsByNormCategory, roomObjsByNormCategory } = roomIndex;

    const derivedCats = roomIndex.roomTypes;
    const orderedCats = Array.isArray(propData.roomTypes) && propData.roomTypes.length > 0
        ? propData.roomTypes.filter(rt => derivedCats.some(dc => matchesServerCategoryName(dc, rt, rt)))
        : derivedCats;

    const activeBookings = (staffDocs || []).filter(s => {
        if (!s || s.isMockTest) return false;
        const rList = (Array.isArray(s.rooms) && s.rooms.length) ? s.rooms : (s.room ? [s.room] : []);
        const assignedList = rList.map(r => String(r || "").trim()).filter(Boolean);
        if (!matchesPropertyDoc(s.property, canonPropId, propData, {
            opaqueRoomIds: roomIndex.opaqueRoomIds,
            bookingRooms: assignedList
        })) return false;
        const st = String(s.status || "").toLowerCase().trim();
        if (!isOccupyingServerBooking(st, assignedList.length > 0)) return false;
        const cIn = s.checkIn || s.start;
        const cOut = s.checkOut || s.end;
        if (!cIn || !cOut) return false;
        return cOut > checkIn && cIn < checkOut;
    });

    const eventPeakDates = getNormalizedEventPeakDates(propData, masterPricing);
    const isEventsEnabled = propData.enableEventRates !== undefined
        ? Boolean(propData.enableEventRates)
        : (eventPeakDates.length > 0);
    const pricingRules = masterPricing.pricingRules || {};
    const timeline = masterPricing.timeline || {};

    const results = orderedCats.map(cat => {
        const resolvedCat = resolveServerRoomCategory(cat, roomIndex.roomTypes) || cat;
        const catUpper = String(resolvedCat || "").toUpperCase().trim();
        const catNorm = normalizeCatKeyServer(resolvedCat);
        const catRooms = roomObjsByNormCategory.get(catNorm) || roomObjsByCategory.get(catUpper) || [];
        const categoryBedIds = bedsByNormCategory.get(catNorm) || bedsByCategory.get(catUpper) || new Set();
        const isDorm = catRooms.some(r => !r.isPrivate && (r.isDorm === true || (r.rule && r.rule !== "private") || cat.toLowerCase().includes("dorm") || cat.toLowerCase().includes("bed")));
        const isDoubleDorm = isDorm && /\b(double|queen|king|couple|2\s*pax)\b/i.test(cat);
        const maxOccupancy = isDorm
            ? (isDoubleDorm ? 2 : 1)
            : (parseInt(catRooms[0]?.maxOccupancy || catRooms[0]?.occAdults || 2, 10) || 2);

        const busyAcrossStay = new Set();
        let minAvailableUnits = categoryBedIds.size;

        stayDates.forEach(dStr => {
            const { occupiedBedIds, occupiedCount } = computeServerCategoryOccupancyForDate({
                activeBookings,
                dStr,
                pmsCat: cat,
                resolvedCat,
                categoryBedIds,
                roomIndex,
                isDorm
            });
            occupiedBedIds.forEach(rid => busyAcrossStay.add(rid));

            const overrides = timeline[dStr]?.otaOverrides;
            const otaCap = parseManualOverrideInt(overrides, [`${resolvedCat}_cap`, `${cat}_cap`, `${catUpper}_cap`]);
            const otaAvail = parseManualOverrideInt(overrides, [`${resolvedCat}_avail`, `${cat}_avail`, `${catUpper}_avail`]);

            const liveTonight = Math.max(0, (otaCap !== undefined ? otaCap : categoryBedIds.size) - occupiedCount);
            const availTonight = otaAvail !== undefined ? otaAvail : liveTonight;
            if (availTonight < minAvailableUnits) minAvailableUnits = availTonight;
        });

        const contiguousFreeRoomIds = catRooms
            .filter(r => !busyAcrossStay.has(String(r.id).trim().toUpperCase()))
            .map(r => r.id);

        const unitsSuggested = Math.max(1, Math.ceil((Number(pax) || 1) / maxOccupancy));

        // Compute Direct Non-Ref & Event quotes (mirrors V4 Snapshot + CM Ripple)
        let dirQuote = computeStayQuoteServer({
            timeline, roomCategories: orderedCats, checkIn, stayDates, category: cat,
            planType: "DIR_NON_REF", fallbackPlan: "DIR_NON_REF", pricingRules, eventPeakDates, currency
        });
        let stdDefQuote = computeStayQuoteServer({
            timeline, roomCategories: orderedCats, checkIn, stayDates, category: cat,
            planType: "DEF_NON_REF", fallbackPlan: "DEF_NON_REF", pricingRules, eventPeakDates, currency
        });

        let usingEventRate = false;
        let stdCompareTotal = null;
        if (isEventsEnabled) {
            const dirEvtQuote = computeStayQuoteServer({
                timeline, roomCategories: orderedCats, checkIn, stayDates, category: cat,
                planType: "DIR_EVT_NON_REF", fallbackPlan: "DIR_NON_REF", pricingRules, eventPeakDates, currency
            });
            if (dirEvtQuote.complete && dirEvtQuote.total !== null && (dirEvtQuote.hasFmpRates || dirEvtQuote.hasEventPeak)) {
                if (!dirQuote.complete || dirQuote.total === null || dirEvtQuote.total <= dirQuote.total) {
                    if (dirQuote.complete && dirQuote.total !== null && dirQuote.total > dirEvtQuote.total) {
                        stdCompareTotal = dirQuote.total;
                    }
                    dirQuote = dirEvtQuote;
                    usingEventRate = true;
                }
            }
        }
        if (stdCompareTotal === null && stdDefQuote.complete && stdDefQuote.total !== null && dirQuote.complete && stdDefQuote.total > dirQuote.total) {
            stdCompareTotal = stdDefQuote.total;
        }

        let dirRefTotal = null;
        if (dirQuote.complete && dirQuote.total !== null) {
            const rType = usingEventRate ? (pricingRules.evtRefType || "+%") : (pricingRules.stdRefType || "+%");
            const rVal = usingEventRate
                ? (pricingRules.evtRefVal ?? pricingRules.evtRefundableMarkup ?? 25)
                : (pricingRules.stdRefVal ?? pricingRules.stdRefundableMarkup ?? 25);
            dirRefTotal = applyMathServer(dirQuote.total, rType, rVal, currency);
        }

        const catMeta = (propData.categoryMeta && (propData.categoryMeta[cat] || propData.categoryMeta[catUpper])) || {};
        const totalInventory = categoryBedIds.size;
        const stop = Boolean(dirQuote.restrictions?.stop);
        const cta = Boolean(dirQuote.restrictions?.cta);
        const maxMinStay = Number(dirQuote.restrictions?.maxMinStay || 0);

        let restrictionReason = "";
        if (minAvailableUnits <= 0) restrictionReason = "Sold out for selected dates";
        else if (stop) restrictionReason = "Unavailable for selected dates";
        else if (cta) restrictionReason = "Check-in not permitted on arrival date";
        else if (maxMinStay > nights) restrictionReason = `Minimum ${maxMinStay}-night stay required`;
        else if (!dirQuote.complete || dirQuote.total === null) restrictionReason = "Rates not yet published for these dates";

        const bookable = minAvailableUnits > 0 && dirQuote.complete && dirQuote.total !== null && !stop && !cta && nights >= maxMinStay;

        return {
            category: cat,
            isDorm,
            unitLabel: isDorm ? "Bed" : "Room",
            maxOccupancy,
            totalInventory,
            availableUnits: Math.max(0, minAvailableUnits),
            contiguousFreeRoomIds,
            unitsSuggested,
            usingEventRate,
            nonRefTotal: dirQuote.total,
            refTotal: dirRefTotal,
            stdCompareTotal,
            avgNightlyNonRef: (dirQuote.total !== null) ? roundMoneyServer(dirQuote.total / nights, currency) : null,
            avgNightlyRef: (dirRefTotal !== null) ? roundMoneyServer(dirRefTotal / nights, currency) : null,
            restrictions: { stop, cta, maxMinStay },
            restrictionReason,
            bookable,
            description: catMeta.description || catRooms[0]?.description || "",
            photoUrl: catMeta.photoUrl || catRooms[0]?.photoUrl || ""
        };
    });

    return results;
}

exports.getDirectBookingCatalog = onCall({
    region: "asia-southeast1",
    cors: true,
    invoker: "public"
}, async () => {
    try {
        const snap = await db.collection("artifacts").doc(APP_ID).collection("public").doc("data").collection("properties").get();
        const properties = [];
        snap.forEach(docSnap => {
            const p = docSnap.data() || {};
            if (p.inactive || p.hideFromBookingEngine) return;
            properties.push(buildPublicPropertySummary(docSnap.id, p));
        });
        properties.sort((a, b) => String(a.name).localeCompare(String(b.name)));
        return { ok: true, properties };
    } catch (err) {
        console.error("[Direct Booking Catalog Error]:", err);
        throw new HttpsError("internal", "Could not load properties catalog.");
    }
});

exports.getDirectBookingAvailability = onCall({
    region: "asia-southeast1",
    memory: "512MiB",
    cors: true,
    invoker: "public"
}, async (request) => {
    const data = request.data || {};
    const rawPropId = String(data.propertyId || "").trim();
    const checkIn = String(data.checkIn || "").trim();
    const checkOut = String(data.checkOut || "").trim();
    const pax = Math.max(1, Math.min(20, parseInt(data.pax, 10) || 1));

    if (!rawPropId || !YMD_RE.test(checkIn) || !YMD_RE.test(checkOut) || checkOut <= checkIn) {
        throw new HttpsError("invalid-argument", "Valid propertyId, checkIn, and checkOut dates are required.");
    }

    const canonPropId = toCanonicalProp(rawPropId);
    const propSnap = await propDocRef(canonPropId).get();
    if (!propSnap.exists) {
        throw new HttpsError("not-found", "Property not found.");
    }
    const propData = propSnap.data() || {};
    if (propData.inactive || propData.hideFromBookingEngine) {
        throw new HttpsError("failed-precondition", "Direct booking is currently unavailable for this property.");
    }

    const [masterPricing, staffSnap] = await Promise.all([
        loadShardedMasterPricing(canonPropId),
        staffColRef().get()
    ]);
    const staffDocs = staffSnap.docs.map(d => d.data());
    const stayDates = getStayDateStrings(checkIn, checkOut);
    const categories = evaluatePropertyAvailability({
        canonPropId,
        propData,
        masterPricing,
        staffDocs,
        checkIn,
        checkOut,
        pax
    });

    return {
        ok: true,
        property: buildPublicPropertySummary(propSnap.id, propData),
        checkIn,
        checkOut,
        nights: stayDates.length,
        pax,
        categories
    };
});

exports.createDirectBooking = onCall({
    secrets: [stripeSecret],
    region: "asia-southeast1",
    memory: "512MiB",
    cors: true,
    invoker: "public"
}, async (request) => {
    const data = request.data || {};
    const rawPropId = String(data.propertyId || "").trim();
    const checkIn = String(data.checkIn || "").trim();
    const checkOut = String(data.checkOut || "").trim();
    const category = String(data.category || "").trim();
    const unitCount = Math.max(1, Math.min(10, parseInt(data.unitCount, 10) || 1));
    const pax = Math.max(1, Math.min(30, parseInt(data.pax, 10) || 1));
    const ratePlanPolicy = String(data.ratePlanPolicy || "NON_REF").toUpperCase() === "REF" ? "REF" : "NON_REF";

    const firstName = preserveExactName(data.firstName);
    const lastName = preserveExactName(data.lastName);
    const email = String(data.email || "").trim().slice(0, 120);
    const phone = String(data.phone || "").trim().slice(0, 40);
    const country = String(data.country || "").trim().toUpperCase().slice(0, 60);
    const eta = String(data.eta || "").trim().slice(0, 40);
    const guestNotes = String(data.notes || "").trim().slice(0, 500);

    if (!rawPropId || !category || !YMD_RE.test(checkIn) || !YMD_RE.test(checkOut) || checkOut <= checkIn) {
        throw new HttpsError("invalid-argument", "Invalid property, room category, or stay dates.");
    }
    if (!firstName || !lastName || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || !phone) {
        throw new HttpsError("invalid-argument", "First name, last name, valid email, and phone are required.");
    }

    const minAllowedDate = new Date(Date.now() - 86400000).toISOString().split("T")[0];
    if (checkIn < minAllowedDate) {
        throw new HttpsError("invalid-argument", "Check-in date cannot be in the past.");
    }

    const canonPropId = toCanonicalProp(rawPropId);
    const propSnap = await propDocRef(canonPropId).get();
    if (!propSnap.exists) {
        throw new HttpsError("not-found", "Property not found.");
    }
    const propData = propSnap.data() || {};
    if (propData.inactive || propData.hideFromBookingEngine) {
        throw new HttpsError("failed-precondition", "Property is not accepting direct bookings.");
    }

    const masterPricing = await loadShardedMasterPricing(canonPropId);
    const lockRef = db.collection("system").doc("booking_locks").collection("props").doc(canonPropId);
    const newBookingRef = staffColRef().doc();
    const guaranteeToken = generateGuaranteeToken();
    const nowIso = new Date().toISOString();
    const shortStamp = checkIn.replace(/-/g, "").slice(2);
    const bookId = `WEB-${shortStamp}-${crypto.randomBytes(2).toString("hex").toUpperCase()}`;
    const currency = String(propData.currency || "THB").toUpperCase().trim();
    const nights = getStayDateStrings(checkIn, checkOut).length;

    let committedResult = null;
    let latestStaffDocs = [];

    let directBookingDocSnapshot = null;
    await db.runTransaction(async (tx) => {
        await tx.get(lockRef);
        const staffSnap = await tx.get(staffColRef());
        latestStaffDocs = staffSnap.docs.map(d => d.data());

        const categories = evaluatePropertyAvailability({
            canonPropId,
            propData,
            masterPricing,
            staffDocs: latestStaffDocs,
            checkIn,
            checkOut,
            pax
        });

        const matchedCat = categories.find(c => c.category.toLowerCase() === category.toLowerCase());
        if (!matchedCat) {
            throw new HttpsError("not-found", "Selected room category was not found.");
        }
        if (!matchedCat.bookable) {
            throw new HttpsError("failed-precondition", matchedCat.restrictionReason || "Selected room is no longer available.");
        }
        if (matchedCat.availableUnits < unitCount) {
            throw new HttpsError("failed-precondition", `Only ${matchedCat.availableUnits} ${matchedCat.unitLabel.toLowerCase()}(s) remaining.`);
        }

        const perUnitPrice = ratePlanPolicy === "REF" ? matchedCat.refTotal : matchedCat.nonRefTotal;
        if (perUnitPrice === null || isNaN(perUnitPrice)) {
            throw new HttpsError("failed-precondition", "Rates are unavailable for the selected plan.");
        }
        const totalPrice = roundMoneyServer(perUnitPrice * unitCount, currency);
        const assignedRoomIds = matchedCat.contiguousFreeRoomIds.length >= unitCount
            ? matchedCat.contiguousFreeRoomIds.slice(0, unitCount)
            : [];

        const ratePlanCode = ratePlanPolicy === "REF"
            ? (matchedCat.usingEventRate ? "DIR_EVT_REF" : "DIR_REF")
            : (matchedCat.usingEventRate ? "DIR_EVT_NON_REF" : "DIR_NON_REF");

        const noteParts = [
            `[DIRECT WEB BOOKING #${bookId}]`,
            `Policy: ${ratePlanPolicy === "REF" ? "Flexible Refundable" : "Direct Non-Refundable"}${matchedCat.usingEventRate ? " (Event Pricing)" : ""}`,
            `Units: ${unitCount}x ${matchedCat.category} (${pax} Guest${pax === 1 ? "" : "s"})`
        ];
        if (eta) noteParts.push(`ETA: ${eta}`);
        if (guestNotes) noteParts.push(`Guest Note: ${guestNotes}`);

        const newBookingDoc = {
            bookId,
            property: canonPropId,
            source: "direct",
            status: "new",
            firstName,
            lastName,
            email,
            phone,
            country,
            checkIn,
            checkOut,
            nights,
            pax,
            bookedType: matchedCat.category,
            unitCount,
            rooms: assignedRoomIds,
            totalPrice,
            payments: [],
            ratePlan: ratePlanCode,
            eta,
            notes: noteParts.join("\n"),
            stripeGuaranteeToken: guaranteeToken,
            createdAt: nowIso,
            lastEditedAt: nowIso,
            lastEditedBy: "WEB_BOOKING",
            auditLog: [{
                ts: nowIso,
                user: "WEB_BOOKING",
                msg: `Direct web booking confirmed (${unitCount}x ${matchedCat.category}, ${ratePlanCode}, Total ${currency} ${totalPrice}${assignedRoomIds.length ? `, Auto-assigned: ${assignedRoomIds.join(", ")}` : ""}).`
            }]
        };

        directBookingDocSnapshot = newBookingDoc;
        tx.set(lockRef, { lastBookedAt: nowIso, lastBookId: bookId }, { merge: true });
        tx.set(newBookingRef, newBookingDoc);
        latestStaffDocs.push(newBookingDoc);

        const publishableKey = cleanMaskedPii(propData.stripePublishableKey) || sanitizeSecret(process.env.STRIPE_PUBLISHABLE_KEY || "");
        committedResult = {
            ok: true,
            bookingId: newBookingRef.id,
            bookId,
            guaranteeToken,
            summary: {
                bookingId: newBookingRef.id,
                bookId,
                propertyId: propSnap.id,
                propertyName: propData.name || propSnap.id,
                propertyLogo: propData.logoUrl || propData.iconUrl || "",
                currency,
                publishableKey,
                guestFirstName: firstName,
                guestFullName: `${firstName} ${lastName}`.trim(),
                checkIn,
                checkOut,
                nights,
                bookedType: `${unitCount > 1 ? unitCount + "x " : ""}${matchedCat.category}`,
                ratePolicy: ratePlanPolicy === "REF" ? "Flexible Refundable" : "Direct Non-Refundable",
                totalPrice,
                amountDue: totalPrice
            }
        };
    });

    // Immediately push updated availability to Channex for overlapping OTAs (with serialized retry queue fallback)
    try {
        await syncChannexAvailabilityReliable({
            propId: propSnap.id,
            propData,
            checkIn,
            checkOut,
            roomTypes: [committedResult.summary.bookedType.replace(/^\d+x\s+/, "")],
            masterPricing,
            staffDocs: latestStaffDocs,
            source: "direct_booking",
            dedupeRecent: false,
            allowQueue: true,
            inlineRetries: 2
        });
    } catch (syncErr) {
        console.warn(`[Direct Booking Channex Sync Warning for ${bookId}]:`, formatAxiosErrorSummary(syncErr));
    }

    if (directBookingDocSnapshot && propData.autoEmailConfirmation === true) {
        try {
            const evtDates = getNormalizedEventPeakDates(propData, masterPricing);
            const stayDates = getStayDateStrings(checkIn, checkOut);
            const isEvt = (propData.enableEventRates !== false) && evtDates.length > 0 && stayDates.some(d => isPeakEventDateServer(d, evtDates));
            const pickedTplId = isEvt && propData.autoEmailEventTemplateId
                ? propData.autoEmailEventTemplateId
                : (propData.autoEmailTemplateId || "");

            await sendBookingConfirmationCore({
                bookingId: newBookingRef.id,
                bookingData: directBookingDocSnapshot,
                propData,
                canonPropId,
                masterPricing,
                actor: "AUTO_CONFIRM",
                templateId: pickedTplId,
                includeGuaranteeLink: Boolean(data.bookingBaseUrl || propData.bookingEngineUrl || process.env.PUBLIC_BOOKING_BASE_URL),
                guaranteeBaseUrl: String(data.bookingBaseUrl || "").trim(),
                allowSkipIfUnconfigured: true
            });
        } catch (emailErr) {
            console.warn(`[Direct Booking Auto-Confirm Warning for ${bookId}]:`, emailErr.message);
        }
    }

    return committedResult;
});


// ==========================================================================
// parser/ota-booking.js - Booking.com Extranet Line-by-Line State Machine
// Wild & Wandering Property Management System
// ==========================================================================

import { parseFlexibleDate, buildOriginalBookingNote } from './parser-engine.js';
import { getLocalYMD } from '../core/dates.js';

// --- ISO-2 Country Code Dictionary (TM30 Standard) ---
const COUNTRY_ISO_MAP = {
    'AF': 'AFGHANISTAN', 'AL': 'ALBANIA', 'DZ': 'ALGERIA', 'AD': 'ANDORRA', 'AO': 'ANGOLA',
    'AR': 'ARGENTINA', 'AM': 'ARMENIA', 'AU': 'AUSTRALIA', 'AT': 'AUSTRIA', 'AZ': 'AZERBAIJAN',
    'BS': 'BAHAMAS', 'BH': 'BAHRAIN', 'BD': 'BANGLADESH', 'BY': 'BELARUS', 'BE': 'BELGIUM',
    'BZ': 'BELIZE', 'BJ': 'BENIN', 'BT': 'BHUTAN', 'BO': 'BOLIVIA', 'BA': 'BOSNIA AND HERZEGOVINA',
    'BW': 'BOTSWANA', 'BR': 'BRAZIL', 'BG': 'BULGARIA', 'KH': 'CAMBODIA', 'CM': 'CAMEROON',
    'CA': 'CANADA', 'CL': 'CHILE', 'CN': 'CHINA', 'CO': 'COLOMBIA', 'CR': 'COSTA RICA',
    'HR': 'CROATIA', 'CU': 'CUBA', 'CY': 'CYPRUS', 'CZ': 'CZECH REPUBLIC', 'DK': 'DENMARK',
    'EC': 'ECUADOR', 'EG': 'EGYPT', 'EE': 'ESTONIA', 'ET': 'ETHIOPIA', 'FI': 'FINLAND',
    'FR': 'FRANCE', 'GE': 'GEORGIA', 'DE': 'GERMANY', 'GH': 'GHANA', 'GR': 'GREECE',
    'GT': 'GUATEMALA', 'HK': 'HONG KONG', 'HU': 'HUNGARY', 'IS': 'ICELAND', 'IN': 'INDIA',
    'ID': 'INDONESIA', 'IR': 'IRAN', 'IE': 'IRELAND', 'IL': 'ISRAEL', 'IT': 'ITALY',
    'JM': 'JAMAICA', 'JP': 'JAPAN', 'JO': 'JORDAN', 'KZ': 'KAZAKHSTAN', 'KE': 'KENYA',
    'KR': 'SOUTH KOREA', 'KW': 'KUWAIT', 'LA': 'LAOS', 'LV': 'LATVIA', 'LB': 'LEBANON',
    'LT': 'LITHUANIA', 'LU': 'LUXEMBOURG', 'MY': 'MALAYSIA', 'MV': 'MALDIVES', 'MT': 'MALTA',
    'MX': 'MEXICO', 'MC': 'MONACO', 'MN': 'MONGOLIA', 'MA': 'MOROCCO', 'MM': 'MYANMAR',
    'NP': 'NEPAL', 'NL': 'NETHERLANDS', 'NZ': 'NEW ZEALAND', 'NG': 'NIGERIA', 'NO': 'NORWAY',
    'OM': 'OMAN', 'PK': 'PAKISTAN', 'PA': 'PANAMA', 'PE': 'PERU', 'PH': 'PHILIPPINES',
    'PL': 'POLAND', 'PT': 'PORTUGAL', 'QA': 'QATAR', 'RO': 'ROMANIA', 'RU': 'RUSSIA',
    'SA': 'SAUDI ARABIA', 'RS': 'SERBIA', 'SG': 'SINGAPORE', 'SK': 'SLOVAKIA', 'SI': 'SLOVENIA',
    'ZA': 'SOUTH AFRICA', 'ES': 'SPAIN', 'LK': 'SRI LANKA', 'SE': 'SWEDEN', 'CH': 'SWITZERLAND',
    'TW': 'TAIWAN', 'TH': 'THAILAND', 'TR': 'TURKEY', 'UA': 'UKRAINE', 'AE': 'UNITED ARAB EMIRATES',
    'GB': 'UNITED KINGDOM', 'UK': 'UNITED KINGDOM', 'US': 'UNITED STATES', 'USA': 'UNITED STATES',
    'UY': 'URUGUAY', 'UZ': 'UZBEKISTAN', 'VN': 'VIETNAM', 'ZW': 'ZIMBABWE'
};

// --- Expand Room Number Hints e.g. "(305, 307-10)" -> ['305','307','308','309','310'] ---
function expandRoomHints(raw) {
    if (!raw) return [];
    const matches = raw.match(/\(([^()]+)\)/g);
    if (!matches || matches.length === 0) return [];
    const inner = matches[matches.length - 1].replace(/[()]/g, '').trim();
    if (!/\d/.test(inner)) return [];

    const tokens = inner.split(',').map(t => t.trim()).filter(Boolean);
    const expanded = [];
    for (const tok of tokens) {
        const m = tok.match(/^([A-Za-z]*)(\d+)-(\d+)$/);
        if (m) {
            const [, prefix, startS, endS] = m;
            const startN = parseInt(startS, 10);
            const fullEndS = endS.length < startS.length
                ? startS.slice(0, startS.length - endS.length) + endS
                : endS;
            const endN = parseInt(fullEndS, 10);
            if (startN <= endN && (endN - startN) <= 50) {
                for (let n = startN; n <= endN; n++) {
                    expanded.push(`${prefix}${n}`);
                }
                continue;
            }
        }
        expanded.push(tok);
    }
    return expanded;
}

// --- Extract Exact PMS Room Category & Room Hints from Parentheses ---
function parseRoomLineItem(raw) {
    if (!raw) return { category: '', roomHints: [] };
    const str = raw.replace(/^[-•]\s*(?:\d+\s+)?/, '').trim();
    const roomHints = expandRoomHints(str);

    const pMatch = str.match(/\((.+)\)\s*$/);
    if (pMatch && pMatch[1]) {
        const stripped = pMatch[1].replace(/\s*\([^)]*\)\s*$/, '').trim();
        return { category: stripped || pMatch[1].trim(), roomHints };
    }
    return { category: str, roomHints };
}

export function parseBookingCom(rawText) {
    if (!rawText) return null;

    const lines = rawText.split(/\r?\n/).map(l => l.trim()).filter(l => l.length > 0);
    if (lines.length === 0) return null;

    const isBdc = lines.some(l => /Booking\.com/i.test(l) || /Booking number/i.test(l) || /Reservation details/i.test(l));
    if (!isBdc) return null;

    // Detect Agoda bookings routed through Booking.com affiliate network
    const isAgodaAffiliate = /\bagoda\b/i.test(rawText);

    const parseMoneyToken = (str) => {
        if (!str) return 0;
        const m = String(str).match(/[-–—]?\s*(?:THB|฿|USD|EUR|GBP|AUD|SGD|CAD|JPY|HKD|MYR|INR|[A-Z]{3}|[$€£¥₩₫])?\s*([0-9,]+(?:\.[0-9]{1,2})?)(?!\s*%)/i);
        return m ? (parseFloat(m[1].replace(/,/g, '')) || 0) : 0;
    };

    const extractLabelAmount = (idx, labelRe) => {
        const curLine = lines[idx];
        const lm = curLine.match(labelRe);
        if (!lm) return 0;
        const afterLabel = curLine.slice(lm[0].length).replace(/^[\s:#\-–—]+/, '').trim();
        if (afterLabel) {
            const inlineVal = parseMoneyToken(afterLabel);
            if (inlineVal > 0) return inlineVal;
        }
        for (let k = idx + 1; k <= Math.min(lines.length - 1, idx + 2); k++) {
            const cand = lines[k];
            if (/^(?:Check-in|Check-out|Guest\s*name|Total|Commission|Booking\s*number|Received|Cancellation|Special\s*requests)/i.test(cand)) break;
            if (/\d/.test(cand) && !/%$/.test(cand.trim())) {
                const v = parseMoneyToken(cand);
                if (v > 0) return v;
            }
        }
        return 0;
    };

    let checkIn = '';
    let checkOut = '';
    let pax = 1;
    let unitCount = 1;
    let totalPrice = 0;
    let combinedCommissionAmt = 0;
    let baseCommissionAmt = 0;
    let paymentChargeAmt = 0;
    let explicitNet = null;
    let bookId = '';
    let bookDate = '';
    let firstName = '';
    let lastName = 'GUEST';
    let country = '';
    let email = '';
    let phone = '';
    let isProxyEmail = false;
    const unitItems = [];
    const policyItems = [];
    let refundability = 'unknown';
    let isPrepaid = false;
    let specialRequests = '';

    // --- Line-by-Line State Machine ---
    for (let i = 0; i < lines.length; i++) {
        const line = lines[i];

        if (/^Check-in$/i.test(line) && i + 1 < lines.length) {
            checkIn = parseFlexibleDate(lines[i + 1]);
        }

        if (/^Check-out$/i.test(line) && i + 1 < lines.length) {
            checkOut = parseFlexibleDate(lines[i + 1], checkIn || null);
        }

        if (/^(?:Total\s*)?guests:?$/i.test(line) && i + 1 < lines.length) {
            const p = parseInt(lines[i + 1], 10);
            if (!isNaN(p) && p > 0) pax = p;
        }

        if (/^(?:Total\s*units|Rooms(?:\s*Booked)?):?$/i.test(line) && i + 1 < lines.length) {
            const u = parseInt(lines[i + 1], 10);
            if (!isNaN(u) && u > 0) {
                unitCount = u;
                if (i + 2 < lines.length && !/^(?:BDC|Non-Ref|Refundable|Total|Check-|Guests|Occupancy|Cancellation|Policies)/i.test(lines[i + 2])) {
                    const parsedRoom = parseRoomLineItem(lines[i + 2]);
                    if (parsedRoom.category && parsedRoom.category.length > 3) {
                        unitItems.push(parsedRoom);
                    }
                }
            }
        }

        if (/^(?:Total(?:\s*price|\s*room\s*price|\s*charges)?|Booking\s*total)\b/i.test(line) && !/Total\s*(?:guests|units|nights)/i.test(line)) {
            const v = extractLabelAmount(i, /^(?:Total(?:\s*price|\s*room\s*price|\s*charges)?|Booking\s*total)/i);
            if (v > 0) totalPrice = v;
        }

        const inlineGuestNameMatch = line.match(/^Guest\s*name:\s*(.+)$/i);
        const isNextLineGuestName = /^Guest\s*name:?$/i.test(line) && i + 1 < lines.length;
        if (inlineGuestNameMatch || isNextLineGuestName) {
            const nameLine = (inlineGuestNameMatch ? inlineGuestNameMatch[1] : lines[i + 1]).normalize('NFC').trim();
            const parts = nameLine.split(/\s+/).map(p => p.trim()).filter(Boolean);
            firstName = parts[0] || '';
            lastName = parts.slice(1).join(' ') || 'GUEST';

            const subStart = inlineGuestNameMatch ? i + 1 : i + 2;
            for (let j = subStart; j < Math.min(subStart + 4, lines.length); j++) {
                const sub = lines[j];
                if (!country && /^[a-zA-Z]{2}$/.test(sub)) {
                    const iso = sub.toUpperCase();
                    country = COUNTRY_ISO_MAP[iso] || iso;
                }
                if (!email && sub.includes('@')) {
                    email = sub;
                    if (email.includes('@guest.booking.com')) {
                        isProxyEmail = true;
                    }
                }
                if (!phone && /^\+\d[\d\s\-\(\)]{6,20}$/.test(sub)) {
                    phone = sub;
                }
            }
        }

        if (/^Reservation\s*Number:\s*(.+)$/i.test(line)) {
            const m = line.match(/^Reservation\s*Number:\s*(?:BDC-)?([A-Za-z0-9\-]+)/i);
            if (m) bookId = m[1].trim();
        }

        if (/^Booking\s*number:?$/i.test(line) && i + 1 < lines.length) {
            const m = lines[i + 1].match(/\b([0-9]{8,15})\b/);
            if (m) bookId = m[1];
        }

        if (/^Received$/i.test(line) && i + 1 < lines.length) {
            bookDate = parseFlexibleDate(lines[i + 1]);
        }

        if (/^Commission\s*and\s*charges\b/i.test(line)) {
            const v = extractLabelAmount(i, /^Commission\s*and\s*charges\b/i);
            if (v > 0) combinedCommissionAmt = v;
        } else if (/^Commission(?:\s*amount|\s*\([^)]*\))?(?:\s*:)?(?:\s|$)/i.test(line) && !/Commissionable/i.test(line)) {
            const v = extractLabelAmount(i, /^Commission(?:\s*amount|\s*\([^)]*\))?/i);
            if (v > 0) baseCommissionAmt = v;
        }

        if (/^Payment\s*(?:charge|fee)(?:\s*\([^)]*\))?(?:\s*:)?(?:\s|$)/i.test(line)) {
            const v = extractLabelAmount(i, /^Payment\s*(?:charge|fee)(?:\s*\([^)]*\))?/i);
            if (v > 0) paymentChargeAmt = v;
        }

        if (/^(?:Total\s*payout|Net\s*payout|Net\s*amount|Net\s*to\s*property|You\s*(?:will\s*)?receive|Payout)\b/i.test(line)) {
            const v = extractLabelAmount(i, /^(?:Total\s*payout|Net\s*payout|Net\s*amount|Net\s*to\s*property|You\s*(?:will\s*)?receive|Payout)/i);
            if (v > 0) explicitNet = v;
        }

        if (
            /Payments\s+by\s+Booking\.com/i.test(line) ||
            /Booking\.com\s+will\s+collect/i.test(line) ||
            /^Payment\s*Collect:\s*OTA$/i.test(line) ||
            /Paid\s+(?:by|via)\s+Virtual\s+Credit\s+Card/i.test(line) ||
            /The\s+guest\s+has\s+already\s+paid/i.test(line)
        ) {
            isPrepaid = true;
        }
        if (i + 1 < lines.length && /^Cancellation$/i.test(lines[i + 1])) {
            const parsedItem = parseRoomLineItem(line);
            if (parsedItem.category) policyItems.push(parsedItem);
        }

        if (/^[-•]\s*(.+)/.test(line)) {
            const raw = line.replace(/^[-•]\s*/, '').trim();
            const nextLine = i + 1 < lines.length ? lines[i + 1] : '';
            const hasParens = /\(.+\)/.test(raw);
            const nextIsPriceOrDate = /^[-•]?\s*(?:THB|฿|\$|€|£|Mon|Tue|Wed|Thu|Fri|Sat|Sun|[0-9,.]+)/i.test(nextLine);

            if (raw.length > 5 &&
                (hasParens || nextIsPriceOrDate) &&
                !/^(?:THB|฿|\$|€|£|[0-9,.]+$)/i.test(raw) &&
                !/^(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun)\b/i.test(raw) &&
                !/Conversation with guest|sold out|Your Check-in|Your Check-out|Before Check-in|Responses in this chat|Privacy and Cookie/i.test(raw) &&
                !/^(?:Home|Rates|Promotions|Reservations|Property|Inbox|Finance|Analytics|Images|Templates|Send)\b/i.test(raw)) {
                const parsedItem = parseRoomLineItem(raw);
                if (parsedItem.category) unitItems.push(parsedItem);
            }
        }

        if (/^Cancellation$/i.test(line) && i + 1 < lines.length) {
            const policyText = lines[i + 1];
            if (/charged\s+the\s+total\s+price|cancel\s+at\s+any\s+time|non-refundable/i.test(policyText)) {
                refundability = 'non-ref';
            } else {
                refundability = 'ref';
            }
        }

        if (/^Special\s*requests?:?$/i.test(line) && i + 1 < lines.length) {
            if (!/^None$/i.test(lines[i + 1])) {
                specialRequests = lines[i + 1];
            }
        }
    }

    const activeItems = unitItems.length > 0 ? unitItems : policyItems;

    if (!unitCount || unitCount < 1) {
        unitCount = Math.max(activeItems.length, pax);
    }

    const bookedTypes = activeItems.map(item => item.category);
    const roomHintsList = activeItems.map(item => item.roomHints);

    while (bookedTypes.length > 0 && bookedTypes.length < unitCount) {
        bookedTypes.push(bookedTypes[bookedTypes.length - 1]);
        roomHintsList.push(roomHintsList[roomHintsList.length - 1] || []);
    }

    const uniqueBookedTypes = Array.from(new Set(bookedTypes.filter(Boolean)));
    const bookedType = uniqueBookedTypes.join(' + ');

    // Financial Reconciliation (strictly from pasted lines — zero invented % guesses)
    let commissionAmt = combinedCommissionAmt > 0
        ? combinedCommissionAmt
        : Number((baseCommissionAmt + paymentChargeAmt).toFixed(2));

    if (explicitNet === null && totalPrice > 0 && commissionAmt > 0) {
        explicitNet = Number(Math.max(0, totalPrice - commissionAmt).toFixed(2));
    } else if (explicitNet !== null && commissionAmt === 0 && totalPrice > explicitNet) {
        commissionAmt = Number((totalPrice - explicitNet).toFixed(2));
    } else if (totalPrice === 0 && explicitNet !== null) {
        totalPrice = Number((explicitNet + commissionAmt).toFixed(2));
    }

    // Payments: emit ONLY when Booking.com explicitly collected payment online (OTA Collect)
    const payDate = checkIn || bookDate || getLocalYMD(new Date());
    const payPrefix = isAgodaAffiliate ? 'ago' : 'bdc';
    const payments = [];
    if (isPrepaid && totalPrice > 0) {
        const netPaid = explicitNet !== null ? explicitNet : totalPrice;
        if (netPaid > 0) {
            payments.push({
                date: payDate,
                amt: Number(netPaid.toFixed(2)),
                method: `${payPrefix}-pay`
            });
        }
        if (commissionAmt > 0) {
            payments.push({
                date: payDate,
                amt: Number(commissionAmt.toFixed(2)),
                method: `${payPrefix}-kp`
            });
        }
    }

    const formattedNote = buildOriginalBookingNote({
        source: isAgodaAffiliate ? 'AGODA (via Booking.com)' : 'BOOKING.COM',
        bookId,
        bookDate,
        checkIn,
        checkOut,
        bookedType,
        unitCount,
        pax,
        totalPrice,
        netPrice: explicitNet,
        commission: commissionAmt,
        policy: refundability,
        country,
        guestNotes: specialRequests
    });

    const hasKpPayment = payments.some(p => p.method.endsWith('-kp'));

    return {
        source: isAgodaAffiliate ? 'agoda' : 'booking.com',
        ota: isAgodaAffiliate ? 'AGO' : 'BDC',
        bookId,
        firstName: firstName.toUpperCase(),
        lastName: lastName.toUpperCase(),
        country,
        pax,
        unitCount,
        checkIn,
        checkOut,
        bookDate,
        totalPrice,
        netPrice: explicitNet,
        netOverride: explicitNet !== null && !hasKpPayment,
        netVerified: explicitNet !== null,
        nightlyRates: [],
        isAverageRate: true,
        bookedType,
        bookedTypes,
        roomHintsList,
        phone,
        email,
        isProxyEmail,
        refundability,
        payments,
        status: 'future',
        notes: formattedNote
    };
}

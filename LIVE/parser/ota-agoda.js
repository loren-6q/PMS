// ==========================================================================
// parser/ota-agoda.js - Agoda YCS & Confirmation Normalizer
// Wild & Wandering Property Management System
// ==========================================================================

import { parseFlexibleDate, buildOriginalBookingNote } from './parser-engine.js';
import { getLocalYMD } from '../core/dates.js';

function parseAgodaMoney(text, labelPattern) {
    const cur = '(?:THB|฿|USD|EUR|GBP|AUD|SGD|CAD|JPY|HKD|MYR|INR|[A-Z]{3}|[$€£¥₩₫])';
    const inlineRe = new RegExp(`(?:^|\\n)\\s*${labelPattern}(?:\\s*\\([^)]*\\))?[\\s:#]*[-–—]?\\s*(?:${cur})?\\s*([0-9,]+(?:\\.[0-9]{1,2})?)(?!\\s*%)`, 'i');
    const m = text.match(inlineRe);
    if (m && m[1]) return parseFloat(m[1].replace(/,/g, '')) || 0;
    const nextLineRe = new RegExp(`(?:^|\\n)\\s*${labelPattern}(?:\\s*\\([^)]*\\))?[\\s:#]*\\n+\\s*[-–—]?\\s*(?:${cur})?\\s*([0-9,]+(?:\\.[0-9]{1,2})?)(?!\\s*%)`, 'i');
    const m2 = text.match(nextLineRe);
    return (m2 && m2[1]) ? (parseFloat(m2[1].replace(/,/g, '')) || 0) : 0;
}

export function parseAgoda(rawText) {
    if (!rawText) return null;
    const text = rawText.replace(/\r/g, '');

    const isAgoda = /agoda/i.test(text) || /ycs/i.test(text) || /agoda\s*booking\s*id/i.test(text);
    if (!isAgoda) return null;

    // 1. Booking Reference ID (Usually 9-10 digits)
    const idMatch = text.match(/(?:booking\s*(?:id|reference|number)|agoda\s*id)[\s:#]*([0-9]{8,15})/i) ||
                    text.match(/\b([0-9]{9,10})\b/);
    const bookId = idMatch ? idMatch[1].trim() : '';

    // 2. Guest Name
    let firstName = '';
    let lastName = 'GUEST';
    const nameMatch = text.match(/(?:^|\n)\s*(?:guest\s*name|lead\s*guest|booked\s*by)[ \t]*[:#]?[ \t]*\n?[ \t]*([^\n\r]+)/i);
    if (nameMatch) {
        const parts = nameMatch[1].normalize('NFC').trim().replace(/\s+/g, ' ').split(' ');
        firstName = parts[0] || '';
        lastName = parts.slice(1).join(' ') || 'GUEST';
    }

    // 3. Country / Nationality
    let country = '';
    const countryMatch = text.match(/(?:country|nationality|origin|citizenship)[\s:#]*([A-Za-z\s\-]+)(?:\n|$)/i);
    if (countryMatch) {
        country = countryMatch[1].trim().toUpperCase();
    }

    // 4. Dates
    let checkIn = '';
    let checkOut = '';
    const inMatch = text.match(/(?:check-in|arrival|stay\s*dates)[\s:#]*([^\n\r]+)/i);
    const outMatch = text.match(/(?:check-out|departure)[\s:#]*([^\n\r]+)/i);
    if (inMatch) checkIn = parseFlexibleDate(inMatch[1]);
    if (outMatch) checkOut = parseFlexibleDate(outMatch[1], checkIn || null);

    // 5. Booking Date
    let bookDate = '';
    const bookDateMatch = text.match(/(?:booked\s*on|booking\s*date)[\s:#]*([^\n\r]+)/i);
    if (bookDateMatch) bookDate = parseFlexibleDate(bookDateMatch[1]);

    // 6. Units & Headcount (Pax)
    let pax = 1;
    let unitCount = 1;
    const paxMatch = text.match(/(?:number\s*of\s*guests|guests|adults)[\s:#]*(\d+)/i) ||
                     text.match(/(\d+)\s*adults?\b/i);
    if (paxMatch) pax = parseInt(paxMatch[1], 10) || 1;

    const unitMatch = text.match(/(?:number\s*of\s*rooms|rooms|units)[\s:#]*(\d+)/i) ||
                      text.match(/(\d+)\s*rooms?\b/i);
    if (unitMatch) {
        unitCount = parseInt(unitMatch[1], 10) || 1;
    } else {
        unitCount = pax;
    }

    // 7. Total Price, Commission & Net Payout (never invent hardcoded %)
    let totalPrice = parseAgodaMoney(text, '(?:total\\s*price|customer\\s*price|booking\\s*amount|total\\s*selling\\s*price|gross\\s*amount|reference\\s*sell\\s*rate|sell\\s*rate|total\\s*charge)');
    const netParsed = parseAgodaMoney(text, '(?:net\\s*amount|net\\s*rate|property\\s*payout|payable\\s*to\\s*hotel|total\\s*payable\\s*to\\s*property|ycs\\s*rate|net\\s*payout|amount\\s*payable|you\\s*receive|payout)');
    let explicitNet = netParsed > 0 ? netParsed : null;
    let commissionAmt = parseAgodaMoney(text, '(?:agoda\\s*)?commission(?:\\s*(?:amount|fee))?');

    if (explicitNet === null && totalPrice > 0 && commissionAmt > 0) {
        explicitNet = Number(Math.max(0, totalPrice - commissionAmt).toFixed(2));
    } else if (explicitNet !== null && commissionAmt === 0 && totalPrice > explicitNet) {
        commissionAmt = Number((totalPrice - explicitNet).toFixed(2));
    } else if (totalPrice === 0 && explicitNet !== null) {
        totalPrice = Number((explicitNet + commissionAmt).toFixed(2));
    }

    // 8. Room Category
    let bookedType = '';
    const roomMatch = text.match(/(?:room\s*type|room|accommodation)[\s:#]*([^\n\r]+)/i);
    if (roomMatch) {
        bookedType = roomMatch[1].replace(/^[-•]\s*/, '').trim();
        const pMatch = bookedType.match(/\((.+)\)\s*$/);
        if (pMatch && pMatch[1]) {
            bookedType = pMatch[1].replace(/\s*\([^)]*\)\s*$/, '').trim();
        }
    }

    // 9. Refundability
    let refundability = 'unknown';
    if (/non-refundable|non\s*refundable/i.test(text)) {
        refundability = 'non-ref';
    } else if (/free\s*cancellation|flexible/i.test(text)) {
        refundability = 'ref';
    }

    // 10. Payments: emit ONLY when explicitly marked as Agoda Collect / UPC / Prepaid
    const isAgodaPrepaid = /agoda\s*collect|\bupc\b|virtual\s*(?:credit\s*)?card|electronic\s*card|prepaid(?:\s*by\s*agoda)?|payment\s*collect:\s*ota/i.test(text);
    const payDate = checkIn || bookDate || getLocalYMD(new Date());
    const payments = [];
    if (isAgodaPrepaid && totalPrice > 0) {
        const netPaid = explicitNet !== null ? explicitNet : totalPrice;
        if (netPaid > 0) {
            payments.push({
                date: payDate,
                amt: Number(netPaid.toFixed(2)),
                method: 'ago-pay'
            });
        }
        if (commissionAmt > 0) {
            payments.push({
                date: payDate,
                amt: Number(commissionAmt.toFixed(2)),
                method: 'ago-kp'
            });
        }
    }

    // 11. Contact Details
    let phone = '';
    let email = '';
    let isProxyEmail = false;
    const emailMatch = text.match(/([a-zA-Z0-9._%+-]+@guest\.agoda\.com|[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,})/i);
    const phoneMatch = text.match(/(\+\d[\d\s\-\(\)]{7,20})/);
    if (emailMatch) {
        email = emailMatch[1].trim();
        if (email.includes('@guest.agoda.com')) isProxyEmail = true;
    }
    if (phoneMatch) phone = phoneMatch[1].trim();

    // 12. Special Requests
    let specialRequests = '';
    const reqMatch = text.match(/(?:special\s*requests?|notes?|remarks?)[\s:#]*\n?([^\n\r]+)/i);
    if (reqMatch && !/none|standard/i.test(reqMatch[1])) {
        specialRequests = reqMatch[1].trim();
    }

    const formattedNote = buildOriginalBookingNote({
        source: 'AGODA',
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
        source: 'agoda',
        ota: 'AGO',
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
        phone,
        email,
        isProxyEmail,
        refundability,
        payments,
        status: 'future',
        notes: formattedNote
    };
}

// ==========================================================================
// parser/ota-expedia.js - Expedia Partner Central Normalizer
// Wild & Wandering Property Management System
// ==========================================================================

import { parseFlexibleDate, buildOriginalBookingNote } from './parser-engine.js';
import { getLocalYMD } from '../core/dates.js';

function parseExpediaMoney(text, labelPattern) {
    const cur = '(?:THB|฿|USD|EUR|GBP|AUD|SGD|CAD|JPY|HKD|MYR|INR|[A-Z]{3}|[$€£¥₩₫])';
    const inlineRe = new RegExp(`(?:^|\\n)\\s*${labelPattern}(?:\\s*\\([^)]*\\))?[\\s:#]*[-–—]?\\s*(?:${cur})?\\s*([0-9,]+(?:\\.[0-9]{1,2})?)(?!\\s*%)`, 'i');
    const m = text.match(inlineRe);
    if (m && m[1]) return parseFloat(m[1].replace(/,/g, '')) || 0;
    const nextLineRe = new RegExp(`(?:^|\\n)\\s*${labelPattern}(?:\\s*\\([^)]*\\))?[\\s:#]*\\n+\\s*[-–—]?\\s*(?:${cur})?\\s*([0-9,]+(?:\\.[0-9]{1,2})?)(?!\\s*%)`, 'i');
    const m2 = text.match(nextLineRe);
    return (m2 && m2[1]) ? (parseFloat(m2[1].replace(/,/g, '')) || 0) : 0;
}

export function parseExpedia(rawText) {
    if (!rawText) return null;
    const text = rawText.replace(/\r/g, '');

    const isExpedia = /expedia/i.test(text) || /partner\s*central/i.test(text) || /itinerary\s*number/i.test(text);
    if (!isExpedia) return null;

    // 1. Itinerary Number
    const idMatch = text.match(/(?:itinerary\s*number|itinerary|booking\s*id)[\s:#]*([0-9]{10,15})/i) ||
                    text.match(/\b([0-9]{11,13})\b/);
    const bookId = idMatch ? idMatch[1].trim() : '';

    // 2. Guest Name
    let firstName = '';
    let lastName = 'GUEST';
    const nameMatch = text.match(/(?:^|\n)\s*(?:primary\s*guest|guest\s*name|traveler)[ \t]*[:#]?[ \t]*\n?[ \t]*([^\n\r]+)/i);
    if (nameMatch) {
        const parts = nameMatch[1].normalize('NFC').trim().replace(/\s+/g, ' ').split(' ');
        firstName = parts[0] || '';
        lastName = parts.slice(1).join(' ') || 'GUEST';
    }

    // 3. Country / Location
    let country = '';
    const countryMatch = text.match(/(?:country|nationality|region)[\s:#]*([A-Za-z\s\-]+)(?:\n|$)/i);
    if (countryMatch) {
        country = countryMatch[1].trim().toUpperCase();
    }

    // 4. Dates
    let checkIn = '';
    let checkOut = '';
    const inMatch = text.match(/(?:check-in|arrival)[\s:#]*([^\n\r]+)/i);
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
    const paxMatch = text.match(/(\d+)\s*(?:adults?|travelers?|guests?)\b/i) ||
                     text.match(/(?:number\s*of\s*guests|guests)[\s:#]*(\d+)/i);
    if (paxMatch) pax = parseInt(paxMatch[1], 10) || 1;

    const unitMatch = text.match(/(?:number\s*of\s*rooms|rooms|units)[\s:#]*(\d+)/i) ||
                      text.match(/(\d+)\s*rooms?\b/i);
    if (unitMatch) {
        unitCount = parseInt(unitMatch[1], 10) || 1;
    } else {
        unitCount = pax;
    }

    // 7. Pricing & Payout Rules (never invent hardcoded %)
    let totalPrice = parseExpediaMoney(text, '(?:total\\s*price|booking\\s*total|total\\s*charges|total\\s*cost|customer\\s*total|gross\\s*total)');
    const netParsed = parseExpediaMoney(text, '(?:hotel\\s*payout|net\\s*rate|net\\s*amount|payable\\s*to\\s*hotel|property\\s*payout|amount\\s*payable|you\\s*receive|payout)');
    let explicitNet = netParsed > 0 ? netParsed : null;
    let commissionAmt = parseExpediaMoney(text, '(?:expedia\\s*)?(?:commission|compensation)(?:\\s*(?:amount|fee))?');

    const isExpediaCollect = /expedia\s*collect|virtual\s*(?:credit\s*)?card|\bepc\b|payment\s*collect:\s*ota/i.test(text);

    if (explicitNet === null && commissionAmt > 0 && totalPrice > 0) {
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

    // 9. Refundability Policy
    let refundability = 'unknown';
    if (/non-refundable|non\s*refundable/i.test(text)) {
        refundability = 'non-ref';
    } else if (/free\s*cancellation|flexible/i.test(text)) {
        refundability = 'ref';
    }

    // 10. Payments: emit ONLY when explicitly Expedia Collect / VCC
    const payDate = checkIn || bookDate || getLocalYMD(new Date());
    const payments = [];
    if (isExpediaCollect && totalPrice > 0) {
        const netPaid = explicitNet !== null ? explicitNet : totalPrice;
        if (netPaid > 0) {
            payments.push({
                date: payDate,
                amt: Number(netPaid.toFixed(2)),
                method: 'exp-pay'
            });
        }
        if (commissionAmt > 0) {
            payments.push({
                date: payDate,
                amt: Number(commissionAmt.toFixed(2)),
                method: 'exp-kp'
            });
        }
    }

    // 11. Contact Details
    let phone = '';
    let email = '';
    const emailMatch = text.match(/([a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,})/);
    const phoneMatch = text.match(/(\+\d[\d\s\-\(\)]{7,20})/);
    if (emailMatch) email = emailMatch[1].trim();
    if (phoneMatch) phone = phoneMatch[1].trim();

    // 12. Special Requests
    let specialRequests = '';
    const reqMatch = text.match(/(?:special\s*requests?|notes?|remarks?)[\s:#]*\n?([^\n\r]+)/i);
    if (reqMatch && !/none|standard/i.test(reqMatch[1])) {
        specialRequests = reqMatch[1].trim();
    }

    const formattedNote = buildOriginalBookingNote({
        source: 'EXPEDIA',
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
        source: 'expedia',
        ota: 'EXP',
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
        isProxyEmail: false,
        refundability,
        payments,
        status: 'future',
        notes: formattedNote
    };
}

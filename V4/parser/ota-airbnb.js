// ==========================================================================
// parser/ota-airbnb.js - Airbnb Confirmation & Extranet Normalizer
// Wild & Wandering Property Management System
// ==========================================================================

import { parseFlexibleDate, buildOriginalBookingNote } from './parser-engine.js';
import { getLocalYMD } from '../core/dates.js';

export function parseAirbnb(rawText) {
    if (!rawText) return null;
    const text = rawText.replace(/\r/g, '');

    const isAirbnb = /airbnb/i.test(text) || /hm[a-z0-9]{8}/i.test(text) || /reservation\s*code/i.test(text);
    if (!isAirbnb) return null;

    // 1. Reservation Code
    const codeMatch = text.match(/(?:confirmation\s*code|reservation\s*code)[\s:#]*([A-Z0-9]{8,12})/i) ||
                      text.match(/\b(HM[A-Z0-9]{8,10})\b/i);
    const bookId = codeMatch ? codeMatch[1].trim().toUpperCase() : '';

    // 2. Guest Name
    let firstName = '';
    let lastName = 'GUEST';
    const nameMatch = text.match(/([^\n\r]*\S[^\n\r]*)\s*\n(?:\s*\n)*\s*(?:Identity verified|\d+\s+reviews?)/i) ||
                      text.match(/Reservation confirmed\s*[-–—]\s*([^\n\r]+?)\s+arrives\b/i) ||
                      text.match(/(?:^|\n)\s*(?:guest\s*name|booked\s*by|primary\s*guest)[\s:#]+([^\n\r]+)/i);
    if (nameMatch) {
        const parts = nameMatch[1].trim().replace(/\s+/g, ' ').split(' ');
        firstName = parts[0] || '';
        lastName = parts.slice(1).join(' ') || 'GUEST';
    }

    // 3. Country / Location
    let country = '';
    const idVerLocMatch = text.match(/(?:Identity verified[^\n\r]*|\b\d+\s+reviews?)\s*\n(?:\s*\n)*\s*([^\n\r]+)/i);
    const locMatch = text.match(/(?:lives\s*in|from|country)[\s:#]+([A-Za-z\s,]+)(?:\n|$)/i);
    if (
        idVerLocMatch &&
        idVerLocMatch[1].includes(',') &&
        !/send\s+.+\s+message|automatically translated|^\s*(?:hi|hello)\b/i.test(idVerLocMatch[1])
    ) {
        country = idVerLocMatch[1].trim().split(',').pop().trim().toUpperCase();
    } else if (locMatch) {
        country = locMatch[1].trim().split(',').pop().trim().toUpperCase();
    }

    // 4. Dates
    let checkIn = '';
    let checkOut = '';
    const inMatch = text.match(/(?:^|\n)\s*(?:check-in|arrive)\s*[:#]?\s*\n?\s*([^\n\r]+)/i);
    const outMatch = text.match(/(?:^|\n)\s*(?:checkout|check-out|depart)\s*[:#]?\s*\n?\s*([^\n\r]+)/i);
    if (inMatch) checkIn = parseFlexibleDate(inMatch[1]);
    if (outMatch) checkOut = parseFlexibleDate(outMatch[1], checkIn || null);

    // 5. Booking Date
    let bookDate = '';
    const bookDateMatch = text.match(/(?:booked\s*on|booked)[\s:#]+([^\n\r]+)/i) ||
                          text.match(/\nAirbnb[ \t]*\n\s*([A-Za-z]{3},?\s+[A-Za-z]{3,9}\s+\d{1,2}(?:,?\s+\d{4})?)/i);
    if (bookDateMatch) bookDate = parseFlexibleDate(bookDateMatch[1]);

    // 6. Units & Headcount (Pax)
    let pax = 1;
    const unitCount = 1;
    const adultMatch = text.match(/(\d+)\s*adults?\b/i);
    const childMatch = text.match(/(\d+)\s*child(?:ren)?\b/i);
    const paxMatch = text.match(/(\d+)\s*guests?\b/i) ||
                     text.match(/(?:number\s*of\s*guests|guests)\s*[:#]?\s*\n?\s*(\d+)/i);
    if (adultMatch) {
        pax = (parseInt(adultMatch[1], 10) || 1) + (childMatch ? (parseInt(childMatch[1], 10) || 0) : 0);
    } else if (paxMatch) {
        pax = parseInt(paxMatch[1], 10) || 1;
    }

    // 7. Pricing, Service Fee (Commission) & Payout
    let totalPrice = 0;
    let explicitNet = null;
    let commissionAmt = 0;

    const payoutMatch = text.match(/(?:you\s*earn|total\s*payout)[\s:#]*(?:THB|฿|[A-Z]{3}|[$€£¥₩₫])?\s*([0-9,]+(?:\.[0-9]{1,2})?)(?!\s*%)/i) ||
                        text.match(/host\s*payout[\s:#]*(?:THB|฿|[A-Z]{3}|[$€£¥₩₫])\s*([0-9,]+(?:\.[0-9]{1,2})?)(?!\s*%)/i);
    if (payoutMatch) explicitNet = parseFloat(payoutMatch[1].replace(/,/g, ''));

    const feeMatch = text.match(/(?:host\s*service\s*fee|airbnb\s*service\s*fee|host\s*fee|commission)(?:\s*\([^)]*\))?[\s:#]*[-–—]?\s*(?:THB|฿|[A-Z]{3}|[$€£¥₩₫])?\s*([0-9,]+(?:\.[0-9]{1,2})?)(?!\s*%)/i);
    const parsedHostFee = feeMatch ? (parseFloat(feeMatch[1].replace(/,/g, '')) || 0) : 0;

    const totalMatch = text.match(/total\s*\([A-Z]{3}\)[\s:#]*(?:THB|฿|[A-Z]{3}|[$€£¥₩₫])?\s*([0-9,]+(?:\.[0-9]{1,2})?)(?!\s*%)/i) ||
                       text.match(/total\s*price[\s:#]*(?:THB|฿|[A-Z]{3}|[$€£¥₩₫])?\s*([0-9,]+(?:\.[0-9]{1,2})?)(?!\s*%)/i) ||
                       text.match(/guest\s*paid[\s:#]*(?:THB|฿|[A-Z]{3}|[$€£¥₩₫])\s*([0-9,]+(?:\.[0-9]{1,2})?)(?!\s*(?:x\s*\d|%))/i);
    if (totalMatch) totalPrice = parseFloat(totalMatch[1].replace(/,/g, '')) || 0;

    if (totalPrice === 0 && explicitNet !== null) {
        totalPrice = parsedHostFee > 0 ? Number((explicitNet + parsedHostFee).toFixed(2)) : explicitNet;
    }
    if (explicitNet === null && totalPrice > 0 && parsedHostFee > 0) {
        commissionAmt = Number(parsedHostFee.toFixed(2));
        explicitNet = Number(Math.max(0, totalPrice - commissionAmt).toFixed(2));
    } else if (totalPrice > 0 && explicitNet !== null) {
        commissionAmt = Number(Math.max(0, totalPrice - explicitNet).toFixed(2));
        if (commissionAmt === 0 && parsedHostFee > 0) {
            commissionAmt = Number(parsedHostFee.toFixed(2));
            totalPrice = Number((explicitNet + commissionAmt).toFixed(2));
        }
    } else if (parsedHostFee > 0) {
        commissionAmt = Number(parsedHostFee.toFixed(2));
    }

    // 8. Room / Listing Name
    let bookedType = '';
    const listMatch = text.match(/(?:^|\n)\s*([^\n\r]+)\n\s*(?:Room|Private room|Entire place|Entire home\/apt|Shared room|Hotel room)\s*(?:\n|$)/i) ||
                      text.match(/(?:^|\n)\s*(?:listing|accommodation)[\s:#]+([^\n\r]+)/i);
    if (listMatch) {
        bookedType = listMatch[1].replace(/^[-•]\s*/, '').trim();
    }

    // 9. Refundability Policy
    let refundability = 'ref';
    if (/non-refundable|firm|strict/i.test(text)) {
        refundability = 'non-ref';
    } else if (/flexible|moderate/i.test(text)) {
        refundability = 'ref';
    }

    // 10. Payments: Airbnb is 100% OTA-prepaid (net payout + withheld commission)
    const payDate = checkIn || bookDate || getLocalYMD(new Date());
    const payments = [];
    if (explicitNet !== null && explicitNet > 0) {
        payments.push({
            date: payDate,
            amt: Number(explicitNet.toFixed(2)),
            method: 'abb-pay'
        });
    }
    if (commissionAmt > 0) {
        payments.push({
            date: payDate,
            amt: Number(commissionAmt.toFixed(2)),
            method: 'abb-kp'
        });
    }

    // 11. Contact Details
    let phone = '';
    const phoneMatch = text.match(/(\+\d[\d\s\-\(\)]{7,20})/);
    if (phoneMatch) phone = phoneMatch[1].trim();

    // 12. Special Requests / Guest Message
    let specialRequests = '';
    const msgBlockMatch = text.match(/(?:Identity verified[^\n\r]*|\b\d+\s+reviews?)\s*\n(?:\s*\n)*(?:[^\n\r]+,\s*[^\n\r]+\s*\n(?:\s*\n)*)?([\s\S]*?)\n\s*(?:Automatically translated|Messages from guest|Send\s+.+?\s+a\s+Message)/i);
    const reqMatch = text.match(/(?:message\s*from\s*guest|guest\s*message)[\s:#]*\n?([^\n\r]+)/i);
    if (msgBlockMatch && msgBlockMatch[1].trim()) {
        specialRequests = msgBlockMatch[1].trim().replace(/\s+/g, ' ');
    } else if (reqMatch) {
        specialRequests = reqMatch[1].trim();
    }

    const formattedNote = buildOriginalBookingNote({
        source: 'AIRBNB',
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

    return {
        source: 'airbnb',
        ota: 'ABB',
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
        netOverride: explicitNet !== null && commissionAmt === 0,
        netVerified: explicitNet !== null,
        nightlyRates: [],
        isAverageRate: true,
        bookedType,
        phone,
        email: '',
        isProxyEmail: false,
        refundability,
        payments,
        status: 'future',
        notes: formattedNote
    };
}

// ==========================================================================
// parser/ota-hostelworld.js - Hostelworld Extranet & Email Normalizer
// Wild & Wandering Property Management System
// ==========================================================================

import { parseFlexibleDate, buildOriginalBookingNote } from './parser-engine.js';
import { getLocalYMD } from '../core/dates.js';

const HW_MONTHS = {
    jan: '01', january: '01',
    feb: '02', february: '02',
    mar: '03', march: '03',
    apr: '04', april: '04',
    may: '05',
    jun: '06', june: '06',
    jul: '07', july: '07',
    aug: '08', august: '08',
    sep: '09', sept: '09', september: '09',
    oct: '10', october: '10',
    nov: '11', november: '11',
    dec: '12', december: '12'
};

function parseHwDate(raw) {
    if (!raw) return '';
    const clean = String(raw).trim();
    const m = clean.match(/^(\d{1,2})(?:st|nd|rd|th)?\s+([A-Za-z]{3,9})\s*[´'’`′]?\s*(\d{2,4})$/i);
    if (m) {
        const day = m[1].padStart(2, '0');
        const mon = HW_MONTHS[m[2].toLowerCase()];
        if (mon) {
            const yr = m[3].length === 2 ? `20${m[3]}` : m[3];
            return `${yr}-${mon}-${day}`;
        }
    }
    return parseFlexibleDate(clean);
}

function addDaysYMD(ymd, days) {
    if (!ymd) return '';
    const [y, m, d] = ymd.split('-').map(Number);
    const dt = new Date(Date.UTC(y, m - 1, d + days, 12, 0, 0));
    return dt.toISOString().split('T')[0];
}

function parseMoneyAfterLabel(lines, labelRegex, lookahead = 3) {
    const moneyRe = /^[-–—]?\s*(?:THB|฿|USD|EUR|GBP|AUD|SGD|CAD|JPY|HKD|MYR|INR|[A-Z]{3}|[$€£¥₩₫])?\s*([0-9,]+(?:\.[0-9]{1,2})?)(?!\s*%)$/i;
    const inlineMoneyRe = /[-–—]?\s*(?:THB|฿|USD|EUR|GBP|AUD|SGD|CAD|JPY|HKD|MYR|INR|[A-Z]{3}|[$€£¥₩₫])?\s*([0-9,]+(?:\.[0-9]{1,2})?)(?!\s*%)/i;
    const idx = lines.findIndex(l => labelRegex.test(l));
    if (idx === -1) return 0;

    const matchLabel = lines[idx].match(labelRegex);
    const tail = matchLabel ? lines[idx].slice(matchLabel[0].length).replace(/^[\s:#\-–—]+/, '').trim() : '';
    if (tail) {
        const im = tail.match(inlineMoneyRe);
        if (im && im[1]) return parseFloat(im[1].replace(/,/g, '')) || 0;
    }

    for (let i = idx + 1; i <= Math.min(lines.length - 1, idx + lookahead); i++) {
        const m = lines[i].match(moneyRe);
        if (m && m[1]) return parseFloat(m[1].replace(/,/g, '')) || 0;
    }
    return 0;
}

export function parseHostelworld(rawText) {
    if (!rawText) return null;
    const text = rawText.replace(/\r/g, '');

    const isHw = /hostelworld/i.test(text) || /hw\s*booking\s*ref/i.test(text) || /reference\s*number/i.test(text);
    if (!isHw) return null;

    const lines = text.split('\n').map(l => l.trim()).filter(Boolean);

    // 1. Booking Reference Number
    let bookId = '';
    let refLineIdx = -1;
    const refLabelIdx = lines.findIndex(l => /^reference(?:\s*(?:number|id|code))?$/i.test(l));
    if (refLabelIdx !== -1 && lines[refLabelIdx + 1] && /^[0-9]{5,8}-[0-9]{6,12}$/.test(lines[refLabelIdx + 1])) {
        refLineIdx = refLabelIdx + 1;
        bookId = lines[refLineIdx];
    } else {
        const inlineRef = text.match(/(?:reference\s*(?:number|id|code)|hw\s*ref|booking\s*ref)[\s:#]*([0-9]{5,8}-[0-9]{6,12})/i) ||
                          text.match(/\b([0-9]{5,8}-[0-9]{6,12})\b/);
        if (inlineRef) {
            bookId = inlineRef[1].trim();
            refLineIdx = lines.findIndex(l => l.includes(bookId));
        }
    }

    // 2. Guest Name & 3. Country
    let firstName = '';
    let lastName = 'GUEST';
    let country = '';

    if (refLineIdx !== -1 && lines[refLineIdx + 1] && !lines[refLineIdx + 1].includes('@')) {
        const fullName = lines[refLineIdx + 1].replace(/\s+/g, ' ').trim();
        const parts = fullName.split(' ');
        firstName = parts[0] || '';
        lastName = parts.slice(1).join(' ') || 'GUEST';

        const nextLine = lines[refLineIdx + 2] || '';
        if (nextLine && !nextLine.includes('@') && !/^\+?\d+$/.test(nextLine) && !/^(booked|arriving)$/i.test(nextLine)) {
            country = nextLine.trim();
        }
    } else {
        const nameMatch = text.match(/(?:^|\n)\s*(?:lead\s*guest|guest\s*name|name)[ \t]*[:#]?[ \t]*\n?[ \t]*([^\n\r]+)/i) ||
                          text.match(/(?:^|\n)\s*booked\s*by[ \t]*[:#]?[ \t]*\n?[ \t]*([^\n\r]+)/i);
        if (nameMatch) {
            const parts = nameMatch[1].normalize('NFC').trim().replace(/\s+/g, ' ').split(' ');
            firstName = parts[0] || '';
            lastName = parts.slice(1).join(' ') || 'GUEST';
        }
        const countryMatch = text.match(/(?:nationality|country|residence)[\s:#]*([A-Za-z\s\-]+)(?:\n|$)/i);
        if (countryMatch) country = countryMatch[1].trim();
    }

    // 4. Email & Phone
    let email = '';
    let phone = '';
    const emailLineIdx = lines.findIndex(l => /^[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}$/.test(l));
    if (emailLineIdx !== -1) {
        email = lines[emailLineIdx];
        const phoneCandidate = lines[emailLineIdx + 1] || '';
        if (/^\+?\d[\d\s\-()]{6,20}$/.test(phoneCandidate) && !/night/i.test(phoneCandidate)) {
            phone = phoneCandidate.trim();
        }
    } else {
        const emailMatch = text.match(/([a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,})/);
        if (emailMatch) email = emailMatch[1].trim();
        const phoneMatch = text.match(/(\+\d[\d\s\-\(\)]{7,20})/);
        if (phoneMatch) phone = phoneMatch[1].trim();
    }

    // 5. Nights & Pax
    let nights = 1;
    let pax = 1;
    const comboNightLine = lines.find(l => /^(\d+)\s+(\d+)\s*nights?$/i.test(l));
    const nightLineIdx = lines.findIndex(l => /^(\d+)\s*nights?$/i.test(l));
    if (comboNightLine) {
        const m = comboNightLine.match(/^(\d+)\s+(\d+)\s*nights?$/i);
        pax = parseInt(m[1], 10) || 1;
        nights = parseInt(m[2], 10) || 1;
    } else if (nightLineIdx !== -1) {
        nights = parseInt(lines[nightLineIdx].match(/^(\d+)/)[1], 10) || 1;
        const prevLine = lines[nightLineIdx - 1] || '';
        if (/^\d+$/.test(prevLine)) {
            pax = parseInt(prevLine, 10) || 1;
        }
    } else {
        const paxMatch = text.match(/(?:number\s*of\s*guests|guests|pax|persons?)[\s:#]*(\d+)/i) ||
                         text.match(/(\d+)\s*guests?\b/i);
        if (paxMatch) pax = parseInt(paxMatch[1], 10) || 1;
    }

    // 6. Booked Date, Check-In & Check-Out
    let bookDate = '';
    const bookedIdx = lines.findIndex(l => /^booked(?:\s*on|\s*date)?$/i.test(l));
    if (bookedIdx !== -1 && lines[bookedIdx + 1]) {
        bookDate = parseHwDate(lines[bookedIdx + 1]);
    } else {
        const bMatch = text.match(/(?:booked\s*on|booking\s*date|received)[\s:#]*([^\n\r]+)/i);
        if (bMatch) bookDate = parseHwDate(bMatch[1]);
    }

    let checkIn = '';
    const arrIdx = lines.findIndex(l => /^(?:arriving|arrival|check-in)$/i.test(l));
    if (arrIdx !== -1 && lines[arrIdx + 1]) {
        checkIn = parseHwDate(lines[arrIdx + 1]);
    } else {
        const inMatch = text.match(/(?:check-in|arrival|arriving)[\s:#]*([^\n\r]+)/i);
        if (inMatch) checkIn = parseHwDate(inMatch[1]);
    }

    let checkOut = '';
    const depIdx = lines.findIndex(l => /^(?:departing|departure|check-out)$/i.test(l));
    if (depIdx !== -1 && lines[depIdx + 1]) {
        checkOut = parseHwDate(lines[depIdx + 1]);
    } else {
        const outMatch = text.match(/(?:check-out|departure|departing)[\s:#]*([^\n\r]+)/i);
        if (outMatch) checkOut = parseHwDate(outMatch[1]);
    }
    if (!checkOut && checkIn) {
        checkOut = addDaysYMD(checkIn, nights);
    }
    if (checkIn && checkOut) {
        const ms = new Date(checkOut) - new Date(checkIn);
        nights = Math.max(1, Math.round(ms / 86400000)) || nights;
    }

    // 7. Room Category, Unit Count & Refundability
    let bookedType = '';
    let refundability = 'unknown';
    let unitCount = 1;

    const roomDetailsIdx = lines.findIndex(l => /^room\s*details\b/i.test(l));
    const bookingPriceIdx = lines.findIndex(l => /^booking\s*price\b/i.test(l));
    if (roomDetailsIdx !== -1) {
        const endIdx = bookingPriceIdx > roomDetailsIdx ? bookingPriceIdx : lines.length;
        const roomRows = [];
        for (let i = roomDetailsIdx + 1; i < endIdx; i++) {
            const datePrefix = lines[i].match(/^(\d{1,2}(?:st|nd|rd|th)?\s+[A-Za-z]{3,9}\s*[´'’`′]?\s*\d{2,4})(.*)$/i);
            if (!datePrefix) continue;

            const rowDate = parseHwDate(datePrefix[1]);
            if (!rowDate) continue;

            const remainder = (datePrefix[2] || '').trim();
            if (remainder) {
                const tabCols = remainder.split('\t').map(c => c.trim()).filter(Boolean);
                let rawTitle = '';
                let persons = 0;

                if (tabCols.length >= 2) {
                    rawTitle = tabCols[0];
                    persons = /^\d+$/.test(tabCols[1]) ? parseInt(tabCols[1], 10) : 0;
                } else {
                    const tailMatch = remainder.match(/^(.*?)\s+(\d+)(?:\s+\d+)?\s*(?:THB|฿|[A-Z]{3})\s*[0-9,]+(?:\.[0-9]{1,2})?\s*$/i);
                    if (tailMatch) {
                        rawTitle = tailMatch[1].trim();
                        const pbDigits = tailMatch[2];
                        persons = pbDigits.length >= 2
                            ? (parseInt(pbDigits.slice(0, -1), 10) || 1)
                            : (parseInt(pbDigits, 10) || 1);
                    } else {
                        rawTitle = remainder;
                    }
                }

                if (rawTitle && !/^(date|room\s*type|persons|breakfast|price)$/i.test(rawTitle)) {
                    roomRows.push({ date: rowDate, rawTitle, persons });
                }
            } else if (lines[i + 1] && !/^(date|room\s*type|persons|breakfast|price)$/i.test(lines[i + 1])) {
                roomRows.push({
                    date: rowDate,
                    rawTitle: lines[i + 1].split('\t')[0].trim(),
                    persons: /^\d+$/.test((lines[i + 2] || '').trim()) ? parseInt(lines[i + 2].trim(), 10) : 0
                });
            }
        }

        if (roomRows.length > 0) {
            const firstTitle = roomRows[0].rawTitle;
            if (/non-?refundable/i.test(firstTitle)) refundability = 'non-ref';
            else if (/\b(refundable|standard\s*rate|flexible|free\s*cancellation)\b/i.test(firstTitle)) refundability = 'ref';

            bookedType = firstTitle
                .replace(/\s*[-–—]?\s*\b(?:non-?refundable|refundable|free\s*cancellation|flexible(?:\s*rate)?|standard\s*rate)\b\s*$/i, '')
                .trim();

            const firstDateRows = roomRows.filter(r => r.date === roomRows[0].date);
            const rowPersons = firstDateRows.reduce((sum, r) => sum + (r.persons || 0), 0);
            unitCount = Math.max(1, firstDateRows.length, rowPersons || pax);
        }
    }

    if (!bookedType) {
        const roomMatch = text.match(/(?:room\s*type|accommodation)[\s:#]+([^\n\r]+)/i);
        if (roomMatch && !/^persons$/i.test(roomMatch[1].trim())) {
            bookedType = roomMatch[1]
                .replace(/\s*[-–—]?\s*\b(?:non-?refundable|refundable|free\s*cancellation|flexible(?:\s*rate)?|standard\s*rate)\b\s*$/i, '')
                .trim();
        }
        unitCount = Math.max(1, pax);
    }
    if (refundability === 'unknown') {
        if (/non-?refundable/i.test(text)) refundability = 'non-ref';
        else if (/\bfree\s*cancellation|flexible\b/i.test(text)) refundability = 'ref';
    }

    // 8. Pricing & Deposit Reconciliation (strictly from pasted lines)
    let totalPrice = parseMoneyAfterLabel(lines, /^subtotal\b/i, 2) ||
                     parseMoneyAfterLabel(lines, /^booking\s*price\b/i, 3) ||
                     parseMoneyAfterLabel(lines, /^total\s*(?:price|booking\s*value|amount|cost)\b/i, 2);
    if (!totalPrice) {
        const totalMatch = text.match(/(?:total\s*(?:price|amount|booking\s*value|cost)|booking\s*value|subtotal)(?:\s*\([^)]*\))?[\s:#]*(?:THB|฿|USD|EUR|GBP|AUD|SGD|CAD|JPY|[A-Z]{3}|[$€£¥])?\s*([0-9,]+(?:\.[0-9]{1,2})?)(?!\s*%)/i);
        if (totalMatch) totalPrice = parseFloat(totalMatch[1].replace(/,/g, '')) || 0;
    }

    let depositPaid = parseMoneyAfterLabel(lines, /^hostelworld\s*(?:deposit|commission)\b/i, 2) ||
                      parseMoneyAfterLabel(lines, /^paid\s*online\b/i, 3) ||
                      parseMoneyAfterLabel(lines, /^deposit(?:\s*(?:paid|amount))?\b/i, 2);
    if (!depositPaid) {
        const depositMatch = text.match(/(?:hostelworld\s*(?:deposit|commission)|deposit\s*(?:paid|amount)|paid\s*online|online\s*deposit)(?:\s*\([^)]*\))?[\s:#]*[-–—]?\s*(?:THB|฿|USD|EUR|GBP|AUD|SGD|CAD|JPY|[A-Z]{3}|[$€£¥])?\s*([0-9,]+(?:\.[0-9]{1,2})?)(?!\s*%)/i);
        if (depositMatch) depositPaid = parseFloat(depositMatch[1].replace(/,/g, '')) || 0;
    }

    let balanceDue = parseMoneyAfterLabel(lines, /^to\s*be\s*paid\s*(?:now|on\s*arrival)\b/i, 3) ||
                     parseMoneyAfterLabel(lines, /^can\s*be\s*charged\s*now\b/i, 2) ||
                     parseMoneyAfterLabel(lines, /^(?:amount\s*due\s*on\s*arrival|balance\s*(?:due|payable)|due\s*on\s*arrival|payable\s*at\s*property|remaining\s*balance)\b/i, 2);
    if (!balanceDue) {
        const dueMatch = text.match(/(?:amount\s*due\s*on\s*arrival|balance\s*(?:due|payable)|due\s*on\s*arrival|payable\s*at\s*property|remaining\s*balance|to\s*be\s*paid\s*(?:now|on\s*arrival))(?:\s*\([^)]*\))?[\s:#]*(?:THB|฿|USD|EUR|GBP|AUD|SGD|CAD|JPY|[A-Z]{3}|[$€£¥])?\s*([0-9,]+(?:\.[0-9]{1,2})?)(?!\s*%)/i);
        if (dueMatch) balanceDue = parseFloat(dueMatch[1].replace(/,/g, '')) || 0;
    }

    if (totalPrice === 0 && (depositPaid > 0 || balanceDue > 0)) {
        totalPrice = Number((depositPaid + balanceDue).toFixed(2));
    }
    if (depositPaid === 0 && totalPrice > 0 && balanceDue > 0 && totalPrice >= balanceDue) {
        depositPaid = Number((totalPrice - balanceDue).toFixed(2));
    }

    const explicitNet = balanceDue > 0
        ? Number(balanceDue.toFixed(2))
        : (depositPaid > 0 && totalPrice > 0 ? Number(Math.max(0, totalPrice - depositPaid).toFixed(2)) : null);

    // 9. Payments: record ONLY the explicit Hostelworld deposit paid online (hwl-kp); balance due is paid on arrival
    const payDate = checkIn || bookDate || getLocalYMD(new Date());
    const payments = [];
    if (depositPaid > 0) {
        payments.push({
            date: payDate,
            amt: Number(depositPaid.toFixed(2)),
            method: 'hwl-kp'
        });
    }

    // 10. Special Requests
    let specialRequests = '';
    const reqMatch = text.match(/(?:special\s*requests?|notes?|remarks?)[\s:#]*\n?([^\n\r]+)/i);
    if (reqMatch && !/^(none|standard|it\s*is\s*the\s*property)/i.test(reqMatch[1].trim())) {
        specialRequests = reqMatch[1].trim();
    }

    const formattedNote = buildOriginalBookingNote({
        source: 'HOSTELWORLD',
        bookId,
        bookDate,
        checkIn,
        checkOut,
        bookedType,
        unitCount,
        pax,
        totalPrice,
        netPrice: explicitNet,
        commission: depositPaid,
        policy: refundability,
        country,
        guestNotes: specialRequests
    });

    const hasKpPayment = payments.some(p => p.method.endsWith('-kp'));

    return {
        source: 'hostelworld',
        ota: 'HWL',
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

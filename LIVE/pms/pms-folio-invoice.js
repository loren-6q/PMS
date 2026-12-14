// ==========================================================================
// pms/pms-folio-invoice.js - Guest Folio Invoice & PDF Receipt Generator
// Wild & Wandering Property Management System
// ==========================================================================

import { parseYMD, getLocalYMD } from '../core/dates.js';
import { getCurrencySymbol, formatCurrency, roundCurrency } from '../core/money.js';
import { toCanonicalPropId, resolveHotelRoom, getRoomDisplayName } from '../core/properties.js';

// --- DOM Selector Helpers ---
const $ = id => document.getElementById(id);
const $$ = s => document.querySelectorAll(s);

const DEFAULT_WW_ICON = "../gfx/WWicon.png";

const escHtml = str => String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');

function parseAddonEntriesFromNotes(notes, fallbackDate, currencyCode) {
    if (!notes || typeof notes !== 'string') return [];
    const results = [];
    const lines = notes.split(/\r?\n/);
    for (const rawLine of lines) {
        const match = rawLine.match(/^\s*Add-ons?\s*:\s*(.+)$/i);
        if (!match) continue;
        const parts = match[1].split(/,(?![^()]*\))/).map(s => s.trim()).filter(Boolean);
        for (const part of parts) {
            const amtMatch = part.match(/^(.*?)\s*\(\s*(?:[A-Z]{3}\s*)?[฿$€£¥₩₫]?\s*([0-9,]+(?:\.[0-9]+)?)\s*\)\s*$/i);
            if (amtMatch) {
                const desc = amtMatch[1].trim();
                const amt = roundCurrency(parseFloat(amtMatch[2].replace(/,/g, '')), currencyCode);
                if (desc && amt > 0) {
                    results.push({ desc, amt, qty: 1, unitPrice: amt, date: fallbackDate });
                }
            }
        }
    }
    return results;
}

export function extractInvoiceExtraCharges(booking, fallbackDate, currencyCode = 'THB') {
    if (!booking || typeof booking !== 'object') return [];

    const rawList = Array.isArray(booking.extraCharges)
        ? booking.extraCharges
        : (Array.isArray(booking.addons)
            ? booking.addons
            : (Array.isArray(booking.addOns)
                ? booking.addOns
                : (Array.isArray(booking.services) ? booking.services : null)));

    if (rawList && rawList.length > 0) {
        return rawList
            .map((c, idx) => {
                if (!c || typeof c !== 'object') return null;
                const desc = String(c.desc || c.description || c.name || c.title || 'Folio Service').trim();
                const rawQty = parseFloat(c.qty ?? c.quantity ?? 1);
                const qty = Number.isFinite(rawQty) && rawQty > 0 ? rawQty : 1;
                const rawAmt = parseFloat(c.amt ?? c.amount ?? c.total_price ?? c.total ?? c.price);
                if (!Number.isFinite(rawAmt)) return null;
                const lineTotal = roundCurrency(rawAmt, currencyCode);
                const unitPrice = roundCurrency(qty > 0 ? (lineTotal / qty) : lineTotal, currencyCode);
                return {
                    id: c.id || `chg_ext_${idx}`,
                    desc,
                    qty,
                    unitPrice,
                    amt: lineTotal,
                    date: c.date || fallbackDate
                };
            })
            .filter(Boolean);
    }

    // Legacy fallback: only parse snapshot text when structured extraCharges was never saved
    if (booking.extraCharges === undefined && booking.notes) {
        const parsed = parseAddonEntriesFromNotes(booking.notes, fallbackDate, currencyCode).map((item, idx) => ({
            ...item,
            id: `chg_note_${idx}`
        }));
        const parsedSum = parsed.reduce((sum, item) => sum + item.amt, 0);
        const bookTotal = parseFloat(booking.totalPrice) || 0;
        if (parsed.length > 0 && (bookTotal <= 0 || parsedSum <= bookTotal + 0.01)) {
            return parsed;
        }
    }

    return [];
}

// --------------------------------------------------------------------------
// 1. PRINTABLE FOLIO INVOICE & RECEIPT GENERATOR
// --------------------------------------------------------------------------

export const generateGuestInvoice = (targetBooking = null) => {
    const guestId = $('guest-id')?.value || '';
    const staffList = window.staff || [];
    const storedBooking = (targetBooking && typeof targetBooking === 'object')
        ? targetBooking
        : (typeof targetBooking === 'string'
            ? staffList.find(s => s.id === targetBooking)
            : staffList.find(s => s.id === guestId));

    const modalEl = $('guest-modal');
    const isModalOpen = Boolean(
        modalEl && (modalEl.classList.contains('active') || modalEl.style.display === 'flex')
    );
    const shouldUseLiveModal = !storedBooking || (isModalOpen && (!guestId || storedBooking.id === guestId));

    let booking = storedBooking ? { ...storedBooking } : {};
    if (shouldUseLiveModal) {
        const rList = Array.from($$('.assigned-room-select') || []).map(s => s.value).filter(Boolean);
        const livePaymentRows = Array.from($$('.payment-row') || []);
        const hasLivePaymentDom = Boolean($('payments-list'));
        const livePayments = hasLivePaymentDom
            ? livePaymentRows.map(r => ({
                date: r.querySelector('.pay-date')?.value || '',
                amt: Number(r.querySelector('.pay-amt')?.value) || 0,
                method: r.querySelector('.pay-method')?.value || 'cash'
            }))
            : (Array.isArray(booking.payments) ? booking.payments : []);

        const liveTotalRaw = $('total-price')?.value;
        const liveTotal = (liveTotalRaw !== undefined && liveTotalRaw !== '' && !isNaN(parseFloat(liveTotalRaw)))
            ? parseFloat(liveTotalRaw)
            : (parseFloat(booking.totalPrice) || 0);

        const liveExtraCharges = Array.isArray(window.activeExtraCharges)
            ? [...window.activeExtraCharges]
            : (Array.isArray(booking.extraCharges) ? [...booking.extraCharges] : undefined);

        booking = {
            ...booking,
            id: guestId || booking.id || 'DRAFT',
            bookId: $('booking-id')?.value || booking.bookId || guestId || 'DIRECT',
            firstName: $('first-name')?.value ?? booking.firstName ?? 'Guest',
            lastName: $('last-name')?.value ?? booking.lastName ?? '',
            phone: $('phone')?.value ?? booking.phone ?? '',
            email: $('email')?.value ?? booking.email ?? '',
            country: $('guest-country')?.value ?? booking.country ?? '',
            checkIn: $('check-in')?.value || booking.checkIn || getLocalYMD(new Date()),
            checkOut: $('check-out')?.value || booking.checkOut || getLocalYMD(new Date()),
            bookedType: $('booked-type')?.value || booking.bookedType || 'Standard Room',
            room: rList[0] || booking.room || 'Unassigned',
            rooms: rList.length > 0 ? rList : (Array.isArray(booking.rooms) ? booking.rooms : []),
            totalPrice: liveTotal,
            payments: livePayments,
            ...(liveExtraCharges !== undefined ? { extraCharges: liveExtraCharges } : {}),
            source: $('booking-source')?.value || booking.source || 'Direct',
            pax: parseInt($('pax-count')?.value, 10) || booking.pax || 1,
            notes: $('guest-notes')?.value ?? booking.notes ?? ''
        };
    }

    const curProp = window.currentPropertyConfig || {};
    const curPropId = toCanonicalPropId(window.currentPropertyId || booking.property || '');
    const propertyName = curProp.name || curProp.title || (curPropId || 'PROPERTY').toUpperCase();
    const propertySubtitle = curProp.subtitle || curProp.tagline || "";
    const propertyAddress = curProp.address || "";
    const currencyCode = String(curProp.currency || 'THB').toUpperCase().trim();
    const currencySym = curProp.currencySymbol || getCurrencySymbol(currencyCode);

    const activeLogoUrl = curProp.iconUrl || curProp.logoUrl || DEFAULT_WW_ICON;

    const contactParts = [];
    if (curProp.email) contactParts.push(curProp.email);
    if (curProp.phone) contactParts.push(curProp.phone);
    if (curProp.website) contactParts.push(curProp.website);
    const propertyContact = contactParts.join(' • ');

    const inMs = parseYMD(booking.checkIn);
    const outMs = parseYMD(booking.checkOut);
    const nights = Math.max(1, Math.round((outMs - inMs) / 86400000)) || 1;

    const hotelRooms = window.hotelRooms || [];
    const rList = (Array.isArray(booking.rooms) && booking.rooms.length > 0)
        ? booking.rooms.filter(Boolean)
        : [booking.room].filter(Boolean);
    const roomListStr = rList.length > 0
        ? rList.map(rid => getRoomDisplayName(rid, hotelRooms)).join(', ')
        : (booking.room || 'Room / Bed Assigned');

    const resolvedTypes = [];
    rList.forEach(rid => {
        const hr = resolveHotelRoom(rid, hotelRooms);
        const cat = hr ? (hr.type || hr.category) : null;
        if (cat && !resolvedTypes.includes(cat)) resolvedTypes.push(cat);
    });

    let cleanCategory = resolvedTypes.join(', ');
    if (!cleanCategory) {
        cleanCategory = booking.bookedType || 'Standard Room';
        if (cleanCategory.includes('(')) cleanCategory = cleanCategory.split('(')[0].trim();
    }

    const issueDate = getLocalYMD(new Date());
    const rawPayments = Array.isArray(booking.payments) ? booking.payments : [];
    const extraCharges = extractInvoiceExtraCharges(booking, booking.checkIn || issueDate, currencyCode);
    const totalExtra = roundCurrency(
        extraCharges.reduce((sum, c) => sum + (parseFloat(c.amt) || 0), 0),
        currencyCode
    );
    const rawBookingTotal = roundCurrency(parseFloat(booking.totalPrice) || 0, currencyCode);
    const accommodationTotal = roundCurrency(Math.max(0, rawBookingTotal - totalExtra), currencyCode);
    const grandTotal = totalExtra > rawBookingTotal
        ? roundCurrency(accommodationTotal + totalExtra, currencyCode)
        : rawBookingTotal;
    const totalPaid = roundCurrency(
        rawPayments.reduce((sum, p) => sum + (parseFloat(p.amt) || 0), 0),
        currencyCode
    );
    const balanceDue = roundCurrency(grandTotal - totalPaid, currencyCode);

    const fmt = val => `${currencySym}${formatCurrency(val, currencyCode, false)}`;
    const invoiceNumber = `INV-${String(booking.bookId || booking.id || '0000').replace(/[^a-zA-Z0-9]/g, '').slice(-8).toUpperCase()}`;

    const cleanPayments = [];
    const groupedOta = {};

    rawPayments.forEach(p => {
        const rawM = (p.method || 'payment').toLowerCase().trim();
        const amt = parseFloat(p.amt) || 0;
        const date = p.date || issueDate;

        if (rawM.includes('bdc') || rawM.includes('booking')) {
            if (!groupedOta['Booking.com']) groupedOta['Booking.com'] = { date, method: 'Booking.com (Prepaid Online)', amt: 0 };
            groupedOta['Booking.com'].amt += amt;
        } else if (rawM.includes('agoda')) {
            if (!groupedOta['Agoda']) groupedOta['Agoda'] = { date, method: 'Agoda (Prepaid Online)', amt: 0 };
            groupedOta['Agoda'].amt += amt;
        } else if (rawM.includes('hwl') || rawM.includes('hostelworld')) {
            if (!groupedOta['Hostelworld']) groupedOta['Hostelworld'] = { date, method: 'Hostelworld Deposit (Online)', amt: 0 };
            groupedOta['Hostelworld'].amt += amt;
        } else if (rawM.includes('expedia')) {
            if (!groupedOta['Expedia']) groupedOta['Expedia'] = { date, method: 'Expedia (Prepaid Online)', amt: 0 };
            groupedOta['Expedia'].amt += amt;
        } else if (rawM.includes('airbnb')) {
            if (!groupedOta['Airbnb']) groupedOta['Airbnb'] = { date, method: 'Airbnb (Prepaid Online)', amt: 0 };
            groupedOta['Airbnb'].amt += amt;
        } else {
            let friendlyMethod = 'Payment';
            if (rawM.includes('cash')) friendlyMethod = 'Cash';
            else if (rawM.includes('card') || rawM.includes('cc')) friendlyMethod = 'Credit / Debit Card';
            else if (rawM.includes('transfer') || rawM.includes('bank') || rawM.includes('promptpay') || rawM.includes('qr') || rawM.includes('scan')) friendlyMethod = 'Bank Transfer / QR Scan';
            else friendlyMethod = p.method ? p.method.toUpperCase() : 'Settlement';

            cleanPayments.push({ date, method: friendlyMethod, amt });
        }
    });

    Object.values(groupedOta).forEach(item => {
        cleanPayments.unshift({
            date: item.date,
            method: item.method,
            amt: roundCurrency(item.amt, currencyCode)
        });
    });

    const guestFullName = `${booking.firstName || ''} ${booking.lastName || ''}`.trim() || 'Guest';

    const printHtml = `<!DOCTYPE html>
<html lang="en">
<head>
    <meta charset="UTF-8">
    <title>Invoice - ${escHtml(guestFullName)} (${escHtml(invoiceNumber)})</title>
    <style>
        * { box-sizing: border-box; margin: 0; padding: 0; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif; }
        body { background: #f8fafc; color: #1e293b; padding: 24px; font-size: 13px; line-height: 1.4; }
        .invoice-card { max-width: 800px; margin: 0 auto; background: #ffffff; padding: 40px; border-radius: 8px; box-shadow: 0 4px 6px -1px rgba(0,0,0,0.1); border: 1px solid #e2e8f0; }
        .header { display: flex; justify-content: space-between; align-items: flex-start; border-bottom: 2px solid #e2e8f0; padding-bottom: 20px; margin-bottom: 24px; }
        .logo-wrap { display: flex; align-items: center; gap: 14px; max-width: 500px; }
        .logo { height: 56px; max-width: 180px; object-fit: contain; }
        .prop-name { font-size: 20px; font-weight: 900; text-transform: uppercase; color: #0f172a; letter-spacing: 0.5px; }
        .prop-sub { font-size: 11px; font-weight: 700; color: #64748b; margin-top: 2px; }
        .prop-addr { font-size: 10px; color: #94a3b8; margin-top: 4px; max-width: 340px; }
        .inv-title-wrap { text-align: right; }
        .inv-title { font-size: 24px; font-weight: 900; text-transform: uppercase; color: #4338ca; letter-spacing: 1px; }
        .inv-badge { display: inline-block; padding: 3px 10px; border-radius: 4px; font-size: 10px; font-weight: 800; text-transform: uppercase; margin-top: 6px; }
        .badge-paid { background: #dcfce7; color: #15803d; border: 1px solid #86efac; }
        .badge-due { background: #fee2e2; color: #b91c1c; border: 1px solid #fca5a5; }
        .meta-grid { display: grid; grid-template-columns: 1fr 1fr; gap: 20px; margin-bottom: 24px; background: #f8fafc; padding: 16px; border-radius: 6px; border: 1px solid #edf2f7; }
        .meta-block h4 { font-size: 10px; font-weight: 800; text-transform: uppercase; color: #64748b; letter-spacing: 0.5px; margin-bottom: 6px; }
        .meta-block p { font-size: 12px; font-weight: 700; color: #0f172a; }
        .meta-block span { font-size: 11px; font-weight: 500; color: #475569; display: block; }
        table { width: 100%; border-collapse: collapse; margin-bottom: 24px; }
        th { background: #f1f5f9; text-align: left; padding: 10px 12px; font-size: 10px; font-weight: 800; text-transform: uppercase; letter-spacing: 0.5px; color: #475569; border-bottom: 1px solid #cbd5e1; }
        td { padding: 12px; border-bottom: 1px solid #f1f5f9; font-size: 12px; }
        .text-right { text-align: right; }
        .text-center { text-align: center; }
        .font-mono { font-variant-numeric: tabular-nums; }
        .font-bold { font-weight: 700; }
        .font-black { font-weight: 900; }
        .item-name { font-weight: 800; color: #0f172a; }
        .item-desc { font-size: 11px; color: #64748b; margin-top: 2px; }
        .totals-wrap { display: flex; justify-content: flex-end; margin-bottom: 24px; }
        .totals-table { width: 300px; }
        .totals-table tr td { padding: 6px 0; border: none; font-size: 12px; }
        .grand-total { font-size: 16px; font-weight: 900; color: #0f172a; border-top: 2px solid #e2e8f0 !important; padding-top: 8px !important; }
        .payments-section { border-top: 1px dashed #cbd5e1; padding-top: 16px; margin-bottom: 24px; }
        .section-title { font-size: 11px; font-weight: 800; text-transform: uppercase; color: #475569; margin-bottom: 10px; }
        .footer { text-align: center; border-top: 1px solid #e2e8f0; padding-top: 20px; font-size: 11px; color: #94a3b8; }
        .btn-print-bar { max-width: 800px; margin: 0 auto 16px; display: flex; justify-content: space-between; align-items: center; }
        .btn-print { background: #4338ca; color: #ffffff; padding: 10px 20px; font-size: 12px; font-weight: 800; text-transform: uppercase; border-radius: 6px; border: none; cursor: pointer; box-shadow: 0 2px 4px rgba(0,0,0,0.1); }
        .btn-print:hover { background: #3730a3; }
        @media print {
            body { background: #ffffff; padding: 0; }
            .invoice-card { box-shadow: none; border: none; padding: 0; }
            .btn-print-bar { display: none; }
        }
    </style>
</head>
<body>
    <div class="btn-print-bar">
        <span style="font-weight: 700; color: #64748b; font-size: 12px;">Invoice Ready</span>
        <button class="btn-print" onclick="window.print()">Print / Save PDF</button>
    </div>

    <div class="invoice-card">
        <div class="header">
            <div class="logo-wrap">
                <img src="${escHtml(activeLogoUrl)}" alt="${escHtml(propertyName)}" class="logo" onerror="this.src='${DEFAULT_WW_ICON}'">
                <div>
                    <h1 class="prop-name">${escHtml(propertyName)}</h1>
                    ${propertySubtitle ? `<p class="prop-sub">${escHtml(propertySubtitle)}</p>` : ''}
                    ${propertyAddress ? `<p class="prop-addr">${escHtml(propertyAddress)}</p>` : ''}
                    ${propertyContact ? `<p class="prop-addr">${escHtml(propertyContact)}</p>` : ''}
                </div>
            </div>
            <div class="inv-title-wrap">
                <h2 class="inv-title">INVOICE</h2>
                <p style="font-size: 11px; font-weight: 800; color: #475569; margin-top: 4px;"># ${escHtml(invoiceNumber)}</p>
                <p style="font-size: 11px; color: #94a3b8;">Issued: ${escHtml(issueDate)}</p>
                <span class="inv-badge ${balanceDue <= 0 ? 'badge-paid' : 'badge-due'}">
                    ${balanceDue <= 0 ? 'PAID IN FULL' : `BALANCE DUE: ${fmt(balanceDue)}`}
                </span>
            </div>
        </div>

        <div class="meta-grid">
            <div class="meta-block">
                <h4>Billed To (Guest)</h4>
                <p>${escHtml(guestFullName)}</p>
                ${booking.country ? `<span>Country: ${escHtml(booking.country)}</span>` : ''}
                ${booking.email ? `<span>Email: ${escHtml(booking.email)}</span>` : ''}
                ${booking.phone ? `<span>Phone: ${escHtml(booking.phone)}</span>` : ''}
            </div>
            <div class="meta-block">
                <h4>Stay & Booking Details</h4>
                <p>Dates: ${escHtml(booking.checkIn)} &rarr; ${escHtml(booking.checkOut)} (${nights} Night${nights > 1 ? 's' : ''})</p>
                <span>Unit(s): ${escHtml(roomListStr)}</span>
                <span>Category: ${escHtml(cleanCategory)}</span>
                <span>Ref: ${escHtml(booking.bookId || booking.id || 'Direct')} (${escHtml((booking.source || 'Direct').toUpperCase())})</span>
            </div>
        </div>

        <table>
            <thead>
                <tr>
                    <th style="width: 50%;">Description</th>
                    <th class="text-center" style="width: 15%;">Qty / Nts</th>
                    <th class="text-right" style="width: 15%;">Unit Price</th>
                    <th class="text-right" style="width: 20%;">Total</th>
                </tr>
            </thead>
            <tbody>
                <tr>
                    <td>
                        <div class="item-name">Accommodation Charges</div>
                        <div class="item-desc">${escHtml(cleanCategory)} • ${escHtml(roomListStr)} (${nights} night${nights > 1 ? 's' : ''})</div>
                    </td>
                    <td class="text-center font-bold">${nights}</td>
                    <td class="text-right font-mono">${fmt(accommodationTotal / nights)}</td>
                    <td class="text-right font-black font-mono">${fmt(accommodationTotal)}</td>
                </tr>
                ${extraCharges.map(c => `
                <tr>
                    <td>
                        <div class="item-name">${escHtml(c.desc)}</div>
                        <div class="item-desc">Add-on / Service • Date: ${escHtml(c.date || issueDate)}</div>
                    </td>
                    <td class="text-center font-bold">${c.qty}</td>
                    <td class="text-right font-mono">${fmt(c.unitPrice)}</td>
                    <td class="text-right font-black font-mono">${fmt(c.amt)}</td>
                </tr>
                `).join('')}
            </tbody>
        </table>

        <div class="totals-wrap">
            <table class="totals-table">
                ${totalExtra > 0 ? `
                <tr>
                    <td style="color: #64748b;">Accommodation:</td>
                    <td class="text-right font-mono font-bold">${fmt(accommodationTotal)}</td>
                </tr>
                <tr>
                    <td style="color: #64748b;">Add-ons / Services:</td>
                    <td class="text-right font-mono font-bold">${fmt(totalExtra)}</td>
                </tr>
                ` : `
                <tr>
                    <td style="color: #64748b;">Subtotal:</td>
                    <td class="text-right font-mono font-bold">${fmt(grandTotal)}</td>
                </tr>
                `}
                <tr class="grand-total">
                    <td>Total Amount:</td>
                    <td class="text-right font-mono">${fmt(grandTotal)}</td>
                </tr>
                <tr>
                    <td style="color: #15803d; font-weight: 700;">Total Payments:</td>
                    <td class="text-right font-mono font-bold" style="color: #15803d;">-${fmt(totalPaid)}</td>
                </tr>
                <tr style="border-top: 1px solid #e2e8f0; font-weight: 900;">
                    <td style="color: ${balanceDue > 0 ? '#b91c1c' : '#0f172a'};">Outstanding Due:</td>
                    <td class="text-right font-mono" style="color: ${balanceDue > 0 ? '#b91c1c' : '#0f172a'};">${fmt(balanceDue)}</td>
                </tr>
            </table>
        </div>

        ${cleanPayments.length > 0 ? `
        <div class="payments-section">
            <div class="section-title">Payments & Settlements</div>
            <table>
                <thead>
                    <tr>
                        <th>Payment Date</th>
                        <th>Method / Channel</th>
                        <th>Status</th>
                        <th class="text-right">Amount</th>
                    </tr>
                </thead>
                <tbody>
                    ${cleanPayments.map(p => `
                    <tr>
                        <td class="font-mono">${escHtml(p.date || issueDate)}</td>
                        <td style="font-weight: 700;">${escHtml(p.method)}</td>
                        <td><span style="color: #15803d; font-weight: 800; font-size: 10px; background: #dcfce7; padding: 2px 6px; border-radius: 4px;">SUCCESS</span></td>
                        <td class="text-right font-mono font-black" style="color: #15803d;">${fmt(p.amt || 0)}</td>
                    </tr>
                    `).join('')}
                </tbody>
            </table>
        </div>
        ` : ''}

        <div class="footer">
            <p style="font-weight: 700; color: #475569; margin-bottom: 4px;">Thank you for staying at ${escHtml(propertyName)}!</p>
            ${propertyContact ? `<p>${escHtml(propertyContact)}</p>` : ''}
        </div>
    </div>

    <script>
        window.onload = function() {
            setTimeout(function() { window.print(); }, 500);
        };
    <\/script>
</body>
</html>`;

    const printWin = window.open('', '_blank');
    if (printWin) {
        printWin.document.open();
        printWin.document.write(printHtml);
        printWin.document.close();
    } else {
        if (window.customAlert) {
            window.customAlert("Pop-up Blocked", "Please allow pop-ups for this website to print/export invoices.");
        } else if (window.showAlert) {
            window.showAlert("Pop-up blocked. Please allow pop-ups for this website to print/export invoices.");
        }
    }
};

// --------------------------------------------------------------------------
// 2. GLOBAL WINDOW EXPORTS
// --------------------------------------------------------------------------

window.generateGuestInvoice = generateGuestInvoice;

// ==========================================================================
// pms/pms-folio-ledger.js - Financial Balance, Payments, Add-ons & Extensions
// Wild & Wandering Property Management System
// ==========================================================================

import { parseYMD, getLocalYMD, getNearestEvent } from '../core/dates.js';
import { roundCurrency, formatCurrency, getCurrencySymbol } from '../core/money.js';
import { toCanonicalPropId, resolveRoomCategory, resolveHotelRoom, getRoomDisplayName } from '../core/properties.js';
import { isOccupyingBooking, isCalendarRowBooking, findRoomCollisions } from '../core/occupancy.js';
import { getCmStayQuote } from '../cm/cm-ripple.js';
import { functions } from '../core/config.js';
import { customAlert, showToast } from '../core/ui-dialogs.js';
import { httpsCallable } from 'https://www.gstatic.com/firebasejs/11.6.1/firebase-functions.js';

// --- DOM Selector Helpers ---
const $ = id => document.getElementById(id);
const $$ = s => document.querySelectorAll(s);

// --------------------------------------------------------------------------
// 1. FINANCIAL CALCULATIONS, NET OVERRIDE & CREDIT CARD STATUS
// --------------------------------------------------------------------------

export const toggleBadCC = () => {
    const b = $('bad-cc-box');
    if (!b) return;
    if (b.dataset.bad === 'true') {
        b.dataset.bad = 'false';
        b.innerHTML = '';
        b.classList.replace('bg-red-500', 'border-slate-300');
        b.classList.remove('border-red-600');
    } else {
        b.dataset.bad = 'true';
        b.innerHTML = '<span class="text-white text-[10px] font-black leading-none">✕</span>';
        b.classList.replace('border-slate-300', 'bg-red-500');
        b.classList.add('border-red-600');
    }
};

export const calcFinancials = () => {
    const tot = Number($('total-price')?.value) || 0;
    let pd = 0, cD = 0;
    const configuredMethods = Array.isArray(window.paymentMethods) ? window.paymentMethods : [];
    const commSet = new Set(
        configuredMethods.filter(pm => pm.type === 'commission').map(pm => String(pm.key).toLowerCase())
    );

    $$('.payment-row').forEach(r => {
        const a = Number(r.querySelector('.pay-amt')?.value) || 0;
        const m = String(r.querySelector('.pay-method')?.value || '').toLowerCase();
        pd += a;
        if (m.endsWith('-kp') || m === 'cc-fee' || commSet.has(m)) {
            cD += a;
        }
    });

    const due = roundCurrency(tot - pd);
    const dC = $('display-due');
    const tC = $('total-price')?.parentElement;
    const pax = parseInt($('pax-count')?.value, 10) || 1;

    if (dC) dC.innerText = `฿${due.toFixed(2)}`;
    const dispPaid = $('display-paid');
    if (dispPaid) dispPaid.innerText = `฿${pd.toFixed(2)}`;

    if (pax > 1) {
        if (dC) {
            dC.title = `Split: ฿${(due / pax).toFixed(2)} each`;
            dC.classList.add('cursor-help', 'border-b-2', 'border-dashed', 'border-red-300');
        }
        if (tC) {
            tC.title = `Split: ฿${(tot / pax).toFixed(2)} each`;
            tC.classList.add('cursor-help', 'border-b-2', 'border-dashed', 'border-slate-300');
        }
    } else {
        if (dC) {
            dC.title = '';
            dC.classList.remove('cursor-help', 'border-b-2', 'border-dashed', 'border-red-300');
        }
        if (tC) {
            tC.title = '';
            tC.classList.remove('cursor-help', 'border-b-2', 'border-dashed', 'border-slate-300');
        }
    }

    const nEl = $('net-price');
    if (nEl && nEl.dataset.override !== 'true') {
        nEl.value = (cD > 0 ? tot - cD : tot).toFixed(2);
    }
};

export const overrideNet = () => {
    const nEl = $('net-price');
    if (nEl) nEl.dataset.override = 'true';
};

// --------------------------------------------------------------------------
// 2. PAYMENT TRANSACTION ROW CONTROLLERS
// --------------------------------------------------------------------------

let pCount = 0;

function getPaymentMethodOptions(selectedMethod) {
    const configured = Array.isArray(window.paymentMethods) && window.paymentMethods.length > 0
        ? window.paymentMethods.map(pm => ({ key: String(pm.key), label: pm.label || String(pm.key).toUpperCase() }))
        : [
            { key: 'cash', label: 'Cash' },
            { key: 'scan', label: 'PromptPay / QR Scan' },
            { key: 'transfer', label: 'Bank Transfer' },
            { key: 'card', label: 'Credit Card (POS)' },
            { key: 'card-kp', label: 'Credit Card Fee' },
            { key: 'bdc-pay', label: 'Booking.com Payout' },
            { key: 'bdc-kp', label: 'Booking.com Commission' },
            { key: 'hwl-pay', label: 'Hostelworld Payout' },
            { key: 'hwl-kp', label: 'Hostelworld Commission' },
            { key: 'ago-pay', label: 'Agoda Payout' },
            { key: 'ago-kp', label: 'Agoda Commission' },
            { key: 'abb-pay', label: 'Airbnb Payout' },
            { key: 'abb-kp', label: 'Airbnb Commission' },
            { key: 'exp-pay', label: 'Expedia Payout' },
            { key: 'exp-kp', label: 'Expedia Commission' },
            { key: 'trp-pay', label: 'Trip.com Payout' },
            { key: 'trp-kp', label: 'Trip.com Commission' }
        ];

    const rawSel = String(selectedMethod || 'cash');
    const hasMatch = configured.some(opt => opt.key.toLowerCase() === rawSel.toLowerCase());
    if (rawSel && !hasMatch) {
        configured.push({ key: rawSel, label: rawSel.replace(/-/g, ' ').toUpperCase() });
    }
    return configured;
}

export const addPaymentRow = (d = '', a = '', m = 'cash', loc = false) => {
    const id = `pay-${pCount++}`;
    const div = document.createElement('div');
    div.className = `payment-row flex gap-1 items-center bg-white p-1 rounded border border-slate-200 transition-opacity ${loc ? 'opacity-70' : ''}`;
    div.id = id;

    if (!d) d = getLocalYMD(new Date());

    if (a === '') {
        const currentTot = Number($('total-price')?.value) || 0;
        const currentPaid = Array.from($$('.payment-row')).reduce((s, r) => s + (Number(r.querySelector('.pay-amt')?.value) || 0), 0);
        const due = currentTot - currentPaid;
        if (due > 0) a = roundCurrency(due);
    }

    const rawMethod = String(m || 'cash');
    const optionsList = getPaymentMethodOptions(rawMethod);

    div.innerHTML = `<input type="date" class="pay-date w-24 text-xs !p-1" value="${d}" ${loc ? 'disabled' : ''}><input type="number" class="pay-amt w-16 text-xs !p-1 font-black" value="${a}" placeholder="0" oninput="window.calcFinancials()" ${loc ? 'disabled' : ''}><select class="pay-method flex-1 text-xs !p-1 uppercase" onchange="window.calcFinancials()" ${loc ? 'disabled' : ''}>${optionsList.map(opt => `<option value="${opt.key}" ${opt.key.toLowerCase() === rawMethod.toLowerCase() ? 'selected' : ''}>${opt.label}</option>`).join('')}</select>${loc ? `<button type="button" onclick="window.unlockPayment('${id}')" class="p-1 text-slate-400 hover:text-blue-600 bg-slate-50 hover:bg-blue-50 rounded flex-shrink-0 border border-slate-200 cursor-pointer" title="Edit Payment"><i data-lucide="edit" size="12"></i></button>` : `<button type="button" onclick="window.removePaymentRow('${id}')" class="p-1 text-red-500 hover:text-red-700 bg-red-50 hover:bg-red-100 rounded flex-shrink-0 border border-red-200 cursor-pointer" title="Delete Payment"><i data-lucide="trash-2" size="12"></i></button>`}`;

    const pList = $('payments-list');
    if (pList) pList.appendChild(div);
    calcFinancials();
    if (window.lucide) window.lucide.createIcons();
};

export const unlockPayment = id => {
    const r = $(id);
    if (!r) return;
    r.classList.remove('opacity-70');
    r.querySelectorAll('input, select').forEach(el => el.disabled = false);
    r.lastElementChild.outerHTML = `<button type="button" onclick="window.removePaymentRow('${id}')" class="p-1 text-red-500 hover:text-red-700 bg-red-50 hover:bg-red-100 rounded flex-shrink-0 border border-red-200 cursor-pointer" title="Delete Payment"><i data-lucide="trash-2" size="12"></i></button>`;
    if (window.lucide) window.lucide.createIcons();
};

export const removePaymentRow = id => {
    if (window.customAlert) {
        window.customAlert("Delete Payment", "Delete this payment entry?", true, () => {
            const el = $(id);
            if (el) el.remove();
            calcFinancials();
        });
    } else {
        const el = $(id);
        if (el) el.remove();
        calcFinancials();
    }
};

// --------------------------------------------------------------------------
// 3. DYNAMIC FOLIO ADD-ONS & EXTRA CHARGES
// --------------------------------------------------------------------------

export const openChargeModal = () => {
    const dEl = $('charge-desc');
    const aEl = $('charge-amount');
    const dtEl = $('charge-date');
    if (dEl) dEl.value = '';
    if (aEl) aEl.value = '';
    if (dtEl) dtEl.value = $('check-in')?.value || getLocalYMD(new Date());

    const curSym = getCurrencySymbol(getActiveCurrency());
    const presetsWrap = $('charge-presets-container') || $('charge-modal')?.querySelector('.preset-pill')?.parentElement;
    if (presetsWrap) {
        const propAddons = (window.currentPropertyConfig && Array.isArray(window.currentPropertyConfig.addons) && window.currentPropertyConfig.addons.length > 0)
            ? window.currentPropertyConfig.addons
            : [
                { name: 'Ferry Ticket', price: 400 },
                { name: 'Van Transfer', price: 300 },
                { name: 'Drink Package', price: 350 },
                { name: 'Tour Package', price: 1200 },
                { name: 'Laundry', price: 100 },
                { name: 'Late Checkout', price: 300 },
                { name: 'Scooter Rental', price: 250 }
            ];

        presetsWrap.innerHTML = '';
        propAddons.forEach(a => {
            const pill = document.createElement('span');
            pill.className = 'preset-pill';
            const nameStr = String(a?.name || '').trim();
            const priceVal = Number(a?.price) || 0;
            pill.textContent = `${nameStr} ${curSym}${priceVal}`;
            pill.onclick = () => applyChargePreset(nameStr, priceVal);
            presetsWrap.appendChild(pill);
        });
    }

    const m = $('charge-modal');
    if (m) {
        m.classList.add('active');
        m.style.display = 'flex';
    }
    setTimeout(() => $('charge-desc')?.focus(), 50);
    if (window.lucide) window.lucide.createIcons();
};

export const applyChargePreset = (desc, amt) => {
    const dEl = $('charge-desc');
    const aEl = $('charge-amount');
    if (dEl) dEl.value = desc;
    if (aEl) {
        aEl.value = amt;
        aEl.focus();
    }
};

export const confirmAddCharge = () => {
    const desc = $('charge-desc')?.value.trim();
    const amt = parseFloat($('charge-amount')?.value);
    const date = $('charge-date')?.value || getLocalYMD(new Date());

    if (!desc) return window.customAlert ? window.customAlert("Missing Info", "Please enter a description for the charge.") : null;
    if (isNaN(amt) || amt <= 0) return window.customAlert ? window.customAlert("Invalid Amount", "Please enter a valid charge amount.") : null;

    const currency = getActiveCurrency();
    const chargeObj = {
        id: 'chg_' + Math.random().toString(36).substr(2, 9),
        desc: desc.toUpperCase(),
        amt: roundCurrency(amt, currency),
        date
    };

    if (!Array.isArray(window.activeExtraCharges)) window.activeExtraCharges = [];
    window.activeExtraCharges.push(chargeObj);

    const curTot = Number($('total-price')?.value) || 0;
    const totEl = $('total-price');
    if (totEl) totEl.value = roundCurrency(curTot + chargeObj.amt, currency).toFixed(2);

    renderExtraCharges();
    calcFinancials();
    if (window.closeModal) window.closeModal('charge-modal');
};

export const removeCharge = chargeId => {
    if (!Array.isArray(window.activeExtraCharges)) return;
    const idx = window.activeExtraCharges.findIndex(c => c.id === chargeId);
    if (idx > -1) {
        const removed = window.activeExtraCharges.splice(idx, 1)[0];
        const removedAmt = Number(removed.amt ?? removed.amount ?? removed.price ?? 0) || 0;
        const curTot = Number($('total-price')?.value) || 0;
        const totEl = $('total-price');
        if (totEl) totEl.value = Math.max(0, roundCurrency(curTot - removedAmt, getActiveCurrency())).toFixed(2);
        renderExtraCharges();
        calcFinancials();
    }
};

const escChargeHtml = s => String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');

export const renderExtraCharges = () => {
    const wrapper = $('extra-charges-wrapper');
    const list = $('extra-charges-list');
    const totalEl = $('extra-charges-total');
    if (!wrapper || !list) return;

    const currency = getActiveCurrency();
    const curSym = getCurrencySymbol(currency);
    const charges = window.activeExtraCharges || [];
    if (charges.length === 0) {
        wrapper.classList.add('hidden');
        list.innerHTML = '';
        if (totalEl) totalEl.innerText = `+${curSym}0`;
        return;
    }

    wrapper.classList.remove('hidden');
    let sum = 0;
    list.innerHTML = charges.map((c, idx) => {
        const amt = Number(c.amt ?? c.amount ?? c.total_price ?? c.total ?? c.price ?? 0) || 0;
        const desc = String(c.desc || c.description || c.name || c.title || 'SERVICE').trim();
        const qty = parseFloat(c.qty ?? c.quantity ?? 1);
        const qtyTag = Number.isFinite(qty) && qty > 1 ? ` ×${qty}` : '';
        const chgId = c.id || `chg_${idx}`;
        sum += amt;
        return `
            <div class="flex items-center justify-between bg-white px-2 py-1 rounded border border-amber-200 text-xs">
                <div class="flex items-center gap-1.5 truncate">
                    <span class="font-black text-slate-700 uppercase">${escChargeHtml(desc)}${qtyTag}</span>
                    <span class="text-[9px] font-bold text-slate-400">(${escChargeHtml(c.date ? String(c.date).substr(5) : '')})</span>
                </div>
                <div class="flex items-center gap-2 shrink-0">
                    <span class="font-black text-amber-700">+${curSym}${formatCurrency(amt, currency, false)}</span>
                    <button type="button" onclick="window.removeCharge('${escChargeHtml(chgId)}')" class="p-0.5 text-red-400 hover:text-red-600 rounded cursor-pointer" title="Delete Charge">
                        <i data-lucide="trash-2" size="12"></i>
                    </button>
                </div>
            </div>
        `;
    }).join('');

    if (totalEl) totalEl.innerText = `+${curSym}${formatCurrency(sum, currency, false)}`;
    if (window.lucide) window.lucide.createIcons();
};

// --------------------------------------------------------------------------
// 4. STAY EXTENSIONS (DYNAMIC PRE-EVENT + EVENT RATE SPLIT ENGINE)
// --------------------------------------------------------------------------

// --- Check if Date Range [startStr, endStr) Includes an Event Peak Day ---
function rangeHasEventPeak(startStr, endStr) {
    const sMs = parseYMD(startStr);
    const eMs = parseYMD(endStr);
    if (!sMs || !eMs || eMs <= sMs) return false;
    for (let t = sMs; t < eMs; t += 86400000) {
        if (getNearestEvent(t) === 0) return true;
    }
    return false;
}

// --- Resolve Room Categories for Current Booking Units ---
function resolveExtensionCategories() {
    const hotelRooms = window.hotelRooms || [];
    const allRoomTypes = window.roomTypes || [];
    const assignedRooms = Array.from($$('.assigned-room-select')).map(sel => sel.value.trim()).filter(Boolean);

    if (assignedRooms.length > 0) {
        return assignedRooms.map(rid => {
            const hr = resolveHotelRoom(rid, hotelRooms);
            const rawCat = hr?.category || hr?.type || $('booked-type')?.value || '';
            return resolveRoomCategory(rawCat, allRoomTypes) || rawCat || allRoomTypes[0] || '';
        }).filter(Boolean);
    }

    const bookedRaw = $('booked-type')?.value || '';
    const cleanBooked = bookedRaw.includes('(') ? bookedRaw.split('(')[0].trim() : bookedRaw.trim();
    const matchedCat = resolveRoomCategory(cleanBooked, allRoomTypes)
        || allRoomTypes.find(rt => cleanBooked && (rt.toLowerCase().includes(cleanBooked.toLowerCase()) || cleanBooked.toLowerCase().includes(rt.toLowerCase())))
        || allRoomTypes[0]
        || '';

    if (!matchedCat) return [];

    const sampleRoom = hotelRooms.find(r => (r.category || r.type) === matchedCat && !r.inactive);
    const isDorm = sampleRoom && !sampleRoom.isPrivate && (sampleRoom.isDorm === true || (sampleRoom.rule && sampleRoom.rule !== 'private') || matchedCat.toLowerCase().includes('dorm'));
    const unitCount = isDorm ? (parseInt($('pax-count')?.value, 10) || 1) : 1;

    return Array(unitCount).fill(matchedCat);
}

// --- Auto-Calculate Extension Price Across Any Length Stay ---
export const calcExtension = () => {
    const cI = $('check-in')?.value;
    const cO = $('check-out')?.value;
    const days = Math.max(1, parseInt($('ext-days')?.value, 10) || 1);

    const avgEl = $('ext-avg-rate');
    const prEl = $('ext-price');
    const bdcBtn = $('btn-check-bdc');
    if (bdcBtn) bdcBtn.classList.add('hidden');

    if (!cI || !cO) return;

    const inMs = parseYMD(cI);
    const outMs = parseYMD(cO);
    const origNights = Math.max(1, Math.round((outMs - inMs) / 86400000));
    const newOutStr = new Date(outMs + (days * 86400000)).toISOString().split('T')[0];
    const totalStayNights = origNights + days;

    const extraTotal = (window.activeExtraCharges || []).reduce((sum, c) => sum + (Number(c.amt || c.amount) || 0), 0);
    const existingRoomTotal = Math.max(0, (Number($('total-price')?.value) || 0) - extraTotal);

    const origHasPeak = rangeHasEventPeak(cI, cO);
    const newHasPeak = rangeHasEventPeak(cI, newOutStr);

    const unitCategories = resolveExtensionCategories();
    let extTotal = 0;
    let allFound = unitCategories.length > 0;

    unitCategories.forEach(cat => {
        if (!newHasPeak) {
            const dirQuote = getCmStayQuote({ checkIn: cO, nights: days, roomCategory: cat, planType: 'DIR_NON_REF' });
            if (dirQuote.complete && dirQuote.total !== null) extTotal += dirQuote.total;
            else allFound = false;
        } else if (origHasPeak) {
            const evtExtQuote = getCmStayQuote({ checkIn: cO, nights: days, roomCategory: cat, planType: 'DEF_EVT_NON_REF' });
            if (evtExtQuote.complete && evtExtQuote.total !== null) extTotal += evtExtQuote.total;
            else allFound = false;
        } else {
            const fullEvtQuote = getCmStayQuote({ checkIn: cI, nights: totalStayNights, roomCategory: cat, planType: 'DEF_EVT_NON_REF' });
            if (fullEvtQuote.complete && fullEvtQuote.total !== null) extTotal += fullEvtQuote.total;
            else allFound = false;
        }
    });

    let finalExtPrice = 0;
    if (allFound) {
        if (newHasPeak && !origHasPeak) {
            finalExtPrice = Math.max(0, roundCurrency(extTotal - existingRoomTotal));
        } else {
            finalExtPrice = roundCurrency(extTotal);
        }
    } else {
        const avgFallback = existingRoomTotal / origNights;
        finalExtPrice = roundCurrency(avgFallback * days);
    }

    const avgDaily = roundCurrency(finalExtPrice / days);

    if (avgEl) {
        avgEl.value = Math.round(avgDaily);
        avgEl.classList.toggle('text-pink-700', newHasPeak);
        avgEl.classList.toggle('bg-pink-50', newHasPeak);
    }
    if (prEl) {
        prEl.value = Math.round(finalExtPrice);
        prEl.placeholder = '';
    }
};

export const confirmExtension = async () => {
    const cI = $('check-in')?.value;
    const cO = $('check-out')?.value;
    if (!cO) return window.customAlert ? window.customAlert("Missing Date", "Please set a check-out date first.") : null;
    const aP = $('ext-price')?.value;
    if (aP === '') return window.customAlert ? window.customAlert("Missing Price", "Please enter the Extension Price first.") : null;
    const days = parseInt($('ext-days')?.value, 10) || 1;
    const d = new Date(cO + "T12:00:00Z");
    d.setUTCDate(d.getUTCDate() + days);
    const nCo = d.toISOString().split('T')[0];

    const cId = $('guest-id')?.value || null;
    const curStat = $('guest-status-hidden')?.value || 'future';
    const assignedRooms = Array.from($$('.assigned-room-select') || []).map(sel => sel.value).filter(Boolean);
    if (assignedRooms.length > 0 && isCalendarRowBooking(curStat, true)) {
        const curProp = toCanonicalPropId(window.currentPropertyId || window.getCurrentPropertyId?.() || '');
        const checkStart = cO;
        const collisions = findRoomCollisions({
            bookingId: cId,
            propertyId: curProp,
            checkIn: checkStart,
            checkOut: nCo,
            roomIds: assignedRooms,
            includeCheckedOut: true,
            bookings: window.staff || [],
            hotelRooms: window.hotelRooms || []
        });
        if (collisions.length > 0) {
            const first = collisions[0];
            return customAlert(
                "Room Occupied — Cannot Extend",
                `Room ${first.roomDisplay} is already booked by ${first.conflictGuest} (${first.conflictingBooking.checkIn} → ${first.conflictingBooking.checkOut}) during the extended nights (${checkStart} → ${nCo}).\n\nUse Split or Swap (↔) to move one of the stays first.`
            );
        }
    }

    $('check-out').value = nCo;
    const totEl = $('total-price');
    if (totEl) totEl.value = ((Number(totEl.value) || 0) + Number(aP)).toFixed(2);

    const extBtn = $('ext-btn');
    if (extBtn) {
        extBtn.dataset.state = 1;
        extBtn.innerText = 'EXTENDED';
        extBtn.className = 'flex-1 unselectable multi-state-btn px-1 py-1.5 rounded text-[10px] font-black uppercase border bg-blue-100 text-blue-700 border-blue-400';
    }

    const todayStr = new Date().toLocaleDateString('en-GB').slice(0, 5);
    const extMsg = `\n[EXTENDED on ${todayStr}] Added ${days} day(s). Added ฿${aP} to total.`;
    const notesEl = $('guest-notes');
    if (notesEl) notesEl.value = (notesEl.value + extMsg).trim();

    if (window.updateNightsDisplay) window.updateNightsDisplay();
    if (window.updateAvailableRooms) window.updateAvailableRooms();
    calcFinancials();
    calcExtension();
    if (window.customAlert) window.customAlert("Extension Applied", `Booking extended by ${days} day(s).\n\nCheckout is now ${nCo}.\nAdded ฿${aP} to Total Price.`);
};

// --------------------------------------------------------------------------
// 5. STRIPE CARD VAULT, PRE-AUTHORIZATION HOLDS & OFF-SESSION CHARGES
// --------------------------------------------------------------------------

let pmsStripeInstance = null;
let pmsStripePk = '';
let pmsCardElement = null;
let pendingStripeSetup = null;
let activeStripeModalMode = null;

function setBadCcBoxState(isBad) {
    const bcc = $('bad-cc-box');
    if (!bcc) return;
    bcc.dataset.bad = isBad ? 'true' : 'false';
    bcc.innerHTML = isBad ? '<span class="text-white text-[10px] font-black">X</span>' : '';
    bcc.className = `w-3.5 h-3.5 border-2 border-slate-300 rounded mt-0.5 flex items-center justify-center ${isBad ? 'bg-red-500 border-red-600' : ''}`;
}

function getActiveCurrency() {
    return String(window.currentPropertyConfig?.currency || 'THB').toUpperCase();
}

export const renderStripeCardPanel = (state = window.activeBookingStripeState) => {
    const panel = $('stripe-card-panel');
    const statusEl = $('stripe-card-status');
    const holdBanner = $('stripe-hold-banner');
    const holdInfo = $('stripe-hold-info');
    const holdBtn = $('btn-stripe-hold');
    const chargeBtn = $('btn-stripe-charge');
    const saveBtn = $('btn-stripe-save');
    if (!panel || !statusEl) return;

    if (!state || !state.id) {
        panel.classList.add('hidden');
        return;
    }
    panel.classList.remove('hidden');
    statusEl.innerHTML = '';

    const hasVaultCard = Boolean(state.stripeCustomerId && state.stripePaymentMethodId);
    const card = state.stripeCard;

    if (hasVaultCard) {
        const badge = document.createElement('span');
        badge.className = 'px-1.5 py-0.5 rounded bg-emerald-50 border border-emerald-300 text-emerald-800 uppercase truncate';
        const brand = String(card?.brand || 'CARD').toUpperCase();
        const last4 = card?.last4 ? `•••• ${card.last4}` : 'SAVED';
        const exp = (card?.expMonth && card?.expYear) ? ` (${String(card.expMonth).padStart(2, '0')}/${String(card.expYear).slice(-2)})` : '';
        badge.textContent = `🔒 ${brand} ${last4}${exp}`;
        statusEl.appendChild(badge);
        if (holdBtn) holdBtn.classList.remove('hidden');
        if (chargeBtn) chargeBtn.classList.remove('hidden');
        if (saveBtn) saveBtn.textContent = 'Replace';
    } else if (state.otaCardMeta?.last4) {
        const badge = document.createElement('span');
        badge.className = 'px-1.5 py-0.5 rounded bg-amber-50 border border-amber-300 text-amber-800 uppercase truncate';
        const brand = String(state.otaCardMeta.brand || 'OTA CARD').toUpperCase();
        const vcc = state.otaCardMeta.isVirtual ? ' (VCC)' : '';
        badge.textContent = `OTA ${brand} •••• ${state.otaCardMeta.last4}${vcc} (Not tokenized)`;
        statusEl.appendChild(badge);
        if (holdBtn) holdBtn.classList.add('hidden');
        if (chargeBtn) chargeBtn.classList.add('hidden');
        if (saveBtn) saveBtn.textContent = '+ Card';
    } else {
        const txt = document.createElement('span');
        txt.className = 'text-slate-400 uppercase';
        txt.textContent = 'No Saved Card in Stripe';
        statusEl.appendChild(txt);
        if (holdBtn) holdBtn.classList.add('hidden');
        if (chargeBtn) chargeBtn.classList.add('hidden');
        if (saveBtn) saveBtn.textContent = '+ Card';
    }

    const hold = state.stripeActiveHold;
    if (holdBanner && holdInfo) {
        if (hold && hold.paymentIntentId) {
            holdInfo.textContent = `ACTIVE HOLD: ${formatCurrency(hold.amount, hold.currency || getActiveCurrency(), true)}`;
            holdBanner.classList.remove('hidden');
        } else {
            holdBanner.classList.add('hidden');
            holdInfo.textContent = '';
        }
    }

    if (window.lucide) window.lucide.createIcons();
};

export const copyCardGuaranteeLink = async () => {
    const state = window.activeBookingStripeState;
    const bookingId = state?.id || $('guest-id')?.value?.trim();
    if (!bookingId) {
        return customAlert('Save Booking First', 'Please save this booking before generating a guest card link.');
    }

    try {
        let token = state?.stripeGuaranteeToken || '';
        if (!token) {
            const ensureFn = httpsCallable(functions, 'ensureBookingGuaranteeLink');
            const res = await ensureFn({ bookingId });
            token = res.data?.token || '';
            if (state) state.stripeGuaranteeToken = token;
        }
        if (!token) throw new Error('Could not generate card guarantee token.');

        const url = new URL('book.html', window.location.href);
        url.searchParams.set('guarantee', bookingId);
        url.searchParams.set('t', token);
        const linkStr = url.toString();

        try {
            await navigator.clipboard.writeText(linkStr);
            showToast('Card Link Copied', 'Send to guest to securely save their card in Stripe (no charge today).');
        } catch (clipErr) {
            customAlert('Guest Stripe Card Link', linkStr);
        }
    } catch (err) {
        customAlert('Link Error', err?.message || 'Could not create guest card link.');
    }
};

export const openStripeCardModal = async (mode = 'save') => {
    const state = window.activeBookingStripeState;
    const bookingId = state?.id || $('guest-id')?.value?.trim();
    if (!bookingId) {
        return customAlert('Save Booking First', 'Please save this reservation before attaching or charging a card.');
    }

    activeStripeModalMode = mode;
    const titleEl = $('stripe-modal-title');
    const saveSec = $('stripe-save-section');
    const amtSec = $('stripe-amount-section');
    const errEl = $('stripe-pms-error');
    const confirmBtn = $('stripe-pms-confirm-btn');
    if (errEl) { errEl.classList.add('hidden'); errEl.textContent = ''; }

    const tot = Number($('total-price')?.value) || 0;
    let paid = 0;
    $$('.payment-row').forEach(r => { paid += Number(r.querySelector('.pay-amt')?.value) || 0; });
    const due = Math.max(0, roundCurrency(tot - paid, getActiveCurrency()));

    if (mode === 'save') {
        if (titleEl) titleEl.textContent = state?.stripePaymentMethodId ? 'Replace Saved Stripe Card' : 'Save Card to Stripe Vault';
        if (saveSec) saveSec.classList.remove('hidden');
        if (amtSec) amtSec.classList.add('hidden');
        if (confirmBtn) {
            confirmBtn.textContent = 'Save Card';
            confirmBtn.className = 'btn-modal bg-indigo-600 hover:bg-indigo-700 text-white text-xs !py-1 !px-4 shadow-sm cursor-pointer';
            confirmBtn.disabled = true;
        }
        const holderInput = $('stripe-pms-holder');
        if (holderInput) {
            holderInput.value = `${$('first-name')?.value || ''} ${$('last-name')?.value || ''}`.trim();
        }
    } else {
        if (saveSec) saveSec.classList.add('hidden');
        if (amtSec) amtSec.classList.remove('hidden');

        const cardInfoEl = $('stripe-amount-card-info');
        if (cardInfoEl) {
            const c = state?.stripeCard || {};
            const cardTxt = c.last4 ? `${String(c.brand || 'CARD').toUpperCase()} •••• ${c.last4}` : 'Saved Stripe Card';
            cardInfoEl.textContent = `Card on File: ${cardTxt}`;
        }

        const sym = getCurrencySymbol(getActiveCurrency());
        const lblEl = $('stripe-amount-label');
        const amtInput = $('stripe-action-amount');
        const descInput = $('stripe-action-desc');
        if (mode === 'hold') {
            if (titleEl) titleEl.textContent = 'Pre-Authorize Hold (Manual Capture)';
            if (lblEl) lblEl.textContent = `Hold Amount (${sym})`;
            if (amtInput) amtInput.value = due > 0 ? due : '';
            if (descInput) descInput.value = `Pre-auth hold ${state?.bookId || bookingId}`;
            if (confirmBtn) {
                confirmBtn.textContent = 'Place Hold';
                confirmBtn.className = 'btn-modal bg-amber-600 hover:bg-amber-700 text-white text-xs !py-1 !px-4 shadow-sm cursor-pointer';
                confirmBtn.disabled = false;
            }
        } else if (mode === 'capture') {
            const holdAmt = Number(state?.stripeActiveHold?.amount) || due;
            if (titleEl) titleEl.textContent = 'Capture Pre-Auth Hold';
            if (lblEl) lblEl.textContent = `Capture Amount (${sym})`;
            if (amtInput) amtInput.value = holdAmt > 0 ? holdAmt : '';
            if (descInput) descInput.value = `Capture hold ${state?.bookId || bookingId}`;
            if (confirmBtn) {
                confirmBtn.textContent = 'Capture Funds';
                confirmBtn.className = 'btn-modal bg-emerald-600 hover:bg-emerald-700 text-white text-xs !py-1 !px-4 shadow-sm cursor-pointer';
                confirmBtn.disabled = false;
            }
        } else {
            if (titleEl) titleEl.textContent = 'Charge Saved Stripe Card';
            if (lblEl) lblEl.textContent = `Charge Amount (${sym})`;
            if (amtInput) amtInput.value = due > 0 ? due : '';
            if (descInput) descInput.value = `Folio payment ${state?.bookId || bookingId}`;
            if (confirmBtn) {
                confirmBtn.textContent = 'Charge Now';
                confirmBtn.className = 'btn-modal bg-emerald-600 hover:bg-emerald-700 text-white text-xs !py-1 !px-4 shadow-sm cursor-pointer';
                confirmBtn.disabled = false;
            }
        }
    }

    const modal = $('stripe-card-modal');
    if (modal) {
        modal.classList.add('active');
        modal.style.display = 'flex';
    }

    if (mode === 'save') {
        try {
            pendingStripeSetup = null;
            const createIntentFn = httpsCallable(functions, 'createBookingSetupIntent');
            const res = await createIntentFn({ bookingId });
            const pk = res.data?.publishableKey || window.currentPropertyConfig?.stripePublishableKey || '';
            if (!pk) throw new Error('Set the Stripe Publishable Key in Setup Wizard -> Step 1 first.');
            if (!window.Stripe) throw new Error('Stripe.js failed to load.');

            pendingStripeSetup = res.data;
            if (!pmsStripeInstance || pmsStripePk !== pk) {
                pmsStripeInstance = window.Stripe(pk);
                pmsStripePk = pk;
                pmsCardElement = null;
            }
            const mountTarget = $('stripe-pms-card-element');
            if (mountTarget) {
                if (pmsCardElement) {
                    try { pmsCardElement.unmount(); } catch (e) {}
                }
                const elements = pmsStripeInstance.elements();
                pmsCardElement = elements.create('card', {
                    hidePostalCode: true,
                    style: {
                        base: { color: '#0f172a', fontSize: '13px', '::placeholder': { color: '#94a3b8' } },
                        invalid: { color: '#e11d48', iconColor: '#e11d48' }
                    }
                });
                pmsCardElement.mount(mountTarget);
                pmsCardElement.on('change', ev => {
                    if (errEl) {
                        if (ev.error) { errEl.textContent = ev.error.message; errEl.classList.remove('hidden'); }
                        else { errEl.textContent = ''; errEl.classList.add('hidden'); }
                    }
                });
            }
            if (confirmBtn) confirmBtn.disabled = false;
        } catch (err) {
            if (errEl) {
                errEl.textContent = err?.message || 'Failed to initialize Stripe form.';
                errEl.classList.remove('hidden');
            }
        }
    }
};

export const confirmStripeCardAction = async () => {
    const state = window.activeBookingStripeState;
    const bookingId = state?.id || $('guest-id')?.value?.trim();
    if (!bookingId) return;

    const errEl = $('stripe-pms-error');
    const confirmBtn = $('stripe-pms-confirm-btn');
    if (errEl) { errEl.classList.add('hidden'); errEl.textContent = ''; }
    if (confirmBtn) { confirmBtn.disabled = true; confirmBtn.textContent = 'Processing...'; }

    try {
        if (activeStripeModalMode === 'save') {
            if (!pmsStripeInstance || !pmsCardElement || !pendingStripeSetup?.clientSecret) {
                throw new Error('Stripe card form is not ready yet.');
            }
            const holderName = $('stripe-pms-holder')?.value.trim() || `${$('first-name')?.value || ''} ${$('last-name')?.value || ''}`.trim() || 'Guest';
            const { setupIntent, error } = await pmsStripeInstance.confirmCardSetup(pendingStripeSetup.clientSecret, {
                payment_method: {
                    card: pmsCardElement,
                    billing_details: { name: holderName }
                }
            });
            if (error) throw new Error(error.message);

            const completeFn = httpsCallable(functions, 'completeBookingCardSetup');
            const doneRes = await completeFn({ bookingId, setupIntentId: setupIntent.id });
            const d = doneRes.data;
            if (state) {
                state.stripeCustomerId = d.stripeCustomerId;
                state.stripePaymentMethodId = d.stripePaymentMethodId;
                state.stripeCard = d.stripeCard;
                state.badCC = false;
            }
            setBadCcBoxState(false);
            renderStripeCardPanel(state);
            if (window.closeModal) window.closeModal('stripe-card-modal');
            showToast('Card Saved in Stripe', `${String(d.stripeCard?.brand || 'Card').toUpperCase()} •••• ${d.stripeCard?.last4 || ''} ready for holds/charges.`);
        } else if (activeStripeModalMode === 'capture') {
            const amt = Number($('stripe-action-amount')?.value);
            if (!Number.isFinite(amt) || amt <= 0) throw new Error('Enter a valid positive amount.');
            const resolveFn = httpsCallable(functions, 'resolveBookingHold');
            const res = await resolveFn({ bookingId, action: 'capture', amount: amt });
            const d = res.data;
            if (state) {
                state.stripeActiveHold = null;
                state.badCC = false;
            }
            if (d?.paymentEntry) {
                addPaymentRow(d.paymentEntry.date, Number(d.paymentEntry.amt).toFixed(2), d.paymentEntry.method || 'card', true);
            }
            setBadCcBoxState(false);
            renderStripeCardPanel(state);
            if (window.closeModal) window.closeModal('stripe-card-modal');
            showToast('Hold Captured', `${formatCurrency(d.amount, getActiveCurrency(), true)} posted to folio.`);
        } else {
            const amt = Number($('stripe-action-amount')?.value);
            const desc = $('stripe-action-desc')?.value?.trim() || '';
            if (!Number.isFinite(amt) || amt <= 0) throw new Error('Enter a valid positive amount.');
            const chargeMode = activeStripeModalMode === 'hold' ? 'hold' : 'charge';
            const chargeFn = httpsCallable(functions, 'chargeOrHoldBookingCard');
            const res = await chargeFn({ bookingId, amount: amt, mode: chargeMode, description: desc });
            const d = res.data;

            if (!d?.ok) {
                if (d?.declined) {
                    if (state) state.badCC = true;
                    setBadCcBoxState(true);
                }
                throw new Error(d?.msg || 'Stripe transaction did not complete.');
            }

            setBadCcBoxState(false);
            if (state) state.badCC = false;

            if (chargeMode === 'hold') {
                if (state) state.stripeActiveHold = d.stripeActiveHold;
                renderStripeCardPanel(state);
                if (window.closeModal) window.closeModal('stripe-card-modal');
                showToast('Pre-Auth Hold Placed', `${formatCurrency(d.amount, getActiveCurrency(), true)} held on card.`);
            } else {
                if (d.paymentEntry) {
                    addPaymentRow(d.paymentEntry.date, Number(d.paymentEntry.amt).toFixed(2), d.paymentEntry.method || 'card', true);
                }
                renderStripeCardPanel(state);
                if (window.closeModal) window.closeModal('stripe-card-modal');
                showToast('Card Charged', `${formatCurrency(d.amount, getActiveCurrency(), true)} posted to folio.`);
            }
        }
    } catch (err) {
        if (errEl) {
            errEl.textContent = err?.message || 'Stripe action failed.';
            errEl.classList.remove('hidden');
        }
    } finally {
        if (confirmBtn) {
            confirmBtn.disabled = false;
            confirmBtn.textContent = activeStripeModalMode === 'save' ? 'Save Card' : (activeStripeModalMode === 'hold' ? 'Place Hold' : (activeStripeModalMode === 'capture' ? 'Capture Funds' : 'Charge Now'));
        }
    }
};

export const confirmResolveStripeHold = (action = 'release') => {
    const state = window.activeBookingStripeState;
    const bookingId = state?.id || $('guest-id')?.value?.trim();
    if (!bookingId || !state?.stripeActiveHold?.paymentIntentId) return;

    const holdAmtStr = formatCurrency(state.stripeActiveHold.amount, state.stripeActiveHold.currency || getActiveCurrency(), true);
    customAlert(
        'Release Pre-Auth Hold',
        `Cancel and release the ${holdAmtStr} pre-authorization hold back to the guest's card?`,
        true,
        async () => {
            try {
                const resolveFn = httpsCallable(functions, 'resolveBookingHold');
                await resolveFn({ bookingId, action: 'release' });
                state.stripeActiveHold = null;
                renderStripeCardPanel(state);
                showToast('Hold Released', `Released ${holdAmtStr} pre-authorization hold.`);
            } catch (err) {
                customAlert('Release Failed', err?.message || 'Unable to release Stripe hold.');
            }
        }
    );
};

// --------------------------------------------------------------------------
// 5B. GUEST CONFIRMATION & TEMPLATE EMAIL DISPATCHER
// --------------------------------------------------------------------------

const EMAIL_SIMPLE_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

const isOtaProxyAddress = email => {
    const lower = String(email || '').trim().toLowerCase();
    if (!lower) return false;
    return (
        lower.includes('booking.com') ||
        lower.includes('agoda') ||
        lower.includes('expedia') ||
        lower.includes('@m.trip.com') ||
        lower.includes('@reply.') ||
        lower.includes('@messages.')
    );
};

const stripHtmlAndLinksPreview = rawText => {
    let out = String(rawText || '');
    out = out.replace(/<br\s*\/?>/gi, '\n').replace(/<\/p>/gi, '\n\n').replace(/<\/div>/gi, '\n');
    out = out.replace(/<[^>]+>/g, '');
    out = out.replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/gi, '$1');
    out = out.replace(/https?:\/\/[^\s<>"{}|\\^`[\]]+/gi, '[link removed]');
    out = out.replace(/\bwww\.[^\s<>"{}|\\^`[\]]+/gi, '[link removed]');
    return out.replace(/\r\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
};

const formatEmailHumanDate = (ymdStr, includeWeekday = true) => {
    if (!ymdStr || !/^\d{4}-\d{2}-\d{2}$/.test(ymdStr)) return ymdStr || '--';
    try {
        const dt = new Date(`${ymdStr}T12:00:00Z`);
        return dt.toLocaleDateString('en-US', includeWeekday
            ? { weekday: 'short', day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' }
            : { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' }
        );
    } catch (_) {
        return ymdStr;
    }
};

const interpolateTemplateString = (tplStr, varsMap = {}) => {
    const lookup = {};
    Object.entries(varsMap).forEach(([k, v]) => {
        lookup[k.toLowerCase()] = v === undefined || v === null ? '' : String(v);
    });
    return String(tplStr || '').replace(/\{\{\s*([a-zA-Z0-9_]+)\s*\}\}/g, (_, key) => {
        const norm = String(key).toLowerCase();
        return Object.prototype.hasOwnProperty.call(lookup, norm) ? lookup[norm] : '';
    });
};

const BADGE_TARGET_LABELS = {
    auto: 'Badge: Auto Confirm',
    confirm_std: 'Badge: Confirm (Std)',
    confirm_peak: 'Badge: Confirm (Peak)',
    prepost: 'Badge: Pre/Post Sent',
    special: 'Badge: Special Sent',
    none: 'No badge change'
};

const resolveConfirmationFromPreview = () => {
    const cfg = window.currentPropertyConfig || {};
    if (cfg.confirmationEmail && EMAIL_SIMPLE_RE.test(String(cfg.confirmationEmail).trim())) {
        return String(cfg.confirmationEmail).trim().toLowerCase();
    }
    const shortTag = String(cfg.short || window.currentPropertyId || 'prop')
        .toLowerCase()
        .replace(/[^a-z0-9_-]/g, '');
    const smtpUser = String(cfg.smtpUserDisplay || '').trim().toLowerCase();
    const propEmail = String(cfg.email || '').trim().toLowerCase();
    const authDomain = smtpUser.includes('@') ? smtpUser.split('@')[1] : '';
    const propDomain = EMAIL_SIMPLE_RE.test(propEmail) ? propEmail.split('@')[1] : '';
    const customDomain = (authDomain && !authDomain.endsWith('gmail.com')) ? authDomain : propDomain;
    if (customDomain && shortTag && !customDomain.endsWith('gmail.com')) {
        return `info+${shortTag}@${customDomain}`;
    }
    if (EMAIL_SIMPLE_RE.test(smtpUser)) {
        const local = smtpUser.split('@')[0].split('+')[0];
        const dom = smtpUser.split('@')[1];
        return shortTag ? `${local}+${shortTag}@${dom}` : smtpUser;
    }
    if (EMAIL_SIMPLE_RE.test(propEmail)) return propEmail;
    return shortTag ? `info+${shortTag}@[connect-gmail-in-setup]` : 'info@[connect-gmail-in-setup]';
};

const buildBookingTemplateVars = () => {
    const cfg = window.currentPropertyConfig || {};
    const curProp = String(window.currentPropertyId || cfg.id || 'Property').trim();
    const propName = String(cfg.name || cfg.short || curProp).trim();
    const propShort = String(cfg.short || curProp).toUpperCase().trim();
    const currency = String(cfg.currency || 'THB').toUpperCase().trim();
    const sym = getCurrencySymbol(currency);

    const checkIn = String($('check-in')?.value || '').trim();
    const checkOut = String($('check-out')?.value || '').trim();
    let nights = 1;
    if (checkIn && checkOut && checkIn < checkOut) {
        nights = Math.max(1, Math.round((parseYMD(checkOut) - parseYMD(checkIn)) / 86400000));
    }
    const pax = Math.max(1, parseInt($('pax-count')?.value, 10) || 1);

    const guestFirst = String($('first-name')?.value || '').trim();
    const guestLast = String($('last-name')?.value || '').trim();
    const guestFullName = `${guestFirst} ${guestLast}`.trim() || 'Guest';
    const greetingName = guestFirst || guestLast || 'Guest';

    const refCode = String($('booking-id')?.value || $('guest-id')?.value || '--').trim();
    const sourceSel = $('booking-source');
    const sourceLabel = sourceSel?.options?.[sourceSel.selectedIndex]?.text || String(sourceSel?.value || 'Direct').toUpperCase();

    const hotelRooms = window.getHotelRooms ? window.getHotelRooms() : (window.hotelRooms || []);
    const assignedLabels = Array.from($$('.assigned-room-select') || [])
        .map(sel => sel.value?.trim())
        .filter(Boolean)
        .map(rid => getRoomDisplayName(rid, hotelRooms) || rid);
    const bookedType = String($('booked-type')?.value || '').trim() || 'Standard';
    const roomStr = assignedLabels.join(', ') || bookedType || 'Assigned on arrival';
    const roomSummary = assignedLabels.length > 0
        ? (bookedType ? `${bookedType} (${assignedLabels.join(', ')})` : assignedLabels.join(', '))
        : bookedType;

    const totalNum = Number($('total-price')?.value) || 0;
    let paidNum = 0;
    $$('.payment-row').forEach(r => { paidNum += Number(r.querySelector('.pay-amt')?.value) || 0; });
    const dueNum = Math.max(0, roundCurrency(totalNum - paidNum));
    const overpaidNum = paidNum > totalNum + 0.01 ? roundCurrency(paidNum - totalNum) : 0;
    const fmtMoney = n => `${sym}${Number(n || 0).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

    const refState = parseInt($('refund-btn')?.dataset?.state || 0, 10);
    const policyLabel = refState === 1 ? 'Non-Refundable' : (refState === 2 ? 'Flexible / Refundable' : 'Standard');

    const checkInTime = String(cfg.checkInTime || '14:00').trim();
    const checkOutTime = String(cfg.checkOutTime || '11:00').trim();
    const senderEmail = resolveConfirmationFromPreview();

    const eventList = Array.isArray(window.eventDates) ? window.eventDates
        : (Array.isArray(window.fmpDates) ? window.fmpDates : (Array.isArray(cfg.events) ? cfg.events : []));
    const eventsEnabled = cfg.enableEventRates !== undefined ? Boolean(cfg.enableEventRates) : eventList.length > 0;
    let isEventStay = false;
    if (eventsEnabled && eventList.length > 0 && checkIn && checkOut && checkIn < checkOut) {
        const curMs = parseYMD(checkIn);
        const endMs = parseYMD(checkOut);
        for (let ms = curMs; ms < endMs; ms += 86400000) {
            if (Math.abs(getNearestEvent(ms, eventList)) <= 1) {
                isEventStay = true;
                break;
            }
        }
    }

    return {
        isEventStay,
        vars: {
            firstName: greetingName,
            lastName: guestLast,
            fullName: guestFullName,
            propertyName: propName,
            propertyShort: propShort,
            bookId: refCode,
            source: sourceLabel,
            checkIn: formatEmailHumanDate(checkIn, true),
            checkInShort: formatEmailHumanDate(checkIn, false),
            checkOut: formatEmailHumanDate(checkOut, true),
            checkOutShort: formatEmailHumanDate(checkOut, false),
            nights: String(nights),
            pax: String(pax),
            room: roomStr,
            bookedType,
            roomSummary,
            totalPrice: fmtMoney(totalNum),
            paid: fmtMoney(paidNum),
            balanceDue: overpaidNum > 0 ? `Credit ${fmtMoney(overpaidNum)}` : (dueNum > 0 ? fmtMoney(dueNum) : 'Paid in Full'),
            policy: policyLabel,
            checkInTime,
            checkOutTime,
            phone: String(cfg.phone || '').trim(),
            address: String(cfg.address || cfg.location || '').trim(),
            senderEmail,
            guaranteeLink: ''
        },
        hasDue: dueNum > 0.01
    };
};

const buildBuiltinPreviewContent = vars => ({
    subject: `Booking Confirmation - ${vars.propertyName} (#${vars.bookId})`,
    body: [
        `Hi ${vars.firstName},`,
        ``,
        `Thank you for choosing ${vars.propertyName}! Your reservation #${vars.bookId} is confirmed.`,
        ``,
        `Check-In: ${vars.checkIn} (from ${vars.checkInTime})`,
        `Check-Out: ${vars.checkOut} (before ${vars.checkOutTime})`,
        `Stay: ${vars.nights} night(s) · ${vars.pax} guest(s)`,
        `Accommodation: ${vars.roomSummary}`,
        `Policy: ${vars.policy}`,
        `Total: ${vars.totalPrice}`,
        `Balance Due: ${vars.balanceDue}`
    ].join('\n'),
    badgeTarget: 'auto',
    includeSummaryBox: true,
    includeGuaranteeLink: false
});

const syncConfirmModalOptionsState = () => {
    const plainChk = $('confirm-email-plain-only');
    const summaryChk = $('confirm-email-include-summary');
    const cardChk = $('confirm-email-include-card');
    const isPlain = Boolean(plainChk?.checked);
    if (summaryChk) {
        summaryChk.disabled = isPlain;
        if (isPlain) summaryChk.checked = false;
    }
    if (cardChk) {
        cardChk.disabled = isPlain;
        if (isPlain) cardChk.checked = false;
    }
};

const applySelectedTemplateToCompose = ({ resetOptionsFromTpl = true } = {}) => {
    const tplSel = $('confirm-email-template');
    const subjEl = $('confirm-email-subject');
    const bodyEl = $('confirm-email-body');
    const plainChk = $('confirm-email-plain-only');
    const summaryChk = $('confirm-email-include-summary');
    const cardChk = $('confirm-email-include-card');
    const badgeHint = $('confirm-email-badge-hint');
    const toEmail = String($('confirm-email-to')?.value || '').trim();
    const isProxy = isOtaProxyAddress(toEmail);

    const cfg = window.currentPropertyConfig || {};
    const templates = Array.isArray(cfg.emailTemplates) ? cfg.emailTemplates : [];
    const selectedId = String(tplSel?.value || '').trim();
    const tpl = selectedId ? templates.find(t => t && t.id === selectedId) : null;

    const { vars, hasDue } = buildBookingTemplateVars();
    const hasStripeCard = Boolean(window.activeBookingStripeState?.stripePaymentMethodId);
    const hasStripePk = Boolean(cfg.stripePublishableKey);

    if (tpl) {
        if (resetOptionsFromTpl) {
            if (plainChk) plainChk.checked = isProxy;
            if (summaryChk) summaryChk.checked = !isProxy && (tpl.includeSummaryBox !== false);
            if (cardChk) cardChk.checked = !isProxy && Boolean(tpl.includeGuaranteeLink && hasStripePk);
        }
        const usePlain = Boolean(plainChk?.checked);
        let subj = interpolateTemplateString(tpl.subject || `{{propertyName}} - #{{bookId}}`, vars);
        let body = (usePlain && tpl.otaPlainBody && String(tpl.otaPlainBody).trim())
            ? interpolateTemplateString(tpl.otaPlainBody, vars)
            : interpolateTemplateString(tpl.body || '', vars);
        if (usePlain) {
            subj = stripHtmlAndLinksPreview(subj);
            body = stripHtmlAndLinksPreview(body);
        }
        if (subjEl) subjEl.value = subj;
        if (bodyEl) bodyEl.value = body;
        if (badgeHint) badgeHint.textContent = BADGE_TARGET_LABELS[tpl.badgeTarget || 'auto'] || '';
    } else {
        const builtin = buildBuiltinPreviewContent(vars);
        if (resetOptionsFromTpl) {
            if (plainChk) plainChk.checked = isProxy;
            if (summaryChk) summaryChk.checked = !isProxy;
            if (cardChk) cardChk.checked = !isProxy && Boolean(hasStripePk && (hasDue || !hasStripeCard));
        }
        const usePlain = Boolean(plainChk?.checked);
        if (subjEl) subjEl.value = usePlain ? stripHtmlAndLinksPreview(builtin.subject) : builtin.subject;
        if (bodyEl) bodyEl.value = usePlain ? stripHtmlAndLinksPreview(builtin.body) : builtin.body;
        if (badgeHint) badgeHint.textContent = BADGE_TARGET_LABELS.auto;
    }

    syncConfirmModalOptionsState();
};

const updateConfirmProxyWarning = emailVal => {
    const warnEl = $('confirm-email-proxy-warn');
    if (!warnEl) return;
    const lower = String(emailVal || '').trim().toLowerCase();
    if (!lower || lower === '***') {
        warnEl.textContent = 'No guest email on file yet. Enter the guest\'s email address above before sending.';
        warnEl.className = 'p-2 rounded border text-[10.5px] font-semibold leading-snug bg-amber-50 border-amber-200 text-amber-900';
        return;
    }
    if (lower.includes('booking.com')) {
        warnEl.textContent = 'Booking.com alias address: HTML & links are stripped automatically because Booking.com blocks links/HTML. Also ensure your sending domain is added under Booking.com Extranet -> Authorized Senders.';
        warnEl.className = 'p-2 rounded border text-[10.5px] font-semibold leading-snug bg-indigo-50 border-indigo-200 text-indigo-900';
        return;
    }
    if (lower.includes('agoda') || isOtaProxyAddress(lower)) {
        warnEl.textContent = 'OTA proxy email detected: Plain-Text & Link-Free mode enabled so the OTA firewall delivers your message cleanly.';
        warnEl.className = 'p-2 rounded border text-[10.5px] font-semibold leading-snug bg-amber-50 border-amber-200 text-amber-900';
        return;
    }
    warnEl.className = 'hidden p-2 rounded border text-[10.5px] font-semibold leading-snug';
    warnEl.textContent = '';
};

export const openSendConfirmationModal = () => {
    const bookingId = $('guest-id')?.value?.trim() || window.activeBookingStripeState?.id;
    if (!bookingId) {
        return customAlert('Save Booking First', 'Please save this reservation before sending an email.');
    }

    const cfg = window.currentPropertyConfig || {};
    const fromPreview = $('confirm-email-from-preview');
    if (fromPreview) fromPreview.textContent = resolveConfirmationFromPreview();

    const smtpWarn = $('confirm-email-smtp-missing');
    const setupLink = $('confirm-email-setup-link');
    const canonProp = String(window.currentPropertyId || cfg.id || '').trim();
    if (setupLink && canonProp) {
        setupLink.href = `setup.html?p=${encodeURIComponent(canonProp)}#sec-prop-email-setup`;
    }
    if (smtpWarn) {
        smtpWarn.classList.toggle('hidden', Boolean(cfg.smtpConfigured));
    }

    const toInput = $('confirm-email-to');
    const currentEmail = String($('email')?.value || '').trim();
    if (toInput) {
        toInput.value = currentEmail === '***' ? '' : currentEmail;
    }

    const tplSel = $('confirm-email-template');
    const templates = Array.isArray(cfg.emailTemplates) ? cfg.emailTemplates : [];
    const { isEventStay } = buildBookingTemplateVars();

    if (tplSel) {
        tplSel.innerHTML = '';
        templates.forEach(t => {
            if (!t || !t.id) return;
            const opt = document.createElement('option');
            opt.value = t.id;
            opt.textContent = t.name || t.id;
            tplSel.appendChild(opt);
        });
        const builtinOpt = document.createElement('option');
        builtinOpt.value = '';
        builtinOpt.textContent = 'Built-in Standard Confirmation';
        tplSel.appendChild(builtinOpt);

        let defaultId = '';
        const isProxy = isOtaProxyAddress(toInput?.value || '');
        if (isProxy && cfg.autoEmailOtaTemplateId && cfg.autoEmailOtaTemplateId !== '__SKIP__' && templates.some(t => t.id === cfg.autoEmailOtaTemplateId)) {
            defaultId = cfg.autoEmailOtaTemplateId;
        } else if (isEventStay && cfg.autoEmailEventTemplateId && templates.some(t => t.id === cfg.autoEmailEventTemplateId)) {
            defaultId = cfg.autoEmailEventTemplateId;
        } else if (cfg.autoEmailTemplateId && templates.some(t => t.id === cfg.autoEmailTemplateId)) {
            defaultId = cfg.autoEmailTemplateId;
        } else if (isEventStay && templates.some(t => t.badgeTarget === 'confirm_peak')) {
            defaultId = templates.find(t => t.badgeTarget === 'confirm_peak').id;
        } else if (templates.some(t => t.badgeTarget === 'confirm_std')) {
            defaultId = templates.find(t => t.badgeTarget === 'confirm_std').id;
        } else if (templates.length > 0) {
            defaultId = templates[0].id;
        }
        tplSel.value = defaultId;
        tplSel.onchange = () => applySelectedTemplateToCompose({ resetOptionsFromTpl: true });
    }

    const plainChk = $('confirm-email-plain-only');
    if (plainChk) {
        plainChk.onchange = () => {
            applySelectedTemplateToCompose({ resetOptionsFromTpl: false });
        };
    }

    if (toInput) {
        toInput.oninput = () => {
            const wasProxy = toInput.dataset.wasProxy === '1';
            const nowProxy = isOtaProxyAddress(toInput.value);
            toInput.dataset.wasProxy = nowProxy ? '1' : '0';
            updateConfirmProxyWarning(toInput.value);
            if (wasProxy !== nowProxy) {
                applySelectedTemplateToCompose({ resetOptionsFromTpl: true });
            }
        };
        toInput.dataset.wasProxy = isOtaProxyAddress(toInput.value) ? '1' : '0';
        updateConfirmProxyWarning(toInput.value);
    }

    applySelectedTemplateToCompose({ resetOptionsFromTpl: true });

    const errEl = $('confirm-email-error');
    if (errEl) {
        errEl.classList.add('hidden');
        errEl.textContent = '';
    }

    const modal = $('send-confirm-modal');
    if (modal) {
        modal.classList.add('active');
        modal.style.display = 'flex';
    }
    if (window.lucide) window.lucide.createIcons();
};

export const confirmSendBookingConfirmation = async () => {
    const bookingId = $('guest-id')?.value?.trim() || window.activeBookingStripeState?.id;
    if (!bookingId) return;

    const toEmail = String($('confirm-email-to')?.value || '').trim();
    const templateId = String($('confirm-email-template')?.value || '').trim();
    const customSubject = String($('confirm-email-subject')?.value || '').trim();
    const customBody = String($('confirm-email-body')?.value || '').trim();
    const plainTextOnly = Boolean($('confirm-email-plain-only')?.checked);
    const includeSummaryBox = !plainTextOnly && Boolean($('confirm-email-include-summary')?.checked);
    const includeGuaranteeLink = !plainTextOnly && Boolean($('confirm-email-include-card')?.checked);

    const cfg = window.currentPropertyConfig || {};
    const templates = Array.isArray(cfg.emailTemplates) ? cfg.emailTemplates : [];
    const tplObj = templateId ? templates.find(t => t && t.id === templateId) : null;
    const badgeTarget = tplObj?.badgeTarget || 'auto';

    const errEl = $('confirm-email-error');
    const sendBtn = $('confirm-email-send-btn');

    if (!EMAIL_SIMPLE_RE.test(toEmail)) {
        if (errEl) {
            errEl.textContent = 'Enter a valid recipient email address.';
            errEl.classList.remove('hidden');
        }
        return;
    }
    if (!customSubject || !customBody) {
        if (errEl) {
            errEl.textContent = 'Both email subject and message body are required.';
            errEl.classList.remove('hidden');
        }
        return;
    }

    if (errEl) { errEl.classList.add('hidden'); errEl.textContent = ''; }
    if (sendBtn) {
        sendBtn.disabled = true;
        sendBtn.innerHTML = '<span>Sending...</span>';
    }

    try {
        const sendFn = httpsCallable(functions, 'sendBookingConfirmation');
        const guaranteeBaseUrl = new URL('book.html', window.location.href).toString();
        const res = await sendFn({
            bookingId,
            toEmailOverride: toEmail,
            templateId,
            customSubject,
            customBody,
            plainTextOnly,
            stripLinks: plainTextOnly || isOtaProxyAddress(toEmail),
            includeSummaryBox,
            includeGuaranteeLink,
            guaranteeBaseUrl,
            badgeTarget
        });
        const d = res.data || {};
        if (!d.ok) {
            throw new Error('Could not dispatch email.');
        }

        if ($('email') && d.sentTo) {
            $('email').value = d.sentTo;
            if (window.checkEmailProxy) window.checkEmailProxy(d.sentTo);
        }
        const tplName = tplObj?.name || 'Custom Message';
        window.activeBookingConfirmationState = {
            id: bookingId,
            sentAt: d.sentAt || new Date().toISOString(),
            sentTo: d.sentTo || toEmail,
            sentFrom: d.sentFrom || '',
            templateName: tplName
        };

        const emailSentStatusEl = $('email-sent-status');
        if (emailSentStatusEl) {
            emailSentStatusEl.textContent = `Sent (${tplName})`;
            emailSentStatusEl.className = 'text-[9px] font-black text-emerald-700 truncate';
            emailSentStatusEl.title = `Sent ${tplName} to ${d.sentTo || toEmail} from ${d.sentFrom || ''}`;
        }

        if (window.setMulti) {
            const ecState = (d.emailConfirm === 2 || d.emailConfirm === 'not_fmp') ? 2 : (d.emailConfirm ? 1 : 0);
            window.setMulti(
                'email-confirm-btn',
                ecState,
                ['CONFIRM: --', 'SENT: FMP', 'SENT: NOT FMP'],
                ['text-slate-400 border-slate-300', 'bg-blue-100 text-blue-700 border-blue-400', 'bg-slate-200 text-slate-700 border-slate-400']
            );
            const prePostState = !d.emailPrePost ? 0 : (d.emailPrePost === 'sent' ? 1 : 2);
            window.setMulti(
                'email-prepost-btn',
                prePostState,
                ['PRE/POST: --', 'PRE/POST: SENT', 'PRE/POST: CONF'],
                ['text-slate-400', 'bg-red-100 text-red-700 border-red-400', 'bg-green-100 text-green-700 border-green-400']
            );
            window.setMulti(
                'email-special-btn',
                d.emailSpecial ? 1 : 0,
                ['SPECIAL: --', 'SPECIAL: SENT'],
                ['text-slate-400', 'bg-yellow-100 text-yellow-700 border-yellow-400']
            );
        }

        if (window.closeModal) window.closeModal('send-confirm-modal');
        const modeTag = d.plainTextSent ? ' (Plain Text / Link-Free)' : '';
        showToast('Email Sent', `Sent "${tplName}"${modeTag} to ${d.sentTo || toEmail}.`);
    } catch (err) {
        if (errEl) {
            errEl.textContent = err?.message || 'Failed to send email.';
            errEl.classList.remove('hidden');
        }
    } finally {
        if (sendBtn) {
            sendBtn.disabled = false;
            sendBtn.innerHTML = '<i data-lucide="send" size="12"></i><span>Send Email</span>';
            if (window.lucide) window.lucide.createIcons();
        }
    }
};

// --------------------------------------------------------------------------
// 6. GLOBAL WINDOW EXPORTS
// --------------------------------------------------------------------------

window.toggleBadCC = toggleBadCC;
window.calcFinancials = calcFinancials;
window.overrideNet = overrideNet;
window.addPaymentRow = addPaymentRow;
window.unlockPayment = unlockPayment;
window.removePaymentRow = removePaymentRow;
window.openChargeModal = openChargeModal;
window.applyChargePreset = applyChargePreset;
window.confirmAddCharge = confirmAddCharge;
window.removeCharge = removeCharge;
window.renderExtraCharges = renderExtraCharges;
window.calcExtension = calcExtension;
window.confirmExtension = confirmExtension;
window.renderStripeCardPanel = renderStripeCardPanel;
window.copyCardGuaranteeLink = copyCardGuaranteeLink;
window.openStripeCardModal = openStripeCardModal;
window.confirmStripeCardAction = confirmStripeCardAction;
window.confirmResolveStripeHold = confirmResolveStripeHold;
window.openSendConfirmationModal = openSendConfirmationModal;
window.confirmSendBookingConfirmation = confirmSendBookingConfirmation;


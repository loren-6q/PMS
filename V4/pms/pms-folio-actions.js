// ==========================================================================
// pms/pms-folio-actions.js - Folio Mutations (Save, Split, Merge, Delete, Dup)
// Wild & Wandering Property Management System
// ==========================================================================

import { db, appId } from '../core/config.js';
import { doc, setDoc, updateDoc, deleteDoc, writeBatch } from "https://www.gstatic.com/firebasejs/11.6.1/firebase-firestore.js";
import { parseYMD, getLocalYMD } from '../core/dates.js';
import { toCanonicalPropId, resolveHotelRoom, resolveCanonicalRoomId, getRoomDisplayName } from '../core/properties.js';
import { isOccupyingBooking, isCalendarRowBooking, getStatusObj, findRoomCollisions, getBookingRoomList, datesOverlap } from '../core/occupancy.js';
import { customAlert, customChoiceDialog, showToast } from '../core/ui-dialogs.js';

// --- DOM Selector Helpers ---
const $ = id => document.getElementById(id);
const $$ = s => document.querySelectorAll(s);

// --- State, Store & Context Resolvers ---
const getStaff = () => window.staff || [];
const getHotelRooms = () => window.hotelRooms || [];
const getRooms = s => (s?.rooms?.length ? s.rooms : (s?.room ? [s.room] : []));
const getPropId = () => toCanonicalPropId(window.currentPropertyId || '');

const escSwapHtml = str => String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');

const isCalendarRoomBooking = status => isCalendarRowBooking(status, true);

const normSwapRoom = r => {
    if (!r) return '';
    if (r === '__PLACING__') return '__PLACING__';
    const canon = resolveCanonicalRoomId(r, getHotelRooms());
    return String(canon || r).trim().toUpperCase().replace(/[№#\-_:\s]/g, '');
};

const isSameSwapGuest = (a, b) => {
    if (!a || !b) return false;
    const aLink = String(a.linkedId || '').trim().toUpperCase();
    const bLink = String(b.linkedId || '').trim().toUpperCase();
    if (aLink && bLink && aLink === bLink) return true;
    const aLast = String(a.lastName || '').trim().toUpperCase();
    const bLast = String(b.lastName || '').trim().toUpperCase();
    if (aLast && bLast && aLast === bLast) return true;
    const aFull = `${a.firstName || ''} ${a.lastName || ''}`.trim().toUpperCase().replace(/\s+/g, ' ');
    const bFull = `${b.firstName || ''} ${b.lastName || ''}`.trim().toUpperCase().replace(/\s+/g, ' ');
    return Boolean(aFull && bFull && aFull === bFull);
};

const levenshteinDist = (s1, s2) => {
    const a = s1 || '', b = s2 || '';
    if (a === b) return 0;
    if (!a.length) return b.length;
    if (!b.length) return a.length;
    let prev = Array.from({ length: b.length + 1 }, (_, j) => j);
    for (let i = 1; i <= a.length; i++) {
        const cur = [i];
        for (let j = 1; j <= b.length; j++) {
            const cost = a[i - 1] === b[j - 1] ? 0 : 1;
            cur[j] = Math.min(cur[j - 1] + 1, prev[j] + 1, prev[j - 1] + cost);
        }
        prev = cur;
    }
    return prev[b.length];
};

const getMergeGuestMatch = (a, b) => {
    const aLink = String(a?.linkedId || '').trim().toUpperCase();
    const bLink = String(b?.linkedId || '').trim().toUpperCase();
    const linked = Boolean(aLink && bLink && aLink === bLink);

    const aBook = String(a?.bookId || '').trim().toUpperCase();
    const bBook = String(b?.bookId || '').trim().toUpperCase();
    const sameBookId = Boolean(aBook && bBook && aBook === bBook);

    const aEmail = String(a?.email || '').trim().toLowerCase();
    const bEmail = String(b?.email || '').trim().toLowerCase();
    const sameEmail = Boolean(aEmail && bEmail && aEmail.includes('@') && aEmail === bEmail);

    const aPhone = String(a?.phone || '').replace(/\D/g, '');
    const bPhone = String(b?.phone || '').replace(/\D/g, '');
    const samePhone = Boolean(aPhone.length >= 6 && bPhone.length >= 6 && (aPhone === bPhone || aPhone.endsWith(bPhone) || bPhone.endsWith(aPhone)));

    const exactName = isSameSwapGuest(a, b);

    let fuzzyName = false;
    if (!exactName) {
        const clean = str => String(str || '').trim().toUpperCase().replace(/[^A-Z0-9\s]/g, '').replace(/\s+/g, ' ');
        const aFull = clean(`${a?.firstName || ''} ${a?.lastName || ''}`);
        const bFull = clean(`${b?.firstName || ''} ${b?.lastName || ''}`);
        const aSorted = aFull.split(' ').filter(Boolean).sort().join(' ');
        const bSorted = bFull.split(' ').filter(Boolean).sort().join(' ');
        const aLast = clean(a?.lastName);
        const bLast = clean(b?.lastName);

        if (aSorted && bSorted && aSorted === bSorted) {
            fuzzyName = true;
        } else if (aFull.length >= 4 && bFull.length >= 4) {
            const dFull = levenshteinDist(aFull, bFull);
            const maxLen = Math.max(aFull.length, bFull.length);
            if (dFull <= 2 || (1 - dFull / maxLen) >= 0.74) fuzzyName = true;
        }
        if (!fuzzyName && aLast.length >= 4 && bLast.length >= 4) {
            const dLast = levenshteinDist(aLast, bLast);
            if (dLast <= 1 || (dLast <= 2 && Math.max(aLast.length, bLast.length) >= 6)) fuzzyName = true;
        }
    }

    const isStrongMatch = exactName || linked || sameBookId || sameEmail || samePhone;
    const isGuestMatch = isStrongMatch || fuzzyName;
    return { linked, sameBookId, sameEmail, samePhone, exactName, fuzzyName, isStrongMatch, isGuestMatch };
};

const getRoomCategory = roomId => {
    if (!roomId) return '';
    const hr = resolveHotelRoom(roomId, getHotelRooms());
    return hr ? (hr.category || hr.type || '') : '';
};

const collectBookingCategories = (records = [], extraRoomIds = []) => {
    const cats = new Set();
    (records || []).filter(Boolean).forEach(rec => {
        getRooms(rec).map(getRoomCategory).filter(Boolean).forEach(c => cats.add(c));
        if (rec.bookedType) cats.add(rec.bookedType);
        if (rec.category) cats.add(rec.category);
    });
    (extraRoomIds || []).filter(Boolean).map(getRoomCategory).filter(Boolean).forEach(c => cats.add(c));
    return Array.from(cats);
};

// --------------------------------------------------------------------------
// 1. RESERVATION PERSISTENCE (SAVE / DELETE / DUPLICATE)
// --------------------------------------------------------------------------

export const saveBooking = async (keepOpen = false, afterSave = null) => {
    if (window.currentUserRole === 'staff') return;
    const sB = $('save-booking-btn') || $('save-guest-btn') || $('save-btn');
    if (sB?.disabled) return;
    if (sB) { sB.disabled = true; sB.innerHTML = 'SAVING...'; }

    try {
        const cI = $('check-in')?.value;
        const cO = $('check-out')?.value;
        if (!cI || !cO || cI >= cO) {
            if (sB) { sB.disabled = false; sB.innerHTML = '<i data-lucide="check" size="14"></i> <span>SAVE</span>'; }
            if (window.lucide) window.lucide.createIcons();
            return customAlert("Invalid Dates", "Departure date must be after arrival date.");
        }

        const idI = $('guest-id');
        const id = idI?.value || Math.random().toString(36).substr(2, 9);

        const bId = $('booking-id')?.value.trim() || '';
        const curProp = getPropId();
        const hotelRooms = getHotelRooms();
        const rawRooms = Array.from($$('.assigned-room-select') || []).map(sel => {
            const v = sel.value.trim();
            return v ? (resolveCanonicalRoomId(v, hotelRooms) || v) : '';
        });
        const rL = rawRooms.length > 0 ? rawRooms : [""];
        const assignedRooms = rL.filter(Boolean);
        const lastNameVal = $('last-name')?.value.trim().toUpperCase() || '';
        const rawLinkCode = $('link-code')?.value.trim().toUpperCase() || '';
        const linkCodeVal = rawLinkCode || ((rL.length > 1 || assignedRooms.length > 1) ? (lastNameVal || bId.toUpperCase() || id.toUpperCase()) : '');

        if (bId) {
            const dupe = getStaff().find(s => {
                if (toCanonicalPropId(s.property) !== curProp || s.bookId !== bId || s.id === id) return false;
                if (!isOccupyingBooking(s.status, true)) return false;

                const isLinked = linkCodeVal && s.linkedId && linkCodeVal === s.linkedId;
                const isContiguousOrSplit = parseYMD(cI) >= parseYMD(s.checkOut) || parseYMD(cO) <= parseYMD(s.checkIn);
                return !(isLinked || isContiguousOrSplit);
            });

            if (dupe) {
                if (sB) { sB.disabled = false; sB.innerHTML = '<i data-lucide="check" size="14"></i> <span>SAVE</span>'; }
                if (window.lucide) window.lucide.createIcons();
                customAlert("Duplicate Blocked", `Booking ID ${bId} already exists in the system!\n\nOpening original record now...`);
                setTimeout(() => { if (window.editStaff) window.editStaff(dupe.id); }, 2000);
                return;
            }
        }
        const rawStat = $('guest-status-hidden')?.value || 'future';
        const stat = rawStat === 'noshow' ? 'no-show' : rawStat;

        const seenAssigned = new Set();
        for (const r of assignedRooms) {
            const norm = normSwapRoom(r);
            if (seenAssigned.has(norm)) {
                if (sB) { sB.disabled = false; sB.innerHTML = '<i data-lucide="check" size="14"></i> <span>SAVE</span>'; }
                if (window.lucide) window.lucide.createIcons();
                return customAlert("Duplicate Room", `Room ${getRoomDisplayName(r, hotelRooms) || r} is assigned more than once on this booking. Please select a different room or remove the duplicate row.`);
            }
            seenAssigned.add(norm);
        }

        if (assignedRooms.length > 0 && isCalendarRowBooking(stat, true)) {
            const collisions = findRoomCollisions({
                bookingId: id,
                propertyId: curProp,
                checkIn: cI,
                checkOut: cO,
                roomIds: assignedRooms,
                includeCheckedOut: true,
                bookings: getStaff(),
                hotelRooms
            });
            if (collisions.length > 0) {
                const first = collisions[0];
                if (sB) { sB.disabled = false; sB.innerHTML = '<i data-lucide="check" size="14"></i> <span>SAVE</span>'; }
                if (window.lucide) window.lucide.createIcons();
                return customAlert(
                    "Room Overlap",
                    `Room ${first.roomDisplay} is already occupied by ${first.conflictGuest} (${first.conflictingBooking.checkIn} → ${first.conflictingBooking.checkOut}) during these dates.`
                );
            }
        }

        const ext = getStaff().find(s => s.id === id);
        const currentPax = parseInt($('pax-count')?.value, 10) || 1;
        const prevRoomCount = ext ? getRooms(ext).filter(Boolean).length : 0;
        const prevPax = ext ? (parseInt(ext.pax, 10) || 1) : 1;
        const shouldPromptPax = assignedRooms.length > 1
            && assignedRooms.length > currentPax
            && !window._paxBedMismatchDismissed
            && (!ext || assignedRooms.length !== prevRoomCount || currentPax !== prevPax);

        if (shouldPromptPax) {
            if (sB) { sB.disabled = false; sB.innerHTML = '<i data-lucide="check" size="14"></i> <span>SAVE</span>'; }
            if (window.lucide) window.lucide.createIcons();
            customChoiceDialog({
                title: "Guest Count (PAX) Mismatch",
                message: `You assigned ${assignedRooms.length} beds/rooms for ${currentPax} guest${currentPax === 1 ? '' : 's'} (PAX).\n\nUpdate PAX to ${assignedRooms.length} to match the assigned beds, or keep ${currentPax} PAX?`,
                primaryLabel: `Update PAX to ${assignedRooms.length}`,
                secondaryLabel: `Keep ${currentPax} PAX`,
                cancelLabel: "Cancel",
                primaryTone: "indigo",
                secondaryTone: "slate",
                onPrimary: () => {
                    if ($('pax-count')) $('pax-count').value = assignedRooms.length;
                    if (window.calcFinancials) window.calcFinancials();
                    if (window.calcExtension) window.calcExtension();
                    window._paxBedMismatchDismissed = true;
                    saveBooking(keepOpen, afterSave);
                },
                onSecondary: () => {
                    window._paxBedMismatchDismissed = true;
                    saveBooking(keepOpen, afterSave);
                }
            });
            return;
        }

        if (idI && !idI.value) idI.value = id;
        if (linkCodeVal && $('link-code') && !$('link-code').value) {
            $('link-code').value = linkCodeVal;
        }

        const now = new Date().toISOString();
        const userEmail = (window.currentUserEmail || 'admin').toUpperCase();

        const refState = parseInt($('refund-btn')?.dataset?.state || 0, 10);
        const refundabilityVal = refState === 1 ? 'non-ref' : (refState === 2 ? 'ref' : '');

        const ent = {
            id,
            property: curProp,
            firstName: $('first-name')?.value.trim().toUpperCase() || '',
            lastName: $('last-name')?.value.trim().toUpperCase() || '',
            status: stat,
            bookedType: $('booked-type')?.value || '',
            room: assignedRooms[0] || "",
            rooms: rL,
            checkIn: cI,
            checkOut: cO,
            pax: parseInt($('pax-count')?.value, 10) || 1,
            country: $('guest-country')?.value || '',
            phone: $('phone')?.value || '',
            email: $('email')?.value || '',
            source: $('booking-source')?.value || 'direct',
            bookDate: $('booking-date')?.value || '',
            bookId: $('booking-id')?.value || '',
            linkedId: linkCodeVal,
            totalPrice: Number($('total-price')?.value) || 0,
            netPrice: Number($('net-price')?.value) || 0,
            netOverride: $('net-price')?.dataset.override === 'true',
            badCC: $('bad-cc-box')?.dataset.bad === 'true',
            payments: Array.from($$('.payment-row') || []).map(r => ({
                date: r.querySelector('.pay-date')?.value || '',
                amt: Number(r.querySelector('.pay-amt')?.value) || 0,
                method: r.querySelector('.pay-method')?.value || 'cash'
            })),
            extraCharges: window.activeExtraCharges || [],
            emailConfirm: parseInt($('email-confirm-btn')?.dataset?.state || 0, 10),
            confirmationSentAt: (window.activeBookingConfirmationState?.id === id ? window.activeBookingConfirmationState.sentAt : null) || ext?.confirmationSentAt || null,
            confirmationSentTo: (window.activeBookingConfirmationState?.id === id ? window.activeBookingConfirmationState.sentTo : '') || ext?.confirmationSentTo || '',
            confirmationSentFrom: (window.activeBookingConfirmationState?.id === id ? window.activeBookingConfirmationState.sentFrom : '') || ext?.confirmationSentFrom || '',
            lastEmailTemplateName: (window.activeBookingConfirmationState?.id === id ? window.activeBookingConfirmationState.templateName : '') || ext?.lastEmailTemplateName || '',
            emailPrePost: parseInt($('email-prepost-btn')?.dataset?.state || 0, 10) > 0 ? (parseInt($('email-prepost-btn')?.dataset?.state, 10) === 1 ? 'sent' : 'confirmed') : false,
            emailSpecial: parseInt($('email-special-btn')?.dataset?.state || 0, 10) === 1,
            refundability: refundabilityVal,
            upgrade: parseInt($('upgrade-btn')?.dataset?.state || 0, 10) > 0 ? (parseInt($('upgrade-btn')?.dataset?.state, 10) === 1 ? 'free' : 'paid') : 'none',
            rating: parseInt($('rating-btn')?.dataset?.state || 0, 10) > 0 ? (parseInt($('rating-btn')?.dataset?.state, 10) === 1 ? 'good' : 'bad') : 'none',
            extended: parseInt($('ext-btn')?.dataset?.state || 0, 10) === 1,
            otaAlert: null,
            otaAlertSummary: '',
            notes: $('guest-notes')?.value || '',
            volCalId: $('guest-modal')?.dataset?.volCalId || ext?.volCalId || null,
            volLedgerKey: $('guest-modal')?.dataset?.volLedgerKey || ext?.volLedgerKey || null,
            stripeGuaranteeToken: ext?.stripeGuaranteeToken || window.activeBookingStripeState?.stripeGuaranteeToken || Array.from(crypto.getRandomValues(new Uint8Array(24)), b => b.toString(16).padStart(2, '0')).join(''),
            stripeCustomerId: ext?.stripeCustomerId || window.activeBookingStripeState?.stripeCustomerId || '',
            stripePaymentMethodId: ext?.stripePaymentMethodId || window.activeBookingStripeState?.stripePaymentMethodId || '',
            stripeCard: ext?.stripeCard || window.activeBookingStripeState?.stripeCard || null,
            stripeActiveHold: ext?.stripeActiveHold !== undefined ? ext.stripeActiveHold : (window.activeBookingStripeState?.stripeActiveHold || null),
            otaCardMeta: ext?.otaCardMeta || window.activeBookingStripeState?.otaCardMeta || null,
            createdAt: ext?.createdAt || now,
            createdBy: ext?.createdBy || userEmail,
            lastEditedAt: now,
            lastEditedBy: userEmail,
            auditLog: Array.isArray(ext?.auditLog) ? ext.auditLog : []
        };

        const diff = window.generateAuditDiff ? window.generateAuditDiff(ext, ent) : "Saved.";
        ent.auditLog.push({ ts: now, user: userEmail, msg: diff });

        await setDoc(doc(db, 'artifacts', appId, 'public', 'data', 'staff', id), ent);

        if (stat === 'vol' && typeof window.syncRefundToVolunteerApp === 'function') {
            const posPaid = ent.payments.reduce((sum, p) => sum + (p.amt > 0 ? p.amt : 0), 0);
            const negPaid = ent.payments.reduce((sum, p) => sum + (p.amt < 0 ? Math.abs(p.amt) : 0), 0);
            const netPaid = posPaid - negPaid;
            if (negPaid > 0 && netPaid <= 0.01) {
                window.syncRefundToVolunteerApp(true, ent);
            }
        }

        const prevRooms = Array.isArray(ext?.rooms) && ext.rooms.length ? ext.rooms : (ext?.room ? [ext.room] : []);
        const bookingRoomTypes = Array.from(new Set([
            ...assignedRooms.map(rId => { const hr = resolveHotelRoom(rId, hotelRooms); return hr?.category || hr?.type; }).filter(Boolean),
            ...prevRooms.map(rId => { const hr = resolveHotelRoom(rId, hotelRooms); return hr?.category || hr?.type; }).filter(Boolean),
            $('booked-type')?.value,
            ext?.bookedType,
            ext?.category
        ])).filter(Boolean);

        const earliestIn = ext?.checkIn && ext.checkIn < cI ? ext.checkIn : cI;
        const latestOut = ext?.checkOut && ext.checkOut > cO ? ext.checkOut : cO;

        if (window.triggerAutoSync) window.triggerAutoSync(earliestIn, latestOut, bookingRoomTypes, ent);
        window._paxBedMismatchDismissed = false;
        if (typeof afterSave === 'function') {
            if (window.closeGuestModal) window.closeGuestModal(true);
            afterSave(ent);
        } else if (!keepOpen && window.closeGuestModal) {
            window.closeGuestModal(true);
        } else if (keepOpen && window.captureGuestModalBaseline) {
            window.captureGuestModalBaseline();
        }
    } catch (err) {
        console.error("Save Error:", err);
        customAlert("Save Error", "Save encountered an error. Please verify your connection.\n\n" + err.message);
    } finally {
        if (sB) { sB.disabled = false; sB.innerHTML = '<i data-lucide="check" size="14"></i> <span>SAVE</span>'; }
        if (window.lucide) window.lucide.createIcons();
    }
};

export const requestDelete = () => {
    const id = $('guest-id')?.value;
    if (!id) return;
    const s = getStaff().find(x => x.id === id);
    const name = s ? `${s.firstName || ''} ${s.lastName || ''}`.trim() : 'Guest';

    customAlert(
        "Delete Booking",
        `Permanently delete booking for ${name} (${s?.bookId || id})? This cannot be undone.`,
        true,
        async () => {
            try {
                await deleteDoc(doc(db, 'artifacts', appId, 'public', 'data', 'staff', id));
                if (window.triggerAutoSync && s) {
                    const hotelRooms = getHotelRooms();
                    const sRooms = Array.isArray(s.rooms) && s.rooms.length ? s.rooms : (s.room ? [s.room] : []);
                    const types = Array.from(new Set([
                        ...sRooms.map(r => { const hr = resolveHotelRoom(r, hotelRooms); return hr?.category || hr?.type; }).filter(Boolean),
                        s.bookedType,
                        s.category
                    ])).filter(Boolean);
                    window.triggerAutoSync(s.checkIn, s.checkOut, types, null, id);
                }
                if (window.closeGuestModal) window.closeGuestModal(true);
                if (window.showToast) window.showToast("Deleted", `Booking ${s?.bookId || id} removed.`);
            } catch (err) {
                console.error("Delete Error:", err);
                customAlert("Delete Error", err.message);
            }
        }
    );
};

export const requestDuplicate = () => {
    const id = $('guest-id')?.value;
    if (!id) return;
    const s = getStaff().find(x => x.id === id);
    if (!s) return;

    const clone = JSON.parse(JSON.stringify(s));
    delete clone.id;
    delete clone.bookId;
    clone.status = 'future';
    clone.payments = [];
    clone.extraCharges = [];
    clone.notes = (clone.notes ? clone.notes + '\n' : '') + `[DUPLICATED FROM PREVIOUS BOOKING ${s.bookId || s.id}]`;

    if (window.populateFolioForm) window.populateFolioForm(clone);
    customAlert("Duplicated", "Booking cloned as a new reservation. Assign dates, room, and save.");
};

// --------------------------------------------------------------------------
// 2. STAY SEGMENTATION & SPLIT ACTIONS
// --------------------------------------------------------------------------

export const populateSplitRoomDropdown = (splitStart, splitEnd, excludeId) => {
    const container = $('split-room-dropdown-container');
    if (!container) return;
    const occ = window.getOccupiedRooms ? window.getOccupiedRooms(splitStart, splitEnd, excludeId) : new Set();
    const hotelRooms = getHotelRooms().filter(r => !r.inactive);

    let optHtml = `<label class="field-label text-left mb-1">Destination Room for Leg 2</label>
        <select id="split-room-target" class="input-base !text-xs !p-2 uppercase cursor-pointer">
        <option value="">-- AUTO SUGGEST / SAME TYPE --</option>`;

    let cg = '';
    hotelRooms.forEach(r => {
        if (r.type !== cg) {
            if (cg !== '') optHtml += `</optgroup>`;
            optHtml += `<optgroup label="--- ${r.type.toUpperCase()} ---">`;
            cg = r.type;
        }
        const isOccupied = window.isRoomOccupied ? window.isRoomOccupied(r.id, occ) : occ.has(r.id);
        const bunkArrow = (r.bunk === 'top' || r.bed === 'top') ? ' ↑' : ((r.bunk === 'bottom' || r.bunk === 'bot' || r.bed === 'bottom' || r.bed === 'bot') ? ' ↓' : '');
        const dispLabel = getRoomDisplayName(r, hotelRooms) || r.id;
        optHtml += `<option value="${escSwapHtml(r.id)}" class="${isOccupied ? 'text-amber-700 font-bold' : 'font-bold'}">${escSwapHtml(dispLabel)}${bunkArrow}${isOccupied ? ' (OCCUPIED — SWAP)' : ''}</option>`;
    });
    if (cg !== '') optHtml += `</optgroup>`;
    optHtml += `</select>`;
    container.innerHTML = optHtml;
};

export const requestSplit = () => {
    const id = $('guest-id')?.value;
    const cI = $('check-in')?.value;
    const cO = $('check-out')?.value;
    if (!id || !cI || !cO) return;

    const ms = parseYMD(cO) - parseYMD(cI);
    const nights = Math.round(ms / 86400000);
    if (nights <= 1) return customAlert("Cannot Split", "Cannot split a 1-night stay.");

    const dIn = new Date(cI + "T12:00:00Z");
    dIn.setUTCDate(dIn.getUTCDate() + Math.floor(nights / 2));
    const midYMD = dIn.toISOString().split('T')[0];

    const dateInp = $('split-date');
    if (dateInp) {
        dateInp.value = midYMD;
        dateInp.min = cI;
        dateInp.max = cO;
        dateInp.onchange = () => populateSplitRoomDropdown(dateInp.value, cO, id);
    }

    populateSplitRoomDropdown(midYMD, cO, id);

    const m = $('split-modal');
    if (m) {
        m.classList.add('active');
        m.style.display = 'flex';
    }
};

export const confirmSplit = async () => {
    const id = $('guest-id')?.value;
    const splitDate = $('split-date')?.value;
    const chosenRoom = $('split-room-target')?.value;
    if (!id || !splitDate) return;

    const s = getStaff().find(x => x.id === id);
    if (!s) return;
    if (splitDate <= s.checkIn || splitDate >= s.checkOut) {
        return customAlert("Invalid Split Date", "Split date must be between Check-in and Check-out.");
    }

    const totalNights = Math.max(1, Math.round((parseYMD(s.checkOut) - parseYMD(s.checkIn)) / 86400000));
    const leg1Nights = Math.max(1, Math.round((parseYMD(splitDate) - parseYMD(s.checkIn)) / 86400000));

    const leg1Price = Number(((s.totalPrice / totalNights) * leg1Nights).toFixed(2));
    const leg2Price = Number((s.totalPrice - leg1Price).toFixed(2));

    const linkCode = s.linkedId || `LK-${Math.random().toString(36).substr(2, 6).toUpperCase()}`;
    const newLegId = Math.random().toString(36).substr(2, 9);
    const curProp = getPropId();

    const occForSplit = window.getOccupiedRooms ? window.getOccupiedRooms(splitDate, s.checkOut, id, true) : new Set();
    const hotelRooms = getHotelRooms();
    let leg2Room = chosenRoom ? (resolveCanonicalRoomId(chosenRoom, hotelRooms) || chosenRoom) : '';
    if (!leg2Room) {
        const freeRoom = hotelRooms.find(r => !r.inactive && r.type === (s.bookedType || '') && !(window.isRoomOccupied ? window.isRoomOccupied(r.id, occForSplit) : occForSplit.has(r.id)));
        leg2Room = freeRoom ? freeRoom.id : (resolveCanonicalRoomId(s.rooms?.[0], hotelRooms) || s.rooms?.[0] || "");
    }

    const leg2Booking = {
        ...JSON.parse(JSON.stringify(s)),
        id: newLegId,
        property: curProp,
        checkIn: splitDate,
        checkOut: s.checkOut,
        rooms: leg2Room ? [leg2Room] : [],
        room: leg2Room || "",
        totalPrice: leg2Price,
        netPrice: Number((leg2Price * 0.82).toFixed(2)),
        payments: [],
        extraCharges: [],
        linkedId: linkCode,
        notes: (s.notes ? s.notes + '\n' : '') + `[SPLIT SEGMENT - LEG 2 FROM ${s.checkIn} STAY]`,
        createdAt: new Date().toISOString()
    };

    const leg2Collisions = leg2Room && isCalendarRowBooking(s.status, true)
        ? findRoomCollisions({
            bookingId: id,
            propertyId: curProp,
            checkIn: splitDate,
            checkOut: s.checkOut,
            roomIds: [leg2Room],
            includeCheckedOut: true,
            bookings: getStaff(),
            hotelRooms
        })
        : [];
    const isChosenOccupied = leg2Collisions.length > 0 || Boolean(
        chosenRoom && (window.isRoomOccupied
            ? window.isRoomOccupied(leg2Room, occForSplit)
            : Array.from(occForSplit).some(rId => String(rId).toUpperCase() === String(leg2Room).toUpperCase()))
    );
    if (isChosenOccupied) {
        if (window.closeModal) window.closeModal('split-modal');
        requestSwap({
            splitContext: {
                parentBooking: s,
                splitDate,
                targetRoom: leg2Room,
                leg1Update: {
                    checkOut: splitDate,
                    totalPrice: leg1Price,
                    netPrice: Number((leg1Price * 0.82).toFixed(2)),
                    linkedId: linkCode,
                    lastEditedAt: new Date().toISOString(),
                    notes: (s.notes ? s.notes + '\n' : '') + `[SPLIT SEGMENT - LEG 1 ENDS ${splitDate}]`
                },
                leg2Booking
            }
        });
        return;
    }

    try {
        const leg1Patch = {
            checkOut: splitDate,
            totalPrice: leg1Price,
            netPrice: Number((leg1Price * 0.82).toFixed(2)),
            linkedId: linkCode,
            lastEditedAt: new Date().toISOString(),
            notes: (s.notes ? s.notes + '\n' : '') + `[SPLIT SEGMENT - LEG 1 ENDS ${splitDate}]`
        };
        await updateDoc(doc(db, 'artifacts', appId, 'public', 'data', 'staff', id), leg1Patch);

        await setDoc(doc(db, 'artifacts', appId, 'public', 'data', 'staff', newLegId), leg2Booking);

        if (window.triggerAutoSync) {
            const types = collectBookingCategories([s, leg2Booking], [leg2Room]);
            const leg1Optimistic = { ...s, ...leg1Patch };
            window.triggerAutoSync(s.checkIn, s.checkOut, types, [leg1Optimistic, leg2Booking]);
        }

        if (window.closeModal) window.closeModal('split-modal');
        if (window.closeGuestModal) window.closeGuestModal(true);
        const leg2Label = leg2Room ? (getRoomDisplayName(leg2Room, hotelRooms) || leg2Room) : 'Same';
        customAlert("Split Complete", `Booking split successfully!\n\nLeg 1: ${s.checkIn} → ${splitDate}\nLeg 2: ${splitDate} → ${s.checkOut} (Room: ${leg2Label})\n\nLinked with code: ${linkCode}`);
    } catch (err) {
        console.error("Split Error:", err);
        customAlert("Split Error", err.message);
    }
};

// --------------------------------------------------------------------------
// 3. CONTIGUOUS RESERVATION MERGE ACTIONS
// --------------------------------------------------------------------------

let mergeState = null;

export const requestMerge = () => {
    const id = $('guest-id')?.value;
    if (!id) return;
    const cur = getStaff().find(x => x.id === id);
    if (!cur) return;

    const curProp = getPropId();
    const curInStr = String(cur.checkIn || '').trim();
    const curOutStr = String(cur.checkOut || '').trim();
    const curIn = parseYMD(curInStr);
    const curOut = parseYMD(curOutStr);
    const curRoomsNorm = getRooms(cur).map(normSwapRoom).filter(Boolean);

    const enriched = getStaff()
        .filter(s => {
            if (s.id === id || toCanonicalPropId(s.property) !== curProp) return false;
            const stLower = String(s.status || '').trim().toLowerCase();
            return !['cancelled', 'no-show', 'noshow'].includes(stLower);
        })
        .map(s => {
            const sInStr = String(s.checkIn || '').trim();
            const sOutStr = String(s.checkOut || '').trim();
            const sIn = parseYMD(sInStr);
            const sOut = parseYMD(sOutStr);
            const sRoomsNorm = getRooms(s).map(normSwapRoom).filter(Boolean);
            const sameRoom = curRoomsNorm.length > 0 && curRoomsNorm.some(r => sRoomsNorm.includes(r));
            const touches = sOutStr === curInStr || curOutStr === sInStr;
            const overlaps = sIn < curOut && curIn < sOut;

            let gapDays = 0;
            if (!overlaps && !touches) {
                gapDays = sOut < curIn
                    ? Math.round((curIn - sOut) / 86400000)
                    : Math.round((sIn - curOut) / 86400000);
            }

            const match = getMergeGuestMatch(cur, s);
            const isSameRoomB2bBackup = sameRoom && (touches || overlaps || gapDays <= 1);
            if (!match.isGuestMatch && !isSameRoomB2bBackup) return null;

            let score = 0;
            if (match.linked || match.sameBookId) score += 200;
            if (match.exactName) score += 160;
            if (match.sameEmail || match.samePhone) score += 130;
            if (match.fuzzyName) score += 90;
            if (sameRoom && (touches || overlaps)) score += 60;
            else if (touches) score += 40;
            else if (overlaps) score += 35;
            else if (sameRoom) score += 25;
            if (gapDays <= 2) score += 10;

            return { booking: s, sameRoom, touches, overlaps, gapDays, match, score };
        })
        .filter(Boolean)
        .sort((a, b) => {
            if (b.score !== a.score) return b.score - a.score;
            if (a.gapDays !== b.gapDays) return a.gapDays - b.gapDays;
            return String(a.booking.checkIn || '').localeCompare(String(b.booking.checkIn || ''));
        });

    if (enriched.length === 0) {
        return customAlert("No Bookings Found", "No matching guest stays, similar names, or back-to-back same-room bookings were found to merge.");
    }

    mergeState = {
        primaryId: id,
        candidates: enriched,
        selectedIds: new Set()
    };

    const summaryEl = $('merge-primary-summary');
    if (summaryEl) {
        const curName = `${cur.firstName || ''} ${cur.lastName || ''}`.trim() || 'GUEST';
        const curRoomLabel = getRooms(cur).filter(Boolean).join(', ') || 'UNASSIGNED';
        const stObj = getStatusObj(cur.status);
        summaryEl.innerHTML = `
            <div class="flex items-center justify-between gap-2">
                <div class="flex items-center gap-1.5 min-w-0">
                    <span class="px-1.5 py-0.5 rounded text-[9px] font-black uppercase" style="background:${stObj.bg};color:${stObj.txt};border:1px solid ${stObj.border}">${stObj.label}</span>
                    <span class="font-black text-slate-900 uppercase truncate">${escSwapHtml(curName)}</span>
                </div>
                <span class="px-1.5 py-0.5 rounded bg-slate-800 text-white text-[10px] font-black uppercase shrink-0">${escSwapHtml(curRoomLabel)}</span>
            </div>
            <div class="text-[10.5px] font-bold text-slate-600 mt-1 flex justify-between">
                <span>${curInStr} → ${curOutStr}</span>
                <span>฿${Number(cur.totalPrice || 0).toLocaleString()}</span>
            </div>
        `;
    }

    renderMergeCandidates();

    const m = $('merge-modal');
    if (m) {
        m.classList.add('active');
        m.style.display = 'flex';
    }
    if (window.lucide) window.lucide.createIcons();
};

function renderMergeCandidates() {
    if (!mergeState) return;
    const listEl = $('merge-candidates-list');
    if (!listEl) return;

    const hasSameRoomGuestChain = mergeState.candidates.some(c => c.sameRoom && c.match.isGuestMatch && (c.touches || c.overlaps));
    const quickBtn = hasSameRoomGuestChain
        ? `<button type="button" onclick="window.selectMergeSameRoomChain()" class="w-full py-1.5 px-2.5 bg-indigo-50 hover:bg-indigo-100 text-indigo-800 border border-indigo-200 rounded-lg text-[10px] font-black uppercase flex items-center justify-between cursor-pointer">
                <span>⚡ Select All Contiguous / Overlapping Stays in Same Room</span>
                <span>Select</span>
           </button>`
        : '';

    listEl.innerHTML = quickBtn + mergeState.candidates.map(item => {
        const c = item.booking;
        const m = item.match;
        const checked = mergeState.selectedIds.has(c.id);
        const stObj = getStatusObj(c.status);
        const rStr = getRooms(c).filter(Boolean).join(', ') || 'UNASSIGNED';
        const gName = `${c.firstName || ''} ${c.lastName || ''}`.trim() || 'GUEST';

        let tagHtml = '';
        if (m.exactName) {
            tagHtml += `<span class="px-1 py-0.2 rounded bg-blue-100 text-blue-800 text-[8.5px] font-black uppercase">SAME NAME</span>`;
        } else if (m.fuzzyName) {
            tagHtml += `<span class="px-1 py-0.2 rounded bg-sky-100 text-sky-800 text-[8.5px] font-black uppercase">SIMILAR NAME</span>`;
        } else if (m.linked || m.sameBookId) {
            tagHtml += `<span class="px-1 py-0.2 rounded bg-indigo-100 text-indigo-800 text-[8.5px] font-black uppercase">LINKED / BOOK ID</span>`;
        } else if (m.sameEmail || m.samePhone) {
            tagHtml += `<span class="px-1 py-0.2 rounded bg-cyan-100 text-cyan-800 text-[8.5px] font-black uppercase">${m.sameEmail ? 'SAME EMAIL' : 'SAME PHONE'}</span>`;
        } else {
            tagHtml += `<span class="px-1 py-0.2 rounded bg-orange-100 text-orange-900 text-[8.5px] font-black uppercase">SAME ROOM B2B (DIFF NAME)</span>`;
        }

        if (item.overlaps) {
            tagHtml += `<span class="px-1 py-0.2 rounded bg-purple-100 text-purple-800 text-[8.5px] font-black uppercase">OVERLAPS</span>`;
        } else if (item.touches) {
            tagHtml += `<span class="px-1 py-0.2 rounded bg-emerald-100 text-emerald-800 text-[8.5px] font-black uppercase">CONSECUTIVE</span>`;
        } else if (item.gapDays > 0) {
            tagHtml += `<span class="px-1 py-0.2 rounded bg-amber-100 text-amber-900 text-[8.5px] font-black uppercase">GAP: ${item.gapDays}D</span>`;
        }
        if (!item.sameRoom) {
            tagHtml += `<span class="px-1 py-0.2 rounded bg-slate-200 text-slate-700 text-[8.5px] font-black uppercase">DIFF ROOM</span>`;
        }

        return `
            <label class="flex items-start gap-2 border rounded-lg p-2 cursor-pointer transition-colors select-none ${
                checked ? 'border-indigo-500 bg-indigo-50/50' : (m.isGuestMatch ? 'border-slate-200 bg-white hover:bg-slate-50' : 'border-amber-200 bg-amber-50/20 hover:bg-amber-50')
            }">
                <input type="checkbox" value="${escSwapHtml(c.id)}" ${checked ? 'checked' : ''} onchange="window.recalcMergeSelection()" class="merge-cand-check mt-0.5 w-3.5 h-3.5 accent-indigo-600 cursor-pointer shrink-0">
                <div class="flex-1 min-w-0">
                    <div class="flex items-center justify-between gap-1.5">
                        <div class="flex items-center gap-1 min-w-0">
                            <span class="px-1 py-0.2 rounded text-[8.5px] font-black uppercase shrink-0" style="background:${stObj.bg};color:${stObj.txt};border:1px solid ${stObj.border}">${stObj.label}</span>
                            <span class="font-black text-slate-900 uppercase truncate">${escSwapHtml(gName)}</span>
                        </div>
                        <span class="font-black text-[10px] text-slate-700 shrink-0">[${escSwapHtml(rStr)}]</span>
                    </div>
                    <div class="flex items-center justify-between gap-2 text-[10px] font-bold text-slate-600 mt-0.5">
                        <span>${c.checkIn} → ${c.checkOut}</span>
                        <span>฿${Number(c.totalPrice || 0).toLocaleString()}</span>
                    </div>
                    <div class="flex flex-wrap gap-1 mt-1">${tagHtml}</div>
                </div>
            </label>
        `;
    }).join('');

    recalcMergeSelection();
}

export const selectMergeSameRoomChain = () => {
    if (!mergeState) return;
    const primary = getStaff().find(x => x.id === mergeState.primaryId);
    if (!primary) return;

    // Iteratively grow connected touching/overlapping stays in the same room matching same/similar guest or contact
    const inChain = [primary];
    const selected = new Set();
    const curRoomsNorm = getRooms(primary).map(normSwapRoom).filter(Boolean);

    let added = true;
    while (added) {
        added = false;
        for (const item of mergeState.candidates) {
            const b = item.booking;
            if (selected.has(b.id) || !item.match.isGuestMatch) continue;
            const bRooms = getRooms(b).map(normSwapRoom).filter(Boolean);
            const sameRoom = curRoomsNorm.length > 0 && curRoomsNorm.some(r => bRooms.includes(r));
            if (!sameRoom) continue;

            const bIn = parseYMD(b.checkIn);
            const bOut = parseYMD(b.checkOut);
            const connects = inChain.some(x => {
                const xIn = parseYMD(x.checkIn);
                const xOut = parseYMD(x.checkOut);
                return b.checkOut === x.checkIn || x.checkOut === b.checkIn || (bIn < xOut && xIn < bOut);
            });
            if (connects) {
                selected.add(b.id);
                inChain.push(b);
                added = true;
            }
        }
    }

    mergeState.selectedIds = selected;
    $$('.merge-cand-check').forEach(chk => { chk.checked = selected.has(chk.value); });
    recalcMergeSelection();
};

export function evaluateMergePlan(
    primary,
    chosen,
    allBookings = getStaff(),
    hotelRooms = getHotelRooms(),
    propertyId = getPropId()
) {
    const allStays = [primary, ...(chosen || [])].filter(Boolean);
    if (allStays.length === 0) {
        return {
            allStays: [], gaps: [], earliestIn: '', latestOut: '', totalCombined: 0, combinedNet: 0,
            resolvedStatus: 'future', primaryRooms: [], targetRooms: [], diffRooms: [],
            isConcurrentMultiBed: false, collisions: []
        };
    }

    const sorted = [...allStays].sort((a, b) => String(a.checkIn || '').localeCompare(String(b.checkIn || '')));
    const gaps = [];
    let runningMaxOut = sorted[0].checkOut || '';
    for (let i = 1; i < sorted.length; i++) {
        if (sorted[i].checkIn > runningMaxOut) {
            const gapNights = Math.round((parseYMD(sorted[i].checkIn) - parseYMD(runningMaxOut)) / 86400000);
            gaps.push(`${runningMaxOut} → ${sorted[i].checkIn} (${gapNights}d gap)`);
        }
        if (sorted[i].checkOut > runningMaxOut) runningMaxOut = sorted[i].checkOut;
    }

    const earliestIn = allStays.reduce((min, b) => (b.checkIn < min ? b.checkIn : min), primary.checkIn);
    const latestOut = allStays.reduce((max, b) => (b.checkOut > max ? b.checkOut : max), primary.checkOut);
    const totalCombined = Number(allStays.reduce((sum, b) => sum + (Number(b.totalPrice) || 0), 0).toFixed(2));
    const combinedNet = Number(allStays.reduce((sum, b) => sum + (Number(b.netPrice) || 0), 0).toFixed(2));

    const anyHere = allStays.some(b => String(b.status || '').trim().toLowerCase() === 'here');
    const primaryStLower = String(primary.status || '').trim().toLowerCase();
    const resolvedStatus = (anyHere && ['left', 'early out', 'future', 'new'].includes(primaryStLower)) ? 'here' : primary.status;

    const dedupeRooms = list => {
        const out = [];
        const seen = new Set();
        for (const r of (list || [])) {
            const raw = String(r || '').trim();
            if (!raw) continue;
            const resolved = resolveCanonicalRoomId(raw, hotelRooms) || raw;
            const norm = normSwapRoom(resolved);
            if (!norm || seen.has(norm)) continue;
            seen.add(norm);
            out.push(resolved);
        }
        return out;
    };

    const primaryRooms = dedupeRooms(getRooms(primary));
    const primaryNorms = new Set(primaryRooms.map(normSwapRoom));
    const allUniqueRooms = dedupeRooms(allStays.flatMap(b => getRooms(b)));

    const diffRooms = (chosen || []).filter(b => {
        const br = dedupeRooms(getRooms(b)).map(normSwapRoom);
        if (br.length === 0) return false;
        return primaryNorms.size === 0 || br.some(r => !primaryNorms.has(r));
    });

    let isConcurrentMultiBed = false;
    for (let i = 0; i < allStays.length && !isConcurrentMultiBed; i++) {
        for (let j = i + 1; j < allStays.length; j++) {
            const a = allStays[i], b = allStays[j];
            if (!datesOverlap(a.checkIn, a.checkOut, b.checkIn, b.checkOut)) continue;
            const rA = dedupeRooms(getRooms(a)).map(normSwapRoom);
            const rB = dedupeRooms(getRooms(b)).map(normSwapRoom);
            if (rA.length > 0 && rB.length > 0 && (rA.some(x => !rB.includes(x)) || rB.some(x => !rA.includes(x)))) {
                isConcurrentMultiBed = true;
                break;
            }
        }
    }

    const targetRooms = isConcurrentMultiBed
        ? allUniqueRooms
        : (primaryRooms.length > 0 ? primaryRooms : allUniqueRooms);

    const collisions = (targetRooms.length > 0 && isCalendarRowBooking(resolvedStatus, true))
        ? findRoomCollisions({
            excludeIds: allStays.map(b => b.id),
            propertyId,
            checkIn: earliestIn,
            checkOut: latestOut,
            roomIds: targetRooms,
            includeCheckedOut: true,
            bookings: allBookings,
            hotelRooms
        })
        : [];

    return {
        allStays,
        gaps,
        earliestIn,
        latestOut,
        totalCombined,
        combinedNet,
        resolvedStatus,
        primaryRooms,
        targetRooms,
        diffRooms,
        isConcurrentMultiBed,
        collisions
    };
}

export const recalcMergeSelection = () => {
    if (!mergeState) return;
    const checks = Array.from($$('.merge-cand-check') || []);
    mergeState.selectedIds = new Set(checks.filter(c => c.checked).map(c => c.value));

    const warnBox = $('merge-warning-box');
    const confirmBtn = $('merge-confirm-btn');
    const primary = getStaff().find(x => x.id === mergeState.primaryId);
    if (!primary) return;

    const chosen = mergeState.candidates
        .filter(c => mergeState.selectedIds.has(c.booking.id))
        .map(c => c.booking);

    if (chosen.length === 0) {
        if (confirmBtn) {
            confirmBtn.disabled = true;
            confirmBtn.innerText = 'Merge Selected';
        }
        if (warnBox) {
            warnBox.className = 'hidden';
            warnBox.innerHTML = '';
        }
        return;
    }

    const hotelRooms = getHotelRooms();
    const plan = evaluateMergePlan(primary, chosen, getStaff(), hotelRooms, getPropId());
    const targetRoomLabels = plan.targetRooms.map(r => getRoomDisplayName(r, hotelRooms) || r).join(', ') || 'Unassigned';

    if (confirmBtn) {
        confirmBtn.disabled = plan.collisions.length > 0;
        confirmBtn.innerText = `Merge (${chosen.length + 1} stays)`;
    }

    if (!warnBox) return;

    if (plan.collisions.length > 0) {
        const first = plan.collisions[0];
        warnBox.className = 'bg-rose-50 border-2 border-rose-500 rounded-lg p-2 text-[10.5px] font-bold text-rose-900 space-y-1';
        warnBox.innerHTML = `
            <div class="font-black uppercase text-rose-700">⛔ Room Collision Blocked</div>
            <div>Merging into <strong>${escSwapHtml(targetRoomLabels)}</strong> (${plan.earliestIn} → ${plan.latestOut}) overlaps <strong>${escSwapHtml(first.conflictGuest)}</strong> in <strong>${escSwapHtml(first.roomDisplay)}</strong> (${first.conflictingBooking.checkIn} → ${first.conflictingBooking.checkOut}).</div>
            <div class="text-[10px] text-rose-800">Use Swap (↔) to free the bed, or link these stays with a Link Code instead of merging.</div>
        `;
    } else if (plan.gaps.length > 0) {
        warnBox.className = 'bg-rose-50 border-2 border-rose-400 rounded-lg p-2 text-[10.5px] font-bold text-rose-900 space-y-1';
        warnBox.innerHTML = `
            <div class="font-black uppercase text-rose-700">⚠️ Date Gap Warning</div>
            <div>Merging non-consecutive stays leaves unmerged nights in between: <strong>${escSwapHtml(plan.gaps.join(', '))}</strong>. Select the intermediate bookings too if this stay is consecutive.</div>
            <div class="text-[10px] text-slate-700">Result: ${plan.earliestIn} → ${plan.latestOut} • Rooms: ${escSwapHtml(targetRoomLabels)} • Total: ฿${plan.totalCombined.toLocaleString()}</div>
        `;
    } else if (plan.isConcurrentMultiBed) {
        warnBox.className = 'bg-indigo-50 border border-indigo-300 rounded-lg p-2 text-[10.5px] font-bold text-indigo-900 space-y-1';
        warnBox.innerHTML = `
            <div class="font-black uppercase text-indigo-800">Multi-Bed Group Merge</div>
            <div>Preserves all ${plan.targetRooms.length} assigned rooms (<strong>${escSwapHtml(targetRoomLabels)}</strong>) across <strong>${plan.earliestIn} → ${plan.latestOut}</strong> • Combined Total: <strong>฿${plan.totalCombined.toLocaleString()}</strong></div>
        `;
    } else if (plan.diffRooms.length > 0) {
        warnBox.className = 'bg-amber-50 border border-amber-300 rounded-lg p-2 text-[10.5px] font-bold text-amber-900 space-y-1';
        warnBox.innerHTML = `
            <div class="font-black uppercase text-amber-800">Different Room Selected</div>
            <div>Selected stays span different rooms. Combined stay (${plan.earliestIn} → ${plan.latestOut}, ฿${plan.totalCombined.toLocaleString()}) will consolidate into <strong>${escSwapHtml(targetRoomLabels)}</strong>. (If the guest switched rooms mid-stay, use Link Code instead.)</div>
        `;
    } else {
        warnBox.className = 'bg-emerald-50 border border-emerald-200 rounded-lg p-2 text-[10.5px] font-bold text-emerald-800';
        warnBox.innerHTML = `Ready: Consolidates ${plan.allStays.length} stays into <strong>${plan.earliestIn} → ${plan.latestOut}</strong> • Room: <strong>${escSwapHtml(targetRoomLabels)}</strong> • Combined Total: <strong>฿${plan.totalCombined.toLocaleString()}</strong>`;
    }
};

const buildMergeRecordNote = (primary, absorbed) => {
    const clean = v => String(v || '').trim();
    const sameCI = (a, b) => clean(a).toUpperCase() === clean(b).toUpperCase();

    const pName = clean(`${primary?.firstName || ''} ${primary?.lastName || ''}`).replace(/\s+/g, ' ');
    const aName = clean(`${absorbed?.firstName || ''} ${absorbed?.lastName || ''}`).replace(/\s+/g, ' ');
    const pRoom = getRooms(primary).filter(Boolean).join(', ') || clean(primary?.room);
    const aRoom = getRooms(absorbed).filter(Boolean).join(', ') || clean(absorbed?.room) || 'Unassigned';

    const lines = [
        `[MERGED WITH BOOKING ${absorbed.bookId || absorbed.id} on ${new Date().toLocaleDateString('en-GB')}]`,
        `• Absorbed Dates: ${absorbed.checkIn} to ${absorbed.checkOut}`,
        `• Absorbed Room: ${aRoom}` + (!sameCI(aRoom, pRoom) && pRoom ? ` (Primary: ${pRoom})` : ''),
        `• Absorbed Total: ฿${absorbed.totalPrice || 0}` + (absorbed.netPrice ? ` (Net: ฿${absorbed.netPrice})` : '')
    ];

    if (aName && !sameCI(aName, pName)) lines.push(`• Diff Name Spelling: ${aName}`);
    if (clean(absorbed?.phone) && clean(absorbed.phone).replace(/\D/g, '') !== clean(primary?.phone).replace(/\D/g, '')) {
        lines.push(`• Diff Phone: ${clean(absorbed.phone)}`);
    }
    if (clean(absorbed?.email) && !sameCI(absorbed.email, primary?.email)) {
        lines.push(`• Diff Email: ${clean(absorbed.email)}`);
    }
    if (clean(absorbed?.country) && !sameCI(absorbed.country, primary?.country)) {
        lines.push(`• Diff Country: ${clean(absorbed.country)}`);
    }
    if (clean(absorbed?.source) && !sameCI(absorbed.source, primary?.source)) {
        lines.push(`• Diff Source: ${clean(absorbed.source)}`);
    }
    if (clean(absorbed?.bookedType) && !sameCI(absorbed.bookedType, primary?.bookedType)) {
        lines.push(`• Diff Room Type: ${clean(absorbed.bookedType)}`);
    }
    if (absorbed?.pax && Number(absorbed.pax) !== Number(primary?.pax || 1)) {
        lines.push(`• Diff PAX: ${absorbed.pax}`);
    }
    if (clean(absorbed?.notes)) {
        lines.push(`• Absorbed Notes: ${clean(absorbed.notes)}`);
    }

    return '\n\n' + lines.join('\n');
};

export const confirmMerge = async () => {
    if (window.currentUserRole === 'staff') return;
    if (!mergeState || mergeState.selectedIds.size === 0) return;

    const id = mergeState.primaryId;
    const primary = getStaff().find(x => x.id === id);
    const absorbedList = Array.from(mergeState.selectedIds)
        .map(tid => getStaff().find(x => x.id === tid))
        .filter(Boolean)
        .sort((a, b) => String(a.checkIn || '').localeCompare(String(b.checkIn || '')));

    if (!primary || absorbedList.length === 0) return;

    const btn = $('merge-confirm-btn');
    if (btn) { btn.disabled = true; btn.innerText = 'MERGING...'; }

    const allStays = [primary, ...absorbedList];
    const combinedPayments = allStays.flatMap(b => Array.isArray(b.payments) ? b.payments : []);
    const combinedCharges = allStays.flatMap(b => Array.isArray(b.extraCharges) ? b.extraCharges : []);
    const hotelRooms = getHotelRooms();
    const plan = evaluateMergePlan(primary, absorbedList, getStaff(), hotelRooms, getPropId());
    const {
        earliestIn,
        latestOut,
        totalCombined: combinedTotal,
        combinedNet,
        resolvedStatus,
        targetRooms,
        collisions: mergeCollisions
    } = plan;

    if (mergeCollisions.length > 0) {
        const first = mergeCollisions[0];
        if (btn) { btn.disabled = false; btn.innerText = `Merge (${allStays.length} stays)`; }
        return customAlert(
            "Room Overlap Blocked",
            `Cannot merge stays into Room ${first.roomDisplay} from ${earliestIn} to ${latestOut}.\n\n${first.conflictGuest} already occupies Room ${first.roomDisplay} (${first.conflictingBooking.checkIn} → ${first.conflictingBooking.checkOut}).`
        );
    }

    const fillPhone = primary.phone || absorbedList.map(b => b.phone).find(Boolean) || '';
    const fillEmail = primary.email || absorbedList.map(b => b.email).find(Boolean) || '';
    const fillCountry = primary.country || absorbedList.map(b => b.country).find(Boolean) || '';

    const mergeNotes = absorbedList.map(absorbed => buildMergeRecordNote(primary, absorbed)).join('');

    const now = new Date().toISOString();
    const userEmail = (window.currentUserEmail || 'admin').toUpperCase();
    const auditLog = Array.isArray(primary.auditLog) ? [...primary.auditLog] : [];
    auditLog.push({
        ts: now,
        user: userEmail,
        msg: `Merged ${absorbedList.length} stay(s) (${absorbedList.map(a => a.bookId || a.id).join(', ')}) -> ${earliestIn} to ${latestOut}`
    });

    try {
        const stripeCarry = allStays.find(b => b.stripePaymentMethodId && b.stripeCustomerId) || null;
        const holdCarry = allStays.find(b => b.stripeActiveHold?.paymentIntentId)?.stripeActiveHold || null;
        const otaCardCarry = allStays.find(b => b.otaCardMeta)?.otaCardMeta || null;
        const tokenCarry = primary.stripeGuaranteeToken || allStays.find(b => b.stripeGuaranteeToken)?.stripeGuaranteeToken || '';

        const mergedPrimaryPatch = {
            checkIn: earliestIn,
            checkOut: latestOut,
            status: resolvedStatus,
            phone: fillPhone,
            email: fillEmail,
            country: fillCountry,
            rooms: targetRooms,
            room: targetRooms[0] || '',
            totalPrice: combinedTotal,
            netPrice: combinedNet,
            payments: combinedPayments,
            extraCharges: combinedCharges,
            extended: true,
            ...(stripeCarry ? {
                stripeCustomerId: stripeCarry.stripeCustomerId,
                stripePaymentMethodId: stripeCarry.stripePaymentMethodId,
                stripeCard: stripeCarry.stripeCard || null
            } : {}),
            ...(holdCarry ? { stripeActiveHold: holdCarry } : {}),
            ...(otaCardCarry ? { otaCardMeta: otaCardCarry } : {}),
            ...(tokenCarry ? { stripeGuaranteeToken: tokenCarry } : {}),
            notes: ((primary.notes || '') + mergeNotes).trim(),
            lastEditedAt: now,
            lastEditedBy: userEmail,
            auditLog
        };
        const batch = writeBatch(db);
        batch.update(doc(db, 'artifacts', appId, 'public', 'data', 'staff', id), mergedPrimaryPatch);

        const absorbedIds = absorbedList.map(a => a.id).filter(Boolean);
        absorbedList.forEach(absorbed => {
            batch.delete(doc(db, 'artifacts', appId, 'public', 'data', 'staff', absorbed.id));
        });

        await batch.commit();

        if (window.triggerAutoSync && (allStays.some(b => isOccupyingBooking(b.status, true)) || isOccupyingBooking(resolvedStatus, true))) {
            const types = collectBookingCategories(allStays, targetRooms);
            const primaryOptimistic = { ...primary, ...mergedPrimaryPatch };
            if (types.length > 0) window.triggerAutoSync(earliestIn, latestOut, types, primaryOptimistic, absorbedIds);
        }

        mergeState = null;
        if (window.closeModal) window.closeModal('merge-modal');
        if (window.closeGuestModal) window.closeGuestModal(true);
        customAlert("Merge Complete", `Merged ${allStays.length} stays into ${primary.bookId || id}!\n\nNew Stay: ${earliestIn} to ${latestOut}\nTotal: ฿${combinedTotal.toLocaleString()}`);
    } catch (err) {
        console.error("Merge Error:", err);
        customAlert("Merge Error", err.message);
        if (btn) { btn.disabled = false; btn.innerText = 'Merge Selected'; }
    }
};

// --------------------------------------------------------------------------
// 4. EARLY DEPARTURE & REVERSAL CONTROLLERS
// --------------------------------------------------------------------------

let currentEcoBooking = null;

function calculateStayMath(booking, targetOutDate) {
    const originalOut = (booking.earlyCheckout && booking.earlyCheckout.originalCheckOut)
        ? booking.earlyCheckout.originalCheckOut
        : booking.checkOut;

    const originalTotal = (booking.earlyCheckout && booking.earlyCheckout.originalTotalPrice !== undefined)
        ? booking.earlyCheckout.originalTotalPrice
        : (parseFloat(booking.totalPrice) || 0);

    const inMs = parseYMD(booking.checkIn);
    const origOutMs = parseYMD(originalOut);
    const targetOutMs = parseYMD(targetOutDate);

    const totalNights = Math.max(1, Math.round((origOutMs - inMs) / 86400000));
    const stayedNights = Math.max(0, Math.round((targetOutMs - inMs) / 86400000));
    const unstayedNights = Math.max(0, totalNights - stayedNights);

    const existingOtherCharges = (Array.isArray(booking.extraCharges) ? booking.extraCharges : [])
        .filter(c => !c.desc?.includes('EARLY DEPARTURE PENALTY'))
        .reduce((sum, c) => sum + (parseFloat(c.amt || c.amount || 0) || 0), 0);

    const originalRoomPrice = Math.max(0, originalTotal - existingOtherCharges);

    let stayedAmt = 0;
    let unstayedAmt = 0;
    const hasItemized = Array.isArray(booking.nightlyRates) && booking.nightlyRates.length > 0;

    if (hasItemized) {
        stayedAmt = booking.nightlyRates
            .filter(r => r.date >= booking.checkIn && r.date < targetOutDate)
            .reduce((sum, r) => sum + (parseFloat(r.rate) || 0), 0);
        unstayedAmt = booking.nightlyRates
            .filter(r => r.date >= targetOutDate && r.date < originalOut)
            .reduce((sum, r) => sum + (parseFloat(r.rate) || 0), 0);
        stayedAmt = Number(stayedAmt.toFixed(2));
        unstayedAmt = Number(unstayedAmt.toFixed(2));
    } else {
        const avg = originalRoomPrice / totalNights;
        stayedAmt = Number((avg * stayedNights).toFixed(2));
        unstayedAmt = Number((originalRoomPrice - stayedAmt).toFixed(2));
    }

    return {
        originalOut,
        originalTotal,
        originalRoomPrice,
        existingOtherCharges,
        totalNights,
        stayedNights,
        unstayedNights,
        stayedAmt,
        unstayedAmt,
        hasItemized
    };
}

export const requestEarlyCheckout = () => {
    const id = $('guest-id')?.value;
    if (!id) return;
    const s = getStaff().find(x => x.id === id);
    if (!s) return;

    currentEcoBooking = s;

    const todayStr = getLocalYMD(new Date());
    const originalOut = (s.earlyCheckout && s.earlyCheckout.originalCheckOut) ? s.earlyCheckout.originalCheckOut : s.checkOut;

    if ($('eco-guest-name')) $('eco-guest-name').innerText = `${s.firstName || ''} ${s.lastName || 'GUEST'}`.trim();
    if ($('eco-booking-id')) $('eco-booking-id').innerText = s.bookId || s.id;
    if ($('eco-stay-dates')) $('eco-stay-dates').innerText = `${s.checkIn} → ${originalOut}`;

    const origTotal = (s.earlyCheckout && s.earlyCheckout.originalTotalPrice !== undefined) ? s.earlyCheckout.originalTotalPrice : (parseFloat(s.totalPrice) || 0);
    if ($('eco-orig-total')) $('eco-orig-total').innerText = `฿${origTotal.toLocaleString()}`;

    const dateInput = $('eco-date');
    if (dateInput) {
        dateInput.min = s.checkIn;
        const maxDate = new Date(originalOut + "T12:00:00Z");
        maxDate.setUTCDate(maxDate.getUTCDate() - 1);
        dateInput.max = maxDate.toISOString().split('T')[0];

        if (todayStr >= s.checkIn && todayStr < originalOut) {
            dateInput.value = todayStr;
        } else {
            const nextDay = new Date(s.checkIn + "T12:00:00Z");
            nextDay.setUTCDate(nextDay.getUTCDate() + 1);
            dateInput.value = nextDay.toISOString().split('T')[0];
        }
    }

    recalcEarlyCheckoutModal();

    const m = $('early-checkout-modal');
    if (m) {
        m.classList.add('active');
        m.style.display = 'flex';
    }
    if (window.lucide && typeof window.lucide.createIcons === 'function') window.lucide.createIcons();
};

export const recalcEarlyCheckoutModal = () => {
    if (!currentEcoBooking) return;
    const targetOut = $('eco-date')?.value;
    if (!targetOut) return;

    const math = calculateStayMath(currentEcoBooking, targetOut);

    if ($('eco-stayed-nts')) $('eco-stayed-nts').innerText = math.stayedNights;
    if ($('eco-stayed-amt')) $('eco-stayed-amt').innerText = `฿${math.stayedAmt.toLocaleString()}`;
    if ($('eco-unstayed-nts')) $('eco-unstayed-nts').innerText = math.unstayedNights;
    if ($('eco-unstayed-amt')) $('eco-unstayed-amt').innerText = `฿${math.unstayedAmt.toLocaleString()}`;
    if ($('eco-rate-note')) $('eco-rate-note').innerText = math.hasItemized ? 'Calculated using itemized daily rates' : 'Calculated using average daily rate';
    if ($('eco-btn-refund-sub')) $('eco-btn-refund-sub').innerText = `Deduct ฿${math.unstayedAmt.toLocaleString()}`;
    if ($('eco-btn-penalty-sub')) $('eco-btn-penalty-sub').innerText = `Itemize ฿${math.unstayedAmt.toLocaleString()} fee`;
};

export const confirmEarlyCheckout = async (mode) => {
    if (!currentEcoBooking) return;
    const targetOut = $('eco-date')?.value;
    if (!targetOut) return;

    const id = currentEcoBooking.id;
    const s = getStaff().find(x => x.id === id) || currentEcoBooking;
    const math = calculateStayMath(s, targetOut);
    const todayStr = getLocalYMD(new Date());

    const extraCharges = (Array.isArray(s.extraCharges) ? [...s.extraCharges] : [])
        .filter(c => !c.desc?.includes('EARLY DEPARTURE PENALTY'));

    let newTotalPrice = 0;
    let penaltyId = null;

    if (mode === 'refund') {
        newTotalPrice = Number((math.stayedAmt + math.existingOtherCharges).toFixed(2));
    } else {
        penaltyId = 'ec_penalty_' + Date.now();
        extraCharges.push({
            id: penaltyId,
            desc: `EARLY DEPARTURE PENALTY (${math.unstayedNights} NT${math.unstayedNights === 1 ? '' : 'S'})`,
            amount: math.unstayedAmt,
            amt: math.unstayedAmt,
            date: targetOut
        });
        newTotalPrice = Number((math.stayedAmt + math.unstayedAmt + math.existingOtherCharges).toFixed(2));
    }

    const earlySnapshot = {
        originalCheckOut: math.originalOut,
        originalTotalPrice: math.originalTotal,
        departureDate: targetOut,
        stayedNights: math.stayedNights,
        unstayedNights: math.unstayedNights,
        stayedAmount: math.stayedAmt,
        unstayedAmount: math.unstayedAmt,
        mode,
        penaltyId,
        ts: new Date().toISOString()
    };

    const noteMsg = `\n[EARLY CHECKOUT on ${todayStr}] Departed on ${targetOut} (${math.unstayedNights} nts early, original departure: ${math.originalOut}). ` +
        (mode === 'refund'
            ? `Deducted ฿${math.unstayedAmt.toLocaleString()} unstayed room charges. New Folio Total: ฿${newTotalPrice.toLocaleString()}.`
            : `Kept full charge of ฿${newTotalPrice.toLocaleString()} (฿${math.stayedAmt.toLocaleString()} room + ฿${math.unstayedAmt.toLocaleString()} penalty fee).`);

    const updatedNotes = ((s.notes || '') + noteMsg).trim();

    try {
        const prevCheckOut = s.checkOut;
        const ecoPatch = {
            checkOut: targetOut,
            status: 'early out',
            totalPrice: newTotalPrice,
            extraCharges,
            earlyCheckout: earlySnapshot,
            notes: updatedNotes,
            lastEditedAt: new Date().toISOString()
        };
        await updateDoc(doc(db, 'artifacts', appId, 'public', 'data', 'staff', id), ecoPatch);

        if (window.triggerAutoSync) {
            const types = collectBookingCategories([s]);
            const syncEnd = (prevCheckOut && prevCheckOut > math.originalOut) ? prevCheckOut : math.originalOut;
            window.triggerAutoSync(targetOut, syncEnd, types, { ...s, ...ecoPatch });
        }

        s.checkOut = targetOut;
        s.status = 'early out';
        s.totalPrice = newTotalPrice;
        s.extraCharges = extraCharges;
        s.earlyCheckout = earlySnapshot;
        s.notes = updatedNotes;
        window.activeExtraCharges = [...extraCharges];

        const staffList = window.staff || [];
        const staffIdx = staffList.findIndex(x => x.id === id);
        if (staffIdx > -1) {
            staffList[staffIdx] = { ...s };
        }

        if (window.closeModal) window.closeModal('early-checkout-modal');
        if (window.openGuestModal) window.openGuestModal(s);
        if ($('guest-notes')) $('guest-notes').value = updatedNotes;
        if (window.renderExtraCharges) window.renderExtraCharges();
        if (window.calcFinancials) window.calcFinancials();

        if (window.showToast) {
            window.showToast(
                "Early Checkout",
                `Departed on ${targetOut}. ${mode === 'refund' ? `Deducted ฿${math.unstayedAmt.toLocaleString()}` : `Itemized ฿${math.unstayedAmt.toLocaleString()} penalty fee`}.`
            );
        }
    } catch (err) {
        console.error("Early Checkout Error:", err);
        customAlert("Error", "Error processing early checkout: " + err.message);
    }
};

export const undoEarlyCheckout = async () => {
    const id = $('guest-id')?.value;
    if (!id) return;
    const s = getStaff().find(x => x.id === id);
    if (!s || !s.earlyCheckout) return;

    const originalOut = s.earlyCheckout.originalCheckOut;
    const originalTotal = s.earlyCheckout.originalTotalPrice !== undefined ? s.earlyCheckout.originalTotalPrice : s.totalPrice;
    const penaltyId = s.earlyCheckout.penaltyId;
    const rL = s.rooms || [s.room];

    const hotelRooms = getHotelRooms();
    const revertCollisions = findRoomCollisions({
        bookingId: id,
        propertyId: s.property || window.currentPropertyId,
        checkIn: s.checkOut,
        checkOut: originalOut,
        roomIds: rL,
        includeCheckedOut: true,
        hotelRooms
    });
    if (revertCollisions.length > 0) {
        const c = revertCollisions[0];
        return customAlert(
            "Collision Detected",
            `Cannot revert early checkout. Room ${c.roomDisplay || getRoomDisplayName(c.roomId, hotelRooms) || c.roomId} is already occupied (${c.conflictGuest || 'another guest'}) between ${s.checkOut} and ${originalOut}.`
        );
    }

    const todayStr = getLocalYMD(new Date());

    const extraCharges = (Array.isArray(s.extraCharges) ? [...s.extraCharges] : [])
        .filter(c => c.id !== penaltyId && !c.desc?.includes('EARLY DEPARTURE PENALTY'));

    const revertMsg = `\n[EARLY CHECKOUT REVERTED on ${todayStr}] Restored original departure ${originalOut} and total ฿${originalTotal.toLocaleString()}.`;
    const updatedNotes = ((s.notes || '') + revertMsg).trim();

    try {
        const prevCheckOut = s.checkOut;
        const undoPatch = {
            checkOut: originalOut,
            status: 'here',
            totalPrice: originalTotal,
            extraCharges,
            earlyCheckout: null,
            notes: updatedNotes,
            lastEditedAt: new Date().toISOString()
        };
        await updateDoc(doc(db, 'artifacts', appId, 'public', 'data', 'staff', id), undoPatch);

        if (window.triggerAutoSync) {
            const types = collectBookingCategories([s]);
            window.triggerAutoSync(prevCheckOut, originalOut, types, { ...s, ...undoPatch });
        }

        s.checkOut = originalOut;
        s.status = 'here';
        s.totalPrice = originalTotal;
        s.extraCharges = extraCharges;
        s.earlyCheckout = null;
        s.notes = updatedNotes;
        window.activeExtraCharges = [...extraCharges];

        const staffList = window.staff || [];
        const staffIdx = staffList.findIndex(x => x.id === id);
        if (staffIdx > -1) {
            staffList[staffIdx] = { ...s };
        }

        if (window.openGuestModal) window.openGuestModal(s);
        if ($('guest-notes')) $('guest-notes').value = updatedNotes;
        if (window.renderExtraCharges) window.renderExtraCharges();
        if (window.calcFinancials) window.calcFinancials();

        if (window.showToast) {
            window.showToast("Restored", `Early checkout reverted. Stay restored to ${originalOut}.`);
        }
    } catch (err) {
        console.error("Undo Early Checkout Error:", err);
        customAlert("Error", "Error reverting early checkout: " + err.message);
    }
};

// --------------------------------------------------------------------------
// 5. ROOM SWAP & CHAIN REARRANGER ENGINE
// --------------------------------------------------------------------------

let swapSim = null;

function cloneSwapSimSnapshot() {
    if (!swapSim) return null;
    return {
        bookings: JSON.parse(JSON.stringify(swapSim.bookings)),
        queue: JSON.parse(JSON.stringify(swapSim.queue)),
        activeTarget: swapSim.activeTarget ? JSON.parse(JSON.stringify(swapSim.activeTarget)) : null,
        movesLog: JSON.parse(JSON.stringify(swapSim.movesLog)),
        selectedMerges: Array.from(swapSim.selectedMerges),
        lastAutoReturnMove: swapSim.lastAutoReturnMove ? { ...swapSim.lastAutoReturnMove } : null
    };
}

function restoreSwapSimSnapshot(snap) {
    if (!swapSim || !snap) return;
    swapSim.bookings = snap.bookings;
    swapSim.queue = snap.queue;
    swapSim.activeTarget = snap.activeTarget;
    swapSim.movesLog = snap.movesLog;
    swapSim.selectedMerges = new Set(snap.selectedMerges || []);
    swapSim.lastAutoReturnMove = snap.lastAutoReturnMove || null;
    swapSim.hereConfirmed = false;
}

function getSimConflicts(roomId, checkIn, checkOut, excludeBookingId = '') {
    const targetNorm = normSwapRoom(roomId);
    if (!targetNorm || targetNorm === '__PLACING__' || !swapSim) return [];

    const inMs = parseYMD(checkIn);
    const outMs = parseYMD(checkOut);
    const out = [];

    Object.values(swapSim.bookings).forEach(b => {
        if (!b || b.id === excludeBookingId) return;
        if (!isCalendarRoomBooking(b.status)) return;
        if (inMs >= parseYMD(b.checkOut) || outMs <= parseYMD(b.checkIn)) return;

        const slots = Array.isArray(b.rooms) ? b.rooms : (b.room ? [b.room] : []);
        const slotIdx = slots.findIndex(rm => normSwapRoom(rm) === targetNorm);
        if (slotIdx !== -1) {
            out.push({ booking: b, slotIdx });
        }
    });

    return out;
}

function getSimAdjacentMerges() {
    if (!swapSim) return [];
    const movedIds = Array.from(new Set(swapSim.movesLog.map(m => m.bookingId)));
    const pairs = [];
    const seenPairs = new Set();

    movedIds.forEach(mId => {
        const mBook = swapSim.bookings[mId];
        if (!mBook || !isCalendarRoomBooking(mBook.status)) return;
        const mRooms = (mBook.rooms || []).map(normSwapRoom).filter(r => r && r !== '__PLACING__');
        const mIn = String(mBook.checkIn || '').trim();
        const mOut = String(mBook.checkOut || '').trim();

        mRooms.forEach(rNorm => {
            const splitParentId = swapSim.splitSeed?.parentBooking?.id || '';
            const splitLeg2Id = swapSim.splitSeed?.leg2Booking?.id || '';
            Object.values(swapSim.bookings).forEach(other => {
                if (!other || other.id === mBook.id) return;
                if (splitParentId && splitLeg2Id && (
                    (mBook.id === splitParentId && other.id === splitLeg2Id) ||
                    (mBook.id === splitLeg2Id && other.id === splitParentId)
                )) return;
                if (!isCalendarRoomBooking(other.status)) return;
                const oRooms = (other.rooms || []).map(normSwapRoom).filter(r => r && r !== '__PLACING__');
                if (!oRooms.includes(rNorm)) return;

                const oIn = String(other.checkIn || '').trim();
                const oOut = String(other.checkOut || '').trim();
                const isAdj = oOut === mIn || mOut === oIn;
                if (!isAdj) return;
                if (!isSameSwapGuest(mBook, other)) return;

                const key = [mBook.id, other.id].sort().join('__');
                if (seenPairs.has(key)) return;
                seenPairs.add(key);

                const first = mIn <= oIn ? mBook : other;
                const second = first.id === mBook.id ? other : mBook;
                const rawRm = (mBook.rooms || []).find(rm => normSwapRoom(rm) === rNorm) || rNorm;
                const roomLabel = getRoomDisplayName(rawRm, getHotelRooms()) || rawRm;
                pairs.push({ key, first, second, roomLabel });
            });
        });
    });

    return pairs.sort((a, b) => String(a.first.checkIn || '').localeCompare(String(b.first.checkIn || '')));
}

function classifySwapTargetRooms() {
    if (!swapSim || !swapSim.activeTarget) return [];
    const { bookingId, slotIdx, fromRoom } = swapSim.activeTarget;
    const activeBooking = swapSim.bookings[bookingId];
    if (!activeBooking) return [];

    const fromNorm = normSwapRoom(fromRoom);
    const activeCategory = getRoomCategory(fromRoom) || activeBooking.bookedType || '';
    const hotelRooms = getHotelRooms().filter(r => !r.inactive && r.id);
    const otherOwnRooms = (activeBooking.rooms || [])
        .filter((_, i) => i !== slotIdx)
        .map(normSwapRoom)
        .filter(Boolean);

    return hotelRooms
        .filter(hr => {
            const hrNorm = normSwapRoom(hr.id);
            if (fromNorm && hrNorm === fromNorm) return false;
            if (otherOwnRooms.includes(hrNorm)) return false;
            return true;
        })
        .map(hr => {
            const conflicts = getSimConflicts(hr.id, activeBooking.checkIn, activeBooking.checkOut, activeBooking.id);
            const hrCat = hr.category || hr.type || '';
            const sameCat = !activeCategory || !hrCat || hrCat.toLowerCase() === activeCategory.toLowerCase();

            let kind = 'free';
            let canReturnToFrom = false;
            if (conflicts.length === 1 && fromNorm) {
                const occBook = conflicts[0].booking;
                const backConflicts = getSimConflicts(fromRoom, occBook.checkIn, occBook.checkOut, occBook.id)
                    .filter(c => c.booking.id !== activeBooking.id);
                if (backConflicts.length === 0) {
                    kind = 'swap1';
                    canReturnToFrom = true;
                } else {
                    kind = 'cascade';
                }
            } else if (conflicts.length >= 1) {
                kind = 'cascade';
            }

            // Detect adjacent same-guest stay in target room
            const hrNorm = normSwapRoom(hr.id);
            const activeIn = String(activeBooking.checkIn || '').trim();
            const activeOut = String(activeBooking.checkOut || '').trim();
            const adjGuest = Object.values(swapSim.bookings).find(b => {
                if (!b || b.id === activeBooking.id || !isCalendarRoomBooking(b.status)) return false;
                if (!(b.rooms || []).map(normSwapRoom).includes(hrNorm)) return false;
                const bIn = String(b.checkIn || '').trim();
                const bOut = String(b.checkOut || '').trim();
                const isAdj = bOut === activeIn || activeOut === bIn;
                if (!isAdj) return false;
                return isSameSwapGuest(activeBooking, b);
            });

            return {
                room: hr,
                hrCat,
                sameCat,
                conflicts,
                kind,
                canReturnToFrom,
                adjGuest
            };
        })
        .sort((a, b) => {
            if (a.sameCat !== b.sameCat) return a.sameCat ? -1 : 1;
            const rank = { free: 0, swap1: 1, cascade: 2 };
            const rDiff = (rank[a.kind] ?? 3) - (rank[b.kind] ?? 3);
            if (rDiff !== 0) return rDiff;
            return a.conflicts.length - b.conflicts.length;
        });
}

function renderSwapModal() {
    const body = $('swap-modal-body');
    const footerRight = $('swap-footer-right');
    const undoBtn = $('swap-undo-btn');
    if (!body || !footerRight || !swapSim) return;

    if (undoBtn) {
        undoBtn.classList.toggle('hidden', swapSim.history.length === 0);
    }

    // Mode A: Picking room for activeTarget
    if (swapSim.activeTarget) {
        const { bookingId, slotIdx, fromRoom, suggestedFallback } = swapSim.activeTarget;
        const activeBooking = swapSim.bookings[bookingId];
        if (!activeBooking) return;

        const stObj = getStatusObj(activeBooking.status);
        const guestName = `${activeBooking.firstName || ''} ${activeBooking.lastName || ''}`.trim() || 'GUEST';
        const roomsList = activeBooking.rooms || [];
        const q = String(swapSim.searchTerm || '').trim().toUpperCase();
        const isChainInProgress = swapSim.movesLog.length > 0 || swapSim.queue.length > 0 || Boolean(swapSim.splitSeed);
        const hotelRooms = getHotelRooms();
        const labelFor = rid => rid ? (getRoomDisplayName(rid, hotelRooms) || rid) : 'UNASSIGNED';
        const candidates = classifySwapTargetRooms()
            .filter(c => isChainInProgress || c.kind !== 'free')
            .filter(c => {
                if (!q) return true;
                const dispLabel = getRoomDisplayName(c.room, hotelRooms);
                const hay = `${dispLabel} ${c.room.id} ${c.hrCat} ${c.conflicts.map(x => `${x.booking.firstName} ${x.booking.lastName}`).join(' ')}`.toUpperCase();
                return hay.includes(q);
            });

        let slotHtml = '';
        if (roomsList.length > 1 && swapSim.movesLog.length === 0) {
            slotHtml = `
                <div class="flex items-center gap-1 mt-1.5 flex-wrap">
                    <span class="text-[10px] font-black uppercase text-slate-500">Room Slot:</span>
                    ${roomsList.map((rm, i) => `
                        <button type="button" onclick="window.selectSwapSlot(${i})" class="px-2 py-0.5 rounded text-[10px] font-black uppercase border cursor-pointer ${
                            i === slotIdx ? 'bg-cyan-600 text-white border-cyan-700' : 'bg-white text-slate-700 border-slate-300 hover:bg-slate-100'
                        }">${escSwapHtml(labelFor(rm))}</button>
                    `).join('')}
                </div>
            `;
        }

        const queueBanner = swapSim.queue.length > 0 || swapSim.movesLog.length > 0
            ? `<div class="bg-amber-50 border border-amber-300 rounded-lg p-2">
                    <div class="flex justify-between items-center text-[10px] font-black uppercase text-amber-900">
                        <span>Needs Placement (${swapSim.queue.length + 1} remaining)</span>
                        <span>${swapSim.movesLog.length} move(s) staged</span>
                    </div>
                    <div class="flex flex-wrap gap-1 mt-1">
                        <span class="px-1.5 py-0.5 rounded bg-amber-600 text-white text-[10px] font-black uppercase">▶ ${escSwapHtml(guestName)} (from ${escSwapHtml(labelFor(fromRoom))})</span>
                        ${swapSim.queue.map(qi => {
                            const qb = swapSim.bookings[qi.bookingId];
                            return `<span class="px-1.5 py-0.5 rounded bg-white border border-amber-300 text-amber-900 text-[10px] font-bold uppercase">${escSwapHtml(qb?.lastName || 'Guest')}</span>`;
                        }).join('')}
                    </div>
               </div>`
            : '';

        const fallbackShortcut = suggestedFallback
            ? `<button type="button" onclick="window.pickSwapRoom('${escSwapHtml(suggestedFallback)}')" class="w-full py-2 px-3 bg-cyan-600 hover:bg-cyan-700 text-white rounded-lg font-black uppercase text-xs flex items-center justify-between shadow-sm cursor-pointer">
                    <span>⚡ Place ${escSwapHtml(activeBooking.lastName || 'Guest')} into vacated ${escSwapHtml(labelFor(suggestedFallback))}</span>
                    <span class="text-[10px] opacity-90">1-Click</span>
               </button>`
            : '';

        const renderCandidateRow = c => {
            const safeId = escSwapHtml(c.room.id);
            const safeDisp = escSwapHtml(getRoomDisplayName(c.room, hotelRooms) || c.room.id);
            const fromDisp = escSwapHtml(labelFor(fromRoom));
            let badgeHtml = '';
            let detailHtml = '';
            let rowCls = 'border-slate-200 hover:border-cyan-500 hover:bg-cyan-50/40';

            if (c.kind === 'free') {
                badgeHtml = `<span class="px-1.5 py-0.5 rounded bg-emerald-100 text-emerald-800 text-[9px] font-black uppercase">FREE</span>`;
                detailHtml = `<span class="text-slate-500 text-[10px] font-bold">Empty during ${activeBooking.checkIn} → ${activeBooking.checkOut}</span>`;
                rowCls = 'border-emerald-200 bg-emerald-50/20 hover:bg-emerald-50 hover:border-emerald-500';
            } else if (c.kind === 'swap1') {
                const occ = c.conflicts[0].booking;
                const occName = `${occ.firstName || ''} ${occ.lastName || ''}`.trim() || 'Guest';
                badgeHtml = `<span class="px-1.5 py-0.5 rounded bg-cyan-100 text-cyan-800 text-[9px] font-black uppercase">SWAP ↔</span>`;
                detailHtml = `<span class="text-slate-700 text-[10px] font-bold">${escSwapHtml(occName)} (${occ.checkIn.slice(5)} → ${occ.checkOut.slice(5)}) <span class="text-cyan-700 font-black">→ ${fromDisp}</span></span>`;
                rowCls = 'border-cyan-200 bg-cyan-50/20 hover:bg-cyan-50 hover:border-cyan-500';
            } else {
                const names = c.conflicts.map(x => `${x.booking.lastName || 'Guest'} (${x.booking.checkIn.slice(5)}→${x.booking.checkOut.slice(5)})`).join(', ');
                badgeHtml = `<span class="px-1.5 py-0.5 rounded bg-amber-100 text-amber-900 text-[9px] font-black uppercase">CASCADE (${c.conflicts.length})</span>`;
                detailHtml = `<span class="text-amber-800 text-[10px] font-bold">Displaces: ${escSwapHtml(names)}</span>`;
                rowCls = 'border-amber-200 bg-amber-50/20 hover:bg-amber-50 hover:border-amber-500';
            }

            const crossTag = !c.sameCat
                ? `<span class="px-1 py-0.2 rounded bg-purple-100 text-purple-800 text-[9px] font-black uppercase ml-1">CROSS-CAT: ${escSwapHtml(c.hrCat)}</span>`
                : `<span class="text-[10px] text-slate-400 font-bold ml-1">${escSwapHtml(c.hrCat)}</span>`;

            const adjTag = c.adjGuest
                ? `<div class="text-[9.5px] font-black text-indigo-700 mt-0.5">★ Adjacent ${escSwapHtml(c.adjGuest.lastName)} (${c.adjGuest.checkIn.slice(5)}→${c.adjGuest.checkOut.slice(5)}) — merge option on confirm</div>`
                : '';

            const chainOptionBtn = c.kind === 'swap1'
                ? `<button type="button" onclick="event.stopPropagation(); window.pickSwapRoom('${safeId}', true)" class="px-1.5 py-0.5 rounded bg-white border border-slate-300 hover:bg-amber-100 text-slate-600 hover:text-amber-900 text-[9px] font-black uppercase shrink-0 cursor-pointer" title="Queue occupant instead of placing back in ${fromDisp}">Chain</button>`
                : '';

            return `
                <div onclick="window.pickSwapRoom('${safeId}', false)" class="border rounded-lg p-2 cursor-pointer transition-colors ${rowCls}">
                    <div class="flex items-center justify-between gap-2">
                        <div class="flex items-center flex-wrap gap-1 min-w-0">
                            <span class="font-black text-xs text-slate-900">${safeDisp}</span>
                            ${crossTag}
                        </div>
                        <div class="flex items-center gap-1 shrink-0">
                            ${chainOptionBtn}
                            ${badgeHtml}
                        </div>
                    </div>
                    <div class="mt-0.5 truncate">${detailHtml}</div>
                    ${adjTag}
                </div>
            `;
        };

        const sameCatList = candidates.filter(c => c.sameCat);
        const otherCatList = candidates.filter(c => !c.sameCat);

        body.innerHTML = `
            ${queueBanner}
            <div class="bg-slate-100 border border-slate-200 rounded-lg p-2.5">
                <div class="flex justify-between items-center gap-2">
                    <div class="flex items-center gap-1.5 min-w-0">
                        <span class="px-1.5 py-0.5 rounded text-[9px] font-black uppercase" style="background:${stObj.bg};color:${stObj.txt};border:1px solid ${stObj.border}">${stObj.label}</span>
                        <span class="font-black text-slate-900 uppercase truncate">${escSwapHtml(guestName)}</span>
                    </div>
                    <span class="px-1.5 py-0.5 rounded bg-slate-800 text-white text-[10px] font-black uppercase shrink-0">From: ${escSwapHtml(labelFor(fromRoom))}</span>
                </div>
                <div class="text-[10.5px] font-bold text-slate-600 mt-1">
                    ${activeBooking.checkIn} → ${activeBooking.checkOut} • Booked: ${escSwapHtml(activeBooking.bookedType || '--')} (${activeBooking.pax || 1} pax)
                </div>
                ${slotHtml}
            </div>

            ${fallbackShortcut}

            <div class="flex items-center gap-2">
                <input type="text" id="swap-room-search" value="${escSwapHtml(swapSim.searchTerm)}" oninput="window.filterSwapRooms(this.value)" placeholder="Filter room ID, category, or guest name..." class="input-base !text-xs !py-1.5 font-bold uppercase flex-1">
            </div>

            <div class="space-y-1.5 max-h-[42vh] overflow-y-auto pr-0.5">
                ${sameCatList.length > 0 ? `<div class="text-[10px] font-black uppercase text-slate-500 tracking-wider pt-0.5">Same Category</div>${sameCatList.map(renderCandidateRow).join('')}` : ''}
                ${otherCatList.length > 0 ? `<div class="text-[10px] font-black uppercase text-purple-700 tracking-wider pt-2">Other Categories (Cross-Category)</div>${otherCatList.map(renderCandidateRow).join('')}` : ''}
                ${candidates.length === 0 ? `<div class="text-center text-slate-500 font-bold py-4">${(!q && !isChainInProgress) ? 'No occupied rooms overlap these dates — assign an empty room directly in Assigned Rooms.' : 'No matching rooms found.'}</div>` : ''}
            </div>
        `;

        footerRight.innerHTML = `<span class="text-[10px] font-bold text-slate-500">Pick a target room above</span>`;
        if (window.lucide) window.lucide.createIcons();
        return;
    }

    // Mode B: Queue is empty & moves are staged -> Confirmation + HERE Warning + Merge Checkboxes
    const adjMerges = getSimAdjacentMerges();
    const movedHereGuests = Array.from(new Set(
        swapSim.movesLog
            .filter(m => {
                const b = swapSim.bookings[m.bookingId];
                return b && String(b.status || '').toLowerCase() === 'here';
            })
            .map(m => m.guestName)
    ));
    const requiresHereConfirm = movedHereGuests.length > 0;

    const hotelRooms = getHotelRooms();
    const movesHtml = swapSim.movesLog.map((m, i) => {
        const b = swapSim.bookings[m.bookingId];
        const stObj = getStatusObj(b?.status || m.status);
        const targetCat = getRoomCategory(m.toRoom);
        const bookedCat = b?.bookedType || '';
        const isCross = targetCat && bookedCat && targetCat.toLowerCase() !== bookedCat.toLowerCase();
        const fromLabel = m.fromRoom ? (getRoomDisplayName(m.fromRoom, hotelRooms) || m.fromRoom) : 'UNASSIGNED';
        const toLabel = getRoomDisplayName(m.toRoom, hotelRooms) || m.toRoom;
        return `
            <div class="flex items-center justify-between gap-2 bg-slate-50 border border-slate-200 rounded-lg px-2.5 py-2">
                <div class="min-w-0">
                    <div class="flex items-center gap-1.5 flex-wrap">
                        <span class="text-[10px] font-black text-slate-400">#${i + 1}</span>
                        <span class="px-1 py-0.2 rounded text-[8.5px] font-black uppercase" style="background:${stObj.bg};color:${stObj.txt};border:1px solid ${stObj.border}">${stObj.label}</span>
                        <span class="font-black text-slate-900 uppercase truncate">${escSwapHtml(m.guestName)}</span>
                        ${isCross ? `<span class="px-1 py-0.2 rounded bg-purple-100 text-purple-800 text-[8.5px] font-black uppercase">CROSS-CAT</span>` : ''}
                    </div>
                    <div class="text-[10px] font-bold text-slate-500 mt-0.5">${b?.checkIn || ''} → ${b?.checkOut || ''}</div>
                </div>
                <div class="flex items-center gap-1 font-black text-xs shrink-0">
                    <span class="px-1.5 py-0.5 rounded bg-slate-200 text-slate-700">${escSwapHtml(fromLabel)}</span>
                    <span class="text-slate-400">→</span>
                    <span class="px-1.5 py-0.5 rounded bg-cyan-600 text-white">${escSwapHtml(toLabel)}</span>
                </div>
            </div>
        `;
    }).join('');

    const hereWarningHtml = requiresHereConfirm
        ? `<label class="flex items-start gap-2 bg-amber-50 border-2 border-amber-400 rounded-lg p-2.5 cursor-pointer select-none">
                <input type="checkbox" id="swap-here-confirm" ${swapSim.hereConfirmed ? 'checked' : ''} onchange="window.toggleSwapHereConfirm(this.checked)" class="mt-0.5 w-4 h-4 accent-amber-600 cursor-pointer shrink-0">
                <div class="text-[11px] font-bold text-amber-950 leading-snug">
                    <span class="font-black uppercase text-amber-800 block">Checked-In Guest Move Warning</span>
                    <span>${escSwapHtml(movedHereGuests.join(', '))} currently marked <strong>HERE</strong>. Check to confirm moving checked-in guest(s).</span>
                </div>
           </label>`
        : '';

    const mergeOptionsHtml = adjMerges.length > 0
        ? `<div class="bg-indigo-50 border border-indigo-200 rounded-lg p-2.5 space-y-1.5">
                <div class="text-[10px] font-black uppercase text-indigo-800">Adjacent Same-Guest Stays Detected (Optional Merge)</div>
                ${adjMerges.map(pair => {
                    const checked = swapSim.selectedMerges.has(pair.key);
                    const mergeGuestName = `${pair.first.firstName || ''} ${pair.first.lastName || ''}`.trim() || 'Guest';
                    return `
                        <label class="flex items-start gap-2 cursor-pointer select-none bg-white border border-indigo-200 rounded p-1.5">
                            <input type="checkbox" ${checked ? 'checked' : ''} onchange="window.toggleSwapMergePair('${escSwapHtml(pair.key)}', this.checked)" class="mt-0.5 w-3.5 h-3.5 accent-indigo-600 cursor-pointer shrink-0">
                            <span class="text-[10.5px] font-bold text-slate-700">
                                Merge <strong>${escSwapHtml(mergeGuestName)}</strong> in <strong>${escSwapHtml(pair.roomLabel)}</strong>:
                                ${pair.first.checkIn.slice(5)}→${pair.first.checkOut.slice(5)} + ${pair.second.checkIn.slice(5)}→${pair.second.checkOut.slice(5)}
                            </span>
                        </label>
                    `;
                }).join('')}
           </div>`
        : '';

    const splitNoteHtml = swapSim.splitSeed
        ? `<div class="bg-orange-50 border border-orange-200 rounded-lg px-2.5 py-1.5 text-[10.5px] font-bold text-orange-900">
                Includes Split from ${swapSim.splitSeed.splitDate} (Leg 1 + Leg 2 linked as ${escSwapHtml(swapSim.splitSeed.leg2Booking.linkedId)}).
           </div>`
        : '';

    body.innerHTML = `
        <div class="text-[11px] font-black uppercase text-emerald-700 bg-emerald-50 border border-emerald-200 rounded-lg px-2.5 py-1.5">
            Ready to Commit — All rooms valid with zero conflicts
        </div>
        ${splitNoteHtml}
        <div class="space-y-1.5">${movesHtml}</div>
        ${mergeOptionsHtml}
        ${hereWarningHtml}
    `;

    const canApply = !requiresHereConfirm || swapSim.hereConfirmed;
    const altChainBtn = swapSim.lastAutoReturnMove
        ? `<button type="button" onclick="window.requeueAutoReturnMove()" class="px-2.5 py-1.5 bg-amber-100 hover:bg-amber-200 text-amber-900 border border-amber-300 rounded font-black uppercase text-[10px] cursor-pointer">Move ${escSwapHtml(swapSim.lastAutoReturnMove.guestLastName)} Elsewhere</button>`
        : '';

    footerRight.innerHTML = `
        ${altChainBtn}
        <button type="button" id="swap-apply-btn" ${canApply ? '' : 'disabled'} onclick="window.confirmSwapChain()" class="btn-modal bg-cyan-600 hover:bg-cyan-700 disabled:opacity-40 disabled:cursor-not-allowed text-white text-xs !py-1.5 !px-4 shadow-sm cursor-pointer">
            Apply All (${swapSim.movesLog.length})
        </button>
    `;
    if (window.lucide) window.lucide.createIcons();
}

export const requestSwap = (options = null) => {
    const splitCtx = options?.splitContext || null;
    const id = splitCtx?.parentBooking?.id || $('guest-id')?.value;
    if (!id) return;

    const baseBooking = getStaff().find(x => x.id === id);
    if (!baseBooking) return;

    const stLower = String(baseBooking.status || '').trim().toLowerCase();
    if (!splitCtx && ['cancelled', 'no-show', 'noshow'].includes(stLower)) {
        return customAlert("Cannot Swap", "Cancelled or No-Show bookings cannot be room-swapped.");
    }

    const curProp = getPropId();
    const bookings = {};
    const origRoomsMap = {};

    getStaff().forEach(s => {
        if (toCanonicalPropId(s.property) !== curProp) return;
        const keep = isCalendarRoomBooking(s.status) || s.id === id;
        if (!keep) return;
        const cloned = JSON.parse(JSON.stringify(s));
        const rList = getRooms(cloned);
        cloned.rooms = rList.length > 0 ? [...rList] : [''];
        cloned.room = cloned.rooms.find(Boolean) || '';
        bookings[cloned.id] = cloned;
        origRoomsMap[cloned.id] = [...cloned.rooms];
    });

    if (splitCtx) {
        const parentClone = bookings[splitCtx.parentBooking.id];
        if (parentClone) {
            Object.assign(parentClone, JSON.parse(JSON.stringify(splitCtx.leg1Update)));
        }
        const leg2Clone = JSON.parse(JSON.stringify(splitCtx.leg2Booking));
        bookings[leg2Clone.id] = leg2Clone;

        const targetRoom = splitCtx.targetRoom;
        const conflicts = getSimConflicts(targetRoom, leg2Clone.checkIn, leg2Clone.checkOut, leg2Clone.id);
        const queue = [];
        conflicts.forEach(c => {
            c.booking.rooms[c.slotIdx] = '__PLACING__';
            c.booking.room = c.booking.rooms.find(r => r && r !== '__PLACING__') || '';
            queue.push({ bookingId: c.booking.id, slotIdx: c.slotIdx, originFromRoom: targetRoom, suggestedFallback: '' });
        });

        const firstQueued = queue.shift() || null;
        swapSim = {
            propId: curProp,
            bookings,
            origRoomsMap,
            queue,
            activeTarget: firstQueued
                ? { bookingId: firstQueued.bookingId, slotIdx: firstQueued.slotIdx, fromRoom: firstQueued.originFromRoom, suggestedFallback: '' }
                : null,
            movesLog: [{
                bookingId: leg2Clone.id,
                slotIdx: 0,
                guestName: `${leg2Clone.firstName || ''} ${leg2Clone.lastName || ''}`.trim() || 'Guest',
                status: leg2Clone.status,
                fromRoom: `SPLIT (${splitCtx.splitDate})`,
                toRoom: targetRoom
            }],
            selectedMerges: new Set(),
            lastAutoReturnMove: null,
            hereConfirmed: false,
            searchTerm: '',
            history: [],
            splitSeed: splitCtx
        };
    } else {
        const activeClone = bookings[id];
        const firstFrom = activeClone.rooms[0] || '';
        swapSim = {
            propId: curProp,
            bookings,
            origRoomsMap,
            queue: [],
            activeTarget: { bookingId: id, slotIdx: 0, fromRoom: firstFrom, suggestedFallback: '' },
            movesLog: [],
            selectedMerges: new Set(),
            lastAutoReturnMove: null,
            hereConfirmed: false,
            searchTerm: '',
            history: [],
            splitSeed: null
        };
    }

    renderSwapModal();
    const m = $('swap-modal');
    if (m) {
        m.classList.add('active');
        m.style.display = 'flex';
    }
};

export const selectSwapSlot = slotIdx => {
    if (!swapSim || !swapSim.activeTarget) return;
    const b = swapSim.bookings[swapSim.activeTarget.bookingId];
    if (!b) return;
    swapSim.activeTarget.slotIdx = slotIdx;
    swapSim.activeTarget.fromRoom = b.rooms?.[slotIdx] || '';
    renderSwapModal();
};

export const filterSwapRooms = val => {
    if (!swapSim) return;
    swapSim.searchTerm = val || '';
    renderSwapModal();
    const inp = $('swap-room-search');
    if (inp) {
        inp.focus();
        inp.setSelectionRange(inp.value.length, inp.value.length);
    }
};

export const pickSwapRoom = (targetRoomId, forceCascade = false) => {
    if (!swapSim || !swapSim.activeTarget || !targetRoomId) return;
    const snap = cloneSwapSimSnapshot();
    if (snap) swapSim.history.push(snap);

    const { bookingId, slotIdx, fromRoom } = swapSim.activeTarget;
    const activeBooking = swapSim.bookings[bookingId];
    if (!activeBooking) return;

    const conflicts = getSimConflicts(targetRoomId, activeBooking.checkIn, activeBooking.checkOut, activeBooking.id);
    if (!Array.isArray(activeBooking.rooms)) activeBooking.rooms = [''];
    activeBooking.rooms[slotIdx] = targetRoomId;
    activeBooking.room = activeBooking.rooms.find(r => r && r !== '__PLACING__') || '';

    const activeName = `${activeBooking.firstName || ''} ${activeBooking.lastName || ''}`.trim() || 'Guest';
    swapSim.movesLog.push({
        bookingId: activeBooking.id,
        slotIdx,
        guestName: activeName,
        status: activeBooking.status,
        fromRoom,
        toRoom: targetRoomId
    });

    swapSim.lastAutoReturnMove = null;
    const hasFromRoom = Boolean(normSwapRoom(fromRoom) && normSwapRoom(fromRoom) !== '__PLACING__' && !String(fromRoom).startsWith('SPLIT'));

    if (conflicts.length === 1 && hasFromRoom && !forceCascade && swapSim.queue.length === 0) {
        const occ = conflicts[0].booking;
        const occSlot = conflicts[0].slotIdx;
        const backConflicts = getSimConflicts(fromRoom, occ.checkIn, occ.checkOut, occ.id);
        if (backConflicts.length === 0) {
            occ.rooms[occSlot] = fromRoom;
            occ.room = occ.rooms.find(r => r && r !== '__PLACING__') || '';
            const occName = `${occ.firstName || ''} ${occ.lastName || ''}`.trim() || 'Guest';
            swapSim.movesLog.push({
                bookingId: occ.id,
                slotIdx: occSlot,
                guestName: occName,
                status: occ.status,
                fromRoom: targetRoomId,
                toRoom: fromRoom
            });
            swapSim.lastAutoReturnMove = {
                bookingId: occ.id,
                slotIdx: occSlot,
                originFromRoom: targetRoomId,
                guestLastName: occ.lastName || occName
            };
        } else {
            occ.rooms[occSlot] = '__PLACING__';
            occ.room = occ.rooms.find(r => r && r !== '__PLACING__') || '';
            swapSim.queue.push({ bookingId: occ.id, slotIdx: occSlot, originFromRoom: targetRoomId, suggestedFallback: '' });
        }
    } else if (conflicts.length >= 1) {
        conflicts.forEach(c => {
            const occ = c.booking;
            const occSlot = c.slotIdx;
            occ.rooms[occSlot] = '__PLACING__';
            occ.room = occ.rooms.find(r => r && r !== '__PLACING__') || '';
            const canFallBack = conflicts.length === 1 && hasFromRoom && getSimConflicts(fromRoom, occ.checkIn, occ.checkOut, occ.id).length === 0;
            swapSim.queue.push({
                bookingId: occ.id,
                slotIdx: occSlot,
                originFromRoom: targetRoomId,
                suggestedFallback: canFallBack ? fromRoom : ''
            });
        });
    }

    if (swapSim.queue.length > 0) {
        const next = swapSim.queue.shift();
        swapSim.activeTarget = {
            bookingId: next.bookingId,
            slotIdx: next.slotIdx,
            fromRoom: next.originFromRoom,
            suggestedFallback: next.suggestedFallback || ''
        };
    } else {
        swapSim.activeTarget = null;
    }

    swapSim.searchTerm = '';
    swapSim.hereConfirmed = false;
    renderSwapModal();
};

export const requeueAutoReturnMove = () => {
    if (!swapSim || !swapSim.lastAutoReturnMove) return;
    const snap = cloneSwapSimSnapshot();
    if (snap) swapSim.history.push(snap);

    const { bookingId, slotIdx, originFromRoom } = swapSim.lastAutoReturnMove;
    const b = swapSim.bookings[bookingId];
    if (!b) return;

    // Remove the auto-placed return move from movesLog and place booking in Needs Placement
    for (let i = swapSim.movesLog.length - 1; i >= 0; i--) {
        if (swapSim.movesLog[i].bookingId === bookingId && swapSim.movesLog[i].slotIdx === slotIdx) {
            swapSim.movesLog.splice(i, 1);
            break;
        }
    }
    b.rooms[slotIdx] = '__PLACING__';
    b.room = b.rooms.find(r => r && r !== '__PLACING__') || '';
    swapSim.lastAutoReturnMove = null;
    swapSim.activeTarget = { bookingId, slotIdx, fromRoom: originFromRoom, suggestedFallback: '' };
    swapSim.hereConfirmed = false;
    renderSwapModal();
};

export const undoSwapStep = () => {
    if (!swapSim || swapSim.history.length === 0) return;
    const prev = swapSim.history.pop();
    restoreSwapSimSnapshot(prev);
    renderSwapModal();
};

export const toggleSwapHereConfirm = checked => {
    if (!swapSim) return;
    swapSim.hereConfirmed = Boolean(checked);
    const btn = $('swap-apply-btn');
    if (btn) btn.disabled = !swapSim.hereConfirmed;
};

export const toggleSwapMergePair = (pairKey, checked) => {
    if (!swapSim) return;
    if (checked) swapSim.selectedMerges.add(pairKey);
    else swapSim.selectedMerges.delete(pairKey);
};

export const confirmSwapChain = async () => {
    if (window.currentUserRole === 'staff') return;
    if (!swapSim || swapSim.activeTarget || swapSim.queue.length > 0 || swapSim.movesLog.length === 0) return;

    const btn = $('swap-apply-btn');
    if (btn) { btn.disabled = true; btn.innerText = 'SAVING...'; }

    try {
        const batch = writeBatch(db);
        const now = new Date().toISOString();
        const userEmail = (window.currentUserEmail || 'admin').toUpperCase();
        const curProp = swapSim.propId;
        const channexSyncCats = new Set();
        let syncMinIn = null;
        let syncMaxOut = null;

        const expandSyncWindow = (cIn, cOut, ...cats) => {
            if (cIn && (!syncMinIn || cIn < syncMinIn)) syncMinIn = cIn;
            if (cOut && (!syncMaxOut || cOut > syncMaxOut)) syncMaxOut = cOut;
            cats.filter(Boolean).forEach(c => channexSyncCats.add(c));
        };

        // Track net final room moves per bookingId
        const movesByBooking = new Map();
        swapSim.movesLog.forEach(m => {
            if (!movesByBooking.has(m.bookingId)) movesByBooking.set(m.bookingId, []);
            movesByBooking.get(m.bookingId).push(m);
        });

        // 1. Resolve adjacent same-guest merges first so every doc gets at most ONE batch op (supports multi-stay chains)
        const adjMergePairs = getSimAdjacentMerges().filter(p => swapSim.selectedMerges.has(p.key));
        const absorbedIds = new Set();
        const redirectedPrimary = new Map();
        const findRootPrimary = docId => {
            let cur = docId;
            const seen = new Set();
            while (redirectedPrimary.has(cur) && !seen.has(cur)) {
                seen.add(cur);
                cur = redirectedPrimary.get(cur);
            }
            return cur;
        };
        const getMergePriority = b => {
            const st = String(b?.status || '').trim().toLowerCase();
            if (st === 'here') return 3;
            if (st === 'left' || st === 'early out') return 1;
            return 2;
        };

        adjMergePairs.forEach(pair => {
            const root1 = findRootPrimary(pair.first.id);
            const root2 = findRootPrimary(pair.second.id);
            if (root1 === root2) return;
            const b1 = swapSim.bookings[root1];
            const b2 = swapSim.bookings[root2];
            if (!b1 || !b2) return;

            const r1 = getMergePriority(b1);
            const r2 = getMergePriority(b2);
            let pBook = b1, aBook = b2;
            if (r2 > r1 || (r2 === r1 && String(b2.checkIn || '') < String(b1.checkIn || ''))) {
                pBook = b2;
                aBook = b1;
            }
            absorbedIds.add(aBook.id);
            redirectedPrimary.set(aBook.id, pBook.id);
            pair._resolvedPrimaryId = pBook.id;
            pair._resolvedAbsorbedId = aBook.id;
        });

        const splitLeg2Id = swapSim.splitSeed?.leg2Booking?.id || '';
        const creates = new Map();
        const updates = new Map();

        const getBaseDoc = docId => creates.get(docId) || swapSim.bookings[docId];
        const stageUpdate = (docId, patch, auditMsg = '') => {
            if (!docId || absorbedIds.has(docId)) return;
            const prevDoc = getBaseDoc(docId);
            const prevPatch = updates.get(docId) || {};
            const baseAudit = Array.isArray(prevPatch.auditLog)
                ? [...prevPatch.auditLog]
                : (Array.isArray(prevDoc?.auditLog) ? [...prevDoc.auditLog] : []);
            if (auditMsg) baseAudit.push({ ts: now, user: userEmail, msg: auditMsg });

            const merged = {
                ...prevPatch,
                ...patch,
                lastEditedAt: now,
                lastEditedBy: userEmail,
                auditLog: baseAudit
            };
            if (creates.has(docId)) {
                creates.set(docId, { ...creates.get(docId), ...merged });
            } else {
                updates.set(docId, merged);
            }
        };

        const hotelRooms = getHotelRooms();
        const toCanonList = list => (list || []).filter(r => r && r !== '__PLACING__').map(r => resolveCanonicalRoomId(r, hotelRooms) || r);

        // 2. Apply Split Leg 1 & Leg 2 if launched via Split-to-Swap
        if (swapSim.splitSeed) {
            const pId = swapSim.splitSeed.parentBooking.id;
            const leg1Data = swapSim.bookings[pId];
            const leg2Data = swapSim.bookings[splitLeg2Id];
            if (leg1Data && !absorbedIds.has(pId)) {
                const leg1Rooms = toCanonList(leg1Data.rooms);
                stageUpdate(pId, {
                    ...swapSim.splitSeed.leg1Update,
                    rooms: leg1Rooms,
                    room: leg1Rooms[0] || ''
                }, `Split booking from ${swapSim.splitSeed.splitDate}`);
            }
            if (leg2Data && !absorbedIds.has(splitLeg2Id)) {
                const leg2Rooms = toCanonList(leg2Data.rooms);
                creates.set(leg2Data.id, {
                    ...leg2Data,
                    rooms: leg2Rooms,
                    room: leg2Rooms[0] || ''
                });
            }
            expandSyncWindow(
                swapSim.splitSeed.parentBooking.checkIn,
                swapSim.splitSeed.parentBooking.checkOut,
                ...(swapSim.splitSeed.parentBooking.rooms || []).map(getRoomCategory),
                ...((leg2Data?.rooms || []).map(getRoomCategory))
            );
        }

        // 3. Stage room updates for all moved existing bookings (split Leg 2 already uses creates)
        Object.values(swapSim.bookings).forEach(b => {
            if (!b || b.id === splitLeg2Id) return;
            const origRooms = swapSim.origRoomsMap[b.id] || [];
            const nextRooms = toCanonList(b.rooms);
            const changed = JSON.stringify(origRooms.filter(Boolean)) !== JSON.stringify(nextRooms);
            if (!changed) return;

            const oldCats = origRooms.filter(Boolean).map(getRoomCategory).filter(Boolean);
            const newCats = nextRooms.map(getRoomCategory).filter(Boolean);
            if (isOccupyingBooking(b.status, true) && JSON.stringify(oldCats) !== JSON.stringify(newCats)) {
                expandSyncWindow(b.checkIn, b.checkOut, ...oldCats, ...newCats, b.bookedType);
            }

            if (absorbedIds.has(b.id)) return;

            const bookingMoves = movesByBooking.get(b.id) || [];
            const summaryTxt = bookingMoves.map(m => {
                const fLbl = m.fromRoom ? (getRoomDisplayName(m.fromRoom, hotelRooms) || m.fromRoom) : 'UNASSIGNED';
                const tLbl = getRoomDisplayName(m.toRoom, hotelRooms) || m.toRoom;
                return `${fLbl} -> ${tLbl}`;
            }).join(', ');
            stageUpdate(b.id, {
                rooms: nextRooms,
                room: nextRooms[0] || ''
            }, summaryTxt ? `Room Swap: ${summaryTxt}` : 'Room Updated');
        });

        // 4. Stage any checked Adjacent Same-Guest Merges onto each primary booking
        adjMergePairs.forEach(pair => {
            const pId = pair._resolvedPrimaryId ? findRootPrimary(pair._resolvedPrimaryId) : '';
            const aId = pair._resolvedAbsorbedId || '';
            if (!pId || !aId || pId === aId) return;

            const primary = { ...getBaseDoc(pId), ...(updates.get(pId) || {}) };
            const absorbed = { ...getBaseDoc(aId), ...(updates.get(aId) || {}) };
            if (!primary?.id || !absorbed?.id) return;

            const combinedPayments = [...(primary.payments || []), ...(absorbed.payments || [])];
            const combinedCharges = [...(primary.extraCharges || []), ...(absorbed.extraCharges || [])];
            const combinedTotal = Number(((primary.totalPrice || 0) + (absorbed.totalPrice || 0)).toFixed(2));
            const combinedNet = Number(((primary.netPrice || 0) + (absorbed.netPrice || 0)).toFixed(2));
            const earliestIn = primary.checkIn < absorbed.checkIn ? primary.checkIn : absorbed.checkIn;
            const latestOut = primary.checkOut > absorbed.checkOut ? primary.checkOut : absorbed.checkOut;

            const mergeNote = buildMergeRecordNote(primary, absorbed);

            const nextRooms = (primary.rooms || []).filter(r => r && r !== '__PLACING__');
            const carryCard = !primary.stripePaymentMethodId && absorbed.stripePaymentMethodId && absorbed.stripeCustomerId;
            stageUpdate(primary.id, {
                rooms: nextRooms,
                room: nextRooms[0] || '',
                checkIn: earliestIn,
                checkOut: latestOut,
                phone: primary.phone || absorbed.phone || '',
                email: primary.email || absorbed.email || '',
                country: primary.country || absorbed.country || '',
                totalPrice: combinedTotal,
                netPrice: combinedNet,
                payments: combinedPayments,
                extraCharges: combinedCharges,
                extended: true,
                ...(carryCard ? {
                    stripeCustomerId: absorbed.stripeCustomerId,
                    stripePaymentMethodId: absorbed.stripePaymentMethodId,
                    stripeCard: absorbed.stripeCard || null
                } : {}),
                ...(!primary.stripeActiveHold && absorbed.stripeActiveHold ? { stripeActiveHold: absorbed.stripeActiveHold } : {}),
                ...(!primary.otaCardMeta && absorbed.otaCardMeta ? { otaCardMeta: absorbed.otaCardMeta } : {}),
                notes: ((primary.notes || '') + mergeNote).trim()
            }, `Swapped & merged with ${absorbed.bookId || absorbed.id} (${earliestIn} -> ${latestOut})`);

            if (isOccupyingBooking(primary.status, true) || isOccupyingBooking(absorbed.status, true)) {
                expandSyncWindow(earliestIn, latestOut, ...nextRooms.map(getRoomCategory), primary.bookedType, absorbed.bookedType);
            }
        });

        // 4b. Final zero-collision verification across resulting occupying stays
        const finalStateList = [];
        Object.values(swapSim.bookings).forEach(b => {
            if (!b || absorbedIds.has(b.id) || b.id === splitLeg2Id) return;
            const mergedDoc = updates.has(b.id) ? { ...b, ...updates.get(b.id) } : b;
            finalStateList.push(mergedDoc);
        });
        creates.forEach((data, docId) => {
            if (!absorbedIds.has(docId)) finalStateList.push(data);
        });
        for (const docItem of finalStateList) {
            const rList = getBookingRoomList(docItem);
            if (rList.length === 0 || !isCalendarRowBooking(docItem.status, true)) continue;
            const postCollisions = findRoomCollisions({
                bookingId: docItem.id,
                propertyId: curProp,
                checkIn: docItem.checkIn,
                checkOut: docItem.checkOut,
                roomIds: rList,
                includeCheckedOut: true,
                bookings: finalStateList,
                hotelRooms
            });
            if (postCollisions.length > 0) {
                const c = postCollisions[0];
                if (btn) { btn.disabled = false; btn.innerText = `Apply All (${swapSim.movesLog.length})`; }
                return customAlert("Collision Detected", `Swap cannot be committed because Room ${c.roomDisplay} still overlaps with ${c.conflictGuest}.`);
            }
        }

        // 5. Emit exactly one write per affected document to the Firestore batch
        creates.forEach((data, docId) => {
            if (!absorbedIds.has(docId)) {
                batch.set(doc(db, 'artifacts', appId, 'public', 'data', 'staff', docId), data);
            }
        });
        updates.forEach((patch, docId) => {
            if (!absorbedIds.has(docId) && !creates.has(docId)) {
                batch.update(doc(db, 'artifacts', appId, 'public', 'data', 'staff', docId), patch);
            }
        });
        absorbedIds.forEach(docId => {
            if (docId !== splitLeg2Id) {
                batch.delete(doc(db, 'artifacts', appId, 'public', 'data', 'staff', docId));
            }
        });

        await batch.commit();

        if (window.triggerAutoSync && syncMinIn && syncMaxOut && channexSyncCats.size > 0) {
            const optimisticUpserts = [];
            creates.forEach((data, docId) => {
                if (!absorbedIds.has(docId)) optimisticUpserts.push(data);
            });
            updates.forEach((patch, docId) => {
                if (!absorbedIds.has(docId) && !creates.has(docId) && swapSim.bookings[docId]) {
                    optimisticUpserts.push({ ...swapSim.bookings[docId], ...patch });
                }
            });
            const deletedIds = Array.from(absorbedIds).filter(docId => docId !== splitLeg2Id);
            window.triggerAutoSync(syncMinIn, syncMaxOut, Array.from(channexSyncCats), optimisticUpserts, deletedIds);
        }

        const totalMoves = swapSim.movesLog.length;
        const mergeCount = absorbedIds.size;
        swapSim = null;

        if (window.closeModal) window.closeModal('swap-modal');
        if (window.closeGuestModal) window.closeGuestModal(true);
        showToast("Room Swap Complete", `Updated ${totalMoves} room assignment(s)${mergeCount ? ` and merged ${mergeCount} stay(s)` : ''}.`);
    } catch (err) {
        console.error("Swap Error:", err);
        customAlert("Swap Failed", err.message);
        if (btn) { btn.disabled = false; btn.innerText = `Apply All (${swapSim?.movesLog?.length || 0})`; }
    }
};

// --------------------------------------------------------------------------
// 6. GLOBAL WINDOW EXPORTS
// --------------------------------------------------------------------------

window.saveBooking = saveBooking;
window.requestDelete = requestDelete;
window.requestDuplicate = requestDuplicate;
window.requestSplit = requestSplit;
window.confirmSplit = confirmSplit;
window.requestMerge = requestMerge;
window.selectMergeSameRoomChain = selectMergeSameRoomChain;
window.recalcMergeSelection = recalcMergeSelection;
window.confirmMerge = confirmMerge;
window.requestSwap = requestSwap;
window.selectSwapSlot = selectSwapSlot;
window.filterSwapRooms = filterSwapRooms;
window.pickSwapRoom = pickSwapRoom;
window.requeueAutoReturnMove = requeueAutoReturnMove;
window.undoSwapStep = undoSwapStep;
window.toggleSwapHereConfirm = toggleSwapHereConfirm;
window.toggleSwapMergePair = toggleSwapMergePair;
window.confirmSwapChain = confirmSwapChain;
window.populateSplitRoomDropdown = populateSplitRoomDropdown;
window.requestEarlyCheckout = requestEarlyCheckout;
window.recalcEarlyCheckoutModal = recalcEarlyCheckoutModal;
window.confirmEarlyCheckout = confirmEarlyCheckout;
window.undoEarlyCheckout = undoEarlyCheckout;

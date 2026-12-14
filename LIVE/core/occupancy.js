// ==========================================================================
// core/occupancy.js - The Immutable Occupancy Law & Status Palette
// Wild & Wandering Property Management System
// ==========================================================================

import { parseYMD } from './dates.js';
import { toCanonicalPropId, resolveCanonicalRoomId, getRoomDisplayName, matchesRoom } from './properties.js';

// --- 1. The 13 Canonical Statuses & Master Palette ---
export const STATUS_CYCLE = [
    { val: 'new',         label: 'NEW',         bg: '#ec4899', txt: '#ffffff', border: '#db2777' },
    { val: 'future',      label: 'FUTURE',      bg: '#7fc6f5', txt: '#1e293b', border: '#38bdf8' },
    { val: 'here',        label: 'HERE',        bg: '#dcfce7', txt: '#14532d', border: '#86efac' },
    { val: 'left',        label: 'LEFT',        bg: '#aba39d', txt: '#1e293b', border: '#78716c' },
    { val: 'early out',   label: 'EARLY OUT',   bg: '#f97316', txt: '#ffffff', border: '#ea580c' },
    { val: 'cancelled',   label: 'CANCELLED',   bg: '#1e293b', txt: '#fca5a5', border: '#0f172a', strike: true },
    { val: 'no-show',     label: 'NO-SHOW',     bg: '#94a3b8', txt: '#334155', border: '#64748b' },
    { val: 'special',     label: 'SPECIAL',     bg: '#fef08a', txt: '#1e293b', border: '#fde047' },
    { val: 'blocked',     label: 'BLOCKED',     bg: '#b45309', txt: '#fef3c7', border: '#92400e' },
    { val: 'to-charge',   label: 'TO-CHARGE',   bg: '#ea580c', txt: '#ffffff', border: '#c2410c' },
    { val: 'charged',     label: 'CHARGED',     bg: '#1e3a8a', txt: '#38bdf8', border: '#172554' },
    { val: 'vol',         label: 'VOL',         bg: '#fbcfe8', txt: '#831843', border: '#f472b6' },
    { val: 'unconfirmed', label: 'UNCONFIRMED', bg: '#7e22ce', txt: '#ffffff', border: '#6b21a8' }
];

export const STATUS_ORDER = STATUS_CYCLE.map(s => s.val);

// --- 2. Live Inventory Occupancy Law ---
export const PMS_STATUS = {
    OCCUPYING: ['here', 'future', 'new', 'blocked'],
    NON_OCCUPYING: ['cancelled', 'canceled', 'no-show', 'noshow', 'unconfirmed', 'charged', 'to-charge', 'tocharge', 'vol', 'left', 'early out', 'early'],
    SPECIAL: 'special'
};

export function isOccupyingBooking(status, hasAssignedRoom = false) {
    if (!status) return false;
    const s = String(status).trim().toLowerCase();

    if (s === PMS_STATUS.SPECIAL) {
        return !!hasAssignedRoom;
    }

    return PMS_STATUS.OCCUPYING.includes(s);
}

const NON_CALENDAR_ROW_STATUSES = new Set([
    'unconfirmed', 'charged', 'to-charge', 'tocharge', 'no-show', 'noshow', 'vol', 'cancelled', 'canceled'
]);

export function isCalendarRowBooking(status, hasAssignedRoom = false) {
    if (!status) return false;
    const s = String(status).trim().toLowerCase();
    if (s === PMS_STATUS.SPECIAL) {
        return !!hasAssignedRoom;
    }
    return !NON_CALENDAR_ROW_STATUSES.has(s);
}

// --- 2b. Centralized Room Overlap & Collision Engine ---
export function getBookingRoomList(booking) {
    if (!booking || typeof booking !== 'object') return [];
    const list = (Array.isArray(booking.rooms) && booking.rooms.length)
        ? booking.rooms
        : (booking.room ? [booking.room] : []);
    return list.map(r => String(r || '').trim()).filter(Boolean);
}

export function datesOverlap(checkInA, checkOutA, checkInB, checkOutB) {
    if (!checkInA || !checkOutA || !checkInB || !checkOutB) return false;
    const inA = parseYMD(checkInA);
    const outA = parseYMD(checkOutA);
    const inB = parseYMD(checkInB);
    const outB = parseYMD(checkOutB);
    if (isNaN(inA) || isNaN(outA) || isNaN(inB) || isNaN(outB)) return false;
    return inA < outB && inB < outA;
}

export function getOccupiedRoomSet({
    propertyId = '',
    checkIn = '',
    checkOut = '',
    excludeBookingId = null,
    excludeIds = [],
    includeCheckedOut = false,
    bookings = (typeof window !== 'undefined' ? (window.staff || []) : []),
    hotelRooms = (typeof window !== 'undefined' ? (window.hotelRooms || []) : [])
} = {}) {
    const occ = new Set();
    if (!checkIn || !checkOut) return occ;
    const inU = parseYMD(checkIn);
    const outU = parseYMD(checkOut);
    if (isNaN(inU) || isNaN(outU) || inU >= outU) return occ;

    const curProp = toCanonicalPropId(
        propertyId || (typeof window !== 'undefined' ? (window.currentPropertyId || window.getCurrentPropertyId?.() || window.currentPropertyConfig?.id || '') : '')
    );
    const excluded = new Set([excludeBookingId, ...(Array.isArray(excludeIds) ? excludeIds : [])].filter(Boolean));
    const isRowOcc = includeCheckedOut ? isCalendarRowBooking : isOccupyingBooking;

    (bookings || []).forEach(s => {
        if (!s || excluded.has(s.id)) return;
        const sProp = toCanonicalPropId(s.property || '');
        if (curProp && sProp && sProp !== curProp) return;
        if (curProp && !sProp) return;

        const rList = getBookingRoomList(s);
        if (rList.length === 0) return;
        if (!isRowOcc(s.status, true)) return;
        if (!datesOverlap(checkIn, checkOut, s.checkIn, s.checkOut)) return;

        rList.forEach(r => {
            if (!r) return;
            occ.add(String(r).trim().toUpperCase());
            const canon = resolveCanonicalRoomId(r, hotelRooms);
            if (canon) occ.add(String(canon).trim().toUpperCase());
        });
    });
    return occ;
}

export function isRoomInOccupiedSet(
    roomId,
    occSet,
    hotelRooms = (typeof window !== 'undefined' ? (window.hotelRooms || []) : [])
) {
    if (!roomId || !occSet || occSet.size === 0) return false;
    const upper = String(roomId).trim().toUpperCase();
    if (occSet.has(upper)) return true;
    const canon = resolveCanonicalRoomId(roomId, hotelRooms);
    if (canon && occSet.has(String(canon).trim().toUpperCase())) return true;
    for (const occRoom of occSet) {
        if (matchesRoom(occRoom, roomId, hotelRooms)) {
            return true;
        }
    }
    return false;
}

export function findRoomCollisions({
    bookingId = null,
    excludeIds = [],
    propertyId = '',
    checkIn = '',
    checkOut = '',
    roomIds = [],
    includeCheckedOut = false,
    bookings = (typeof window !== 'undefined' ? (window.staff || []) : []),
    hotelRooms = (typeof window !== 'undefined' ? (window.hotelRooms || []) : [])
} = {}) {
    const collisions = [];
    const targetRooms = (Array.isArray(roomIds) ? roomIds : [roomIds]).map(r => String(r || '').trim()).filter(Boolean);
    if (!checkIn || !checkOut || targetRooms.length === 0) return collisions;
    const inU = parseYMD(checkIn);
    const outU = parseYMD(checkOut);
    if (isNaN(inU) || isNaN(outU) || inU >= outU) return collisions;

    const curProp = toCanonicalPropId(
        propertyId || (typeof window !== 'undefined' ? (window.currentPropertyId || window.getCurrentPropertyId?.() || window.currentPropertyConfig?.id || '') : '')
    );
    const excluded = new Set([bookingId, ...(Array.isArray(excludeIds) ? excludeIds : [])].filter(Boolean));
    const isRowOcc = includeCheckedOut ? isCalendarRowBooking : isOccupyingBooking;

    for (const candidateRoom of targetRooms) {
        const displayName = getRoomDisplayName(candidateRoom, hotelRooms) || candidateRoom;
        for (const b of (bookings || [])) {
            if (!b || excluded.has(b.id)) continue;
            const bProp = toCanonicalPropId(b.property || '');
            if (curProp && bProp && bProp !== curProp) continue;
            if (curProp && !bProp) continue;

            const bRooms = getBookingRoomList(b);
            if (bRooms.length === 0) continue;
            if (!isRowOcc(b.status, true)) continue;
            if (!datesOverlap(checkIn, checkOut, b.checkIn, b.checkOut)) continue;

            const matchedRoom = bRooms.find(br => matchesRoom(br, candidateRoom, hotelRooms));
            if (matchedRoom) {
                collisions.push({
                    roomId: candidateRoom,
                    roomDisplay: displayName,
                    conflictingRoom: matchedRoom,
                    conflictingBooking: b,
                    conflictGuest: `${b.firstName || ''} ${b.lastName || ''}`.trim() || 'another guest'
                });
                break;
            }
        }
    }
    return collisions;
}

// --- 3. Pure Direct Status Styling Engine ---
export function getStatusObj(status) {
    let raw = String(status || 'future').trim().toLowerCase();
    if (raw === 'early') raw = 'early out';
    if (raw === 'noshow') raw = 'no-show';
    if (raw === 'tocharge') raw = 'to-charge';
    return STATUS_CYCLE.find(s => s.val === raw) || STATUS_CYCLE[1];
}

export function getNextStatus(currentStatus) {
    const current = String(currentStatus || 'future').trim().toLowerCase();
    let idx = STATUS_CYCLE.findIndex(s => s.val === current);
    if (idx === -1) idx = 1;
    return STATUS_CYCLE[(idx + 1) % STATUS_CYCLE.length].val;
}

export function applyStatusStyle(element, status, applyText = false) {
    if (!element) return;
    const theme = getStatusObj(status);

    element.style.backgroundColor = theme.bg;
    element.style.color = theme.txt;
    element.style.borderColor = theme.border;

    if (theme.strike) {
        element.style.textDecoration = 'line-through';
    } else {
        element.style.textDecoration = 'none';
    }

    if (applyText) {
        element.textContent = theme.label;
    }
}

// --- 4. Canonical Channel Restriction Cycle (Open -> CTA -> CTD -> CTB -> STOP) ---
export const RESTRICTION_STATES = ['open', 'cta', 'ctd', 'both', 'stop'];

export function getRestrictionState(cta, ctd, stop) {
    if (stop) return 'stop';
    if (cta && ctd) return 'both';
    if (cta) return 'cta';
    if (ctd) return 'ctd';
    return 'open';
}

export function getNextRestrictionState(currentState) {
    const idx = RESTRICTION_STATES.indexOf(currentState || 'open');
    return RESTRICTION_STATES[(idx + 1) % RESTRICTION_STATES.length];
}

export function restrictionStateToFlags(state) {
    return {
        cta: state === 'cta' || state === 'both',
        ctd: state === 'ctd' || state === 'both',
        stop: state === 'stop'
    };
}

export function getRestrictionBadgeHtml(cta, ctd, stop) {
    const state = getRestrictionState(cta, ctd, stop);
    if (state === 'stop') return '<span class="w-full text-center py-0.2 rounded text-[8px] font-black bg-rose-600 text-white leading-none">STOP</span>';
    if (state === 'both') return '<span class="w-full text-center py-0.2 rounded text-[8px] font-black bg-purple-200 text-purple-900 leading-none">CTB</span>';
    if (state === 'cta') return '<span class="w-full text-center py-0.2 rounded text-[8px] font-black bg-amber-200 text-amber-900 leading-none">CTA</span>';
    if (state === 'ctd') return '<span class="w-full text-center py-0.2 rounded text-[8px] font-black bg-sky-200 text-sky-900 leading-none">CTD</span>';
    return '<span class="w-1.5 h-1.5 rounded-full bg-slate-300 hover:bg-slate-400 inline-block transition-colors"></span>';
}

// --- 5. Window Global Bridge ---
if (typeof window !== 'undefined') {
    window.PMS_STATUS = PMS_STATUS;
    window.STATUS_CYCLE = STATUS_CYCLE;
    window.STATUS_ORDER = STATUS_ORDER;
    window.isOccupyingBooking = isOccupyingBooking;
    window.isCalendarRowBooking = isCalendarRowBooking;
    window.getBookingRoomList = getBookingRoomList;
    window.datesOverlap = datesOverlap;
    window.getOccupiedRoomSet = getOccupiedRoomSet;
    window.isRoomInOccupiedSet = isRoomInOccupiedSet;
    window.findRoomCollisions = findRoomCollisions;
    window.getStatusObj = getStatusObj;
    window.getNextStatus = getNextStatus;
    window.applyStatusStyle = applyStatusStyle;
    window.RESTRICTION_STATES = RESTRICTION_STATES;
    window.getRestrictionState = getRestrictionState;
    window.getNextRestrictionState = getNextRestrictionState;
    window.restrictionStateToFlags = restrictionStateToFlags;
    window.getRestrictionBadgeHtml = getRestrictionBadgeHtml;
}

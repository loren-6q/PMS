// ==========================================================================
// parser/room-assigner.js - Intelligent Room Suggestion & Event Tetris
// Wild & Wandering Property Management System
// ==========================================================================

import { parseYMD, getLocalYMD } from '../core/dates.js';
import { toCanonicalPropId, getActivePropertyId, resolveHotelRoom, matchesRoom } from '../core/properties.js';
import { isOccupyingBooking, getBookingRoomList, datesOverlap, getOccupiedRoomSet, isRoomInOccupiedSet, findRoomCollisions } from '../core/occupancy.js';

export function getBaseRoomId(roomOrId, roomsList = (typeof window !== 'undefined' ? window.hotelRooms : [])) {
    if (!roomOrId) return '';
    if (typeof roomOrId === 'string') {
        const resolved = resolveHotelRoom(roomOrId, roomsList);
        if (resolved) roomOrId = resolved;
    }
    if (typeof roomOrId === 'object') {
        if (roomOrId.parentRoom) return roomOrId.parentRoom;
        if (roomOrId.baseRoom) return roomOrId.baseRoom;
        roomOrId = roomOrId.id || '';
    }
    const str = String(roomOrId).trim();
    if (str.includes('№')) return str.split('№')[0].trim();
    const dashMatch = str.match(/^([A-Za-z0-9]+)[-_]/);
    if (dashMatch) return dashMatch[1];
    return str.replace(/\s*(?:bed|bunk).*$/i, '').trim();
}

const TIER_MODIFIERS = [
    'partial', 'side', 'semi', 'garden', 'ocean', 'sea', 'beach', 'beachfront',
    'pool', 'mountain', 'deluxe', 'superior', 'budget', 'economy', 'family', 'suite'
];

function normalizeCategoryString(str) {
    return String(str || '').toLowerCase()
        .replace(/\b(rooms?|with|balcony|terrace|the|a|an)\b/g, '')
        .replace(/[\s\-_]+/g, '')
        .trim();
}

function hasModifierMismatch(a, b) {
    const la = String(a || '').toLowerCase();
    const lb = String(b || '').toLowerCase();
    for (const mod of TIER_MODIFIERS) {
        const re = new RegExp(`\\b${mod}`, 'i');
        if (re.test(la) !== re.test(lb)) return true;
    }
    return false;
}

export function matchCategoryName(rawCat, availableCategories = []) {
    if (!rawCat || !Array.isArray(availableCategories) || availableCategories.length === 0) {
        return rawCat;
    }

    const cats = [...new Set(availableCategories.filter(Boolean))].sort((a, b) => b.length - a.length);
    const lowerRaw = rawCat.trim().toLowerCase();

    // 1. Exact case-insensitive match
    for (const c of cats) {
        if (c.trim().toLowerCase() === lowerRaw) return c;
    }

    // 2. Exact space/filler-normalized match ("Partial Oceanview King Room" == "Partial Ocean View King")
    const normRaw = normalizeCategoryString(rawCat);
    if (normRaw) {
        for (const c of cats) {
            if (normalizeCategoryString(c) === normRaw) return c;
        }
    }

    // 3. Safe substring match (blocks modifier mismatches like Partial vs Oceanview)
    for (const c of cats) {
        if (hasModifierMismatch(rawCat, c)) continue;
        const lowerC = c.trim().toLowerCase();
        if (lowerRaw.includes(lowerC) || lowerC.includes(lowerRaw)) return c;
    }

    // 4. Safe normalized substring match
    if (normRaw) {
        for (const c of cats) {
            if (hasModifierMismatch(rawCat, c)) continue;
            const normC = normalizeCategoryString(c);
            if (normC && (normRaw.includes(normC) || normC.includes(normRaw))) {
                return c;
            }
        }
    }

    return rawCat;
}

export function suggestRoomsForBooking(bookingParams) {
    const { checkIn, checkOut, bookedType, bookedTypes, roomHintsList, unitCount = 1, excludeBookingId = null } = bookingParams;
    const rawRooms = (window.hotelRooms && window.hotelRooms.length)
        ? window.hotelRooms
        : (window.rooms || window.currentPropertyConfig?.rooms || []);

    const staffBookings = window.staff || [];

    const rawProp = window.currentPropertyId
        || window.getCurrentPropertyId?.()
        || window.currentPropertyConfig?.id
        || getActivePropertyId();
    const curProp = toCanonicalPropId(rawProp || '');

    const hotelRooms = rawRooms.filter(r => {
        if (r.inactive) return false;
        if (r.property && curProp) {
            return toCanonicalPropId(r.property) === curProp;
        }
        return true;
    });

    if (!checkIn || !checkOut || hotelRooms.length === 0) {
        return Array(unitCount).fill("");
    }

    const sIn = parseYMD(checkIn);
    const sOut = parseYMD(checkOut);
    if (isNaN(sIn) || isNaN(sOut) || sIn >= sOut) {
        return Array(unitCount).fill("");
    }

    const slotTargets = [];
    for (let i = 0; i < unitCount; i++) {
        if (Array.isArray(bookedTypes) && bookedTypes[i]) {
            slotTargets.push(bookedTypes[i]);
        } else if (bookedType) {
            slotTargets.push(bookedType);
        } else {
            slotTargets.push("");
        }
    }

    const occupiedSet = getOccupiedRoomSet({
        propertyId: curProp,
        checkIn,
        checkOut,
        excludeBookingId,
        bookings: staffBookings,
        hotelRooms
    });

    const propertyEvents = window.currentPropertyConfig?.events || window.fmpDates || [];
    let isEventStay = false;
    for (let d = new Date(sIn); d < new Date(sOut); d.setDate(d.getDate() + 1)) {
        if (propertyEvents.includes(getLocalYMD(d))) {
            isEventStay = true;
            break;
        }
    }

    const getRoommateBookings = (room) => {
        const baseRoom = getBaseRoomId(room, hotelRooms);
        return staffBookings.filter(b => {
            if (!b || b.id === excludeBookingId) return false;
            const bProp = toCanonicalPropId(b.property || '');
            if (curProp && bProp !== curProp) return false;
            const rList = getBookingRoomList(b);
            if (rList.length === 0 || !isOccupyingBooking(b.status, true)) return false;
            if (!datesOverlap(checkIn, checkOut, b.checkIn, b.checkOut)) return false;
            return rList.some(rid => getBaseRoomId(rid, hotelRooms) === baseRoom);
        });
    };

    const availableCategories = [...new Set(
        hotelRooms.flatMap(r => [r.category, r.type]).filter(Boolean)
    )];

    const alreadyClaimedInBooking = [];
    const allocated = [];

    for (let i = 0; i < unitCount; i++) {
        const rawTarget = slotTargets[i] || "";
        const slotHints = (Array.isArray(roomHintsList) && Array.isArray(roomHintsList[i]))
            ? roomHintsList[i].map(h => String(h).trim().toUpperCase())
            : [];

        let matchingRooms = [];

        // 1. Strict match against the resolved canonical PMS category
        if (rawTarget) {
            const matchedCat = matchCategoryName(rawTarget, availableCategories);
            const resolvedLower = matchedCat.trim().toLowerCase();
            const resolvedNorm = normalizeCategoryString(matchedCat);

            matchingRooms = hotelRooms.filter(r => {
                const c1 = (r.category || '').trim().toLowerCase();
                const c2 = (r.type || '').trim().toLowerCase();
                if (c1 === resolvedLower || c2 === resolvedLower) return true;
                if (resolvedNorm) {
                    if (c1 && !hasModifierMismatch(matchedCat, c1) && normalizeCategoryString(c1) === resolvedNorm) return true;
                    if (c2 && !hasModifierMismatch(matchedCat, c2) && normalizeCategoryString(c2) === resolvedNorm) return true;
                }
                return false;
            });
        }

        // 2. Fallback: Match directly via parenthetical room number hints or aliases
        if (matchingRooms.length === 0 && slotHints.length > 0) {
            matchingRooms = hotelRooms.filter(r => slotHints.some(h => matchesRoom(h, r, hotelRooms)));
        }

        if (matchingRooms.length === 0) {
            allocated.push("");
            continue;
        }

        // 3. Filter candidate rooms free of date collisions and not yet claimed by an earlier slot
        const availableRooms = matchingRooms.filter(room => {
            if (alreadyClaimedInBooking.some(claimedId => matchesRoom(claimedId, room, hotelRooms))) {
                return false;
            }
            if (isRoomInOccupiedSet(room.id, occupiedSet, hotelRooms)) {
                return false;
            }
            return findRoomCollisions({
                bookingId: excludeBookingId,
                propertyId: curProp,
                checkIn,
                checkOut,
                roomIds: [room.id],
                bookings: staffBookings,
                hotelRooms
            }).length === 0;
        });

        if (availableRooms.length === 0) {
            allocated.push("");
            continue;
        }

        const isDormCategory = rawTarget.toLowerCase().includes('dorm') || availableRooms.some(r => r.isDorm);

        availableRooms.sort((a, b) => {
            let scoreA = 0;
            let scoreB = 0;

            const roommatesA = getRoommateBookings(a);
            const roommatesB = getRoommateBookings(b);

            if (isEventStay && isDormCategory) {
                if (roommatesA.some(r => r.checkOut === checkOut)) scoreA += 500;
                if (roommatesB.some(r => r.checkOut === checkOut)) scoreB += 500;

                if (roommatesA.some(r => r.checkIn === checkIn)) scoreA += 400;
                if (roommatesB.some(r => r.checkIn === checkIn)) scoreB += 400;

                if (roommatesA.length > 0) scoreA += 200;
                if (roommatesB.length > 0) scoreB += 200;
            } else if (isDormCategory) {
                if (roommatesA.length > 0 && roommatesB.length === 0) scoreA += 500;
                if (roommatesB.length > 0 && roommatesA.length === 0) scoreB += 500;
                if (roommatesA.length !== roommatesB.length) {
                    scoreA += roommatesA.length * 50;
                    scoreB += roommatesB.length * 50;
                }
            }

            const rankA = a.priorityRank !== undefined ? a.priorityRank : 99;
            const rankB = b.priorityRank !== undefined ? b.priorityRank : 99;
            scoreA += Math.max(0, 100 - rankA);
            scoreB += Math.max(0, 100 - rankB);

            if (scoreA !== scoreB) {
                return scoreB - scoreA;
            }

            return (a.name || a.id).localeCompare((b.name || b.id), undefined, { numeric: true, sensitivity: 'base' });
        });

        const chosen = availableRooms[0];
        alreadyClaimedInBooking.push(chosen.id);
        allocated.push(chosen.id);
    }

    return allocated;
}

export function suggestClosestAvailableRoom({
    checkIn = '',
    checkOut = '',
    referenceRoomIds = [],
    excludeRoomIds = [],
    excludeBookingId = null,
    bookedType = '',
    bookings = (typeof window !== 'undefined' ? (window.staff || []) : []),
    hotelRooms: rawRoomsInput = (typeof window !== 'undefined' ? (window.hotelRooms || []) : []),
    propertyId = ''
} = {}) {
    if (!checkIn || !checkOut) return "";
    const sIn = parseYMD(checkIn);
    const sOut = parseYMD(checkOut);
    if (isNaN(sIn) || isNaN(sOut) || sIn >= sOut) return "";

    const rawProp = propertyId
        || (typeof window !== 'undefined' && (window.currentPropertyId || window.getCurrentPropertyId?.() || window.currentPropertyConfig?.id))
        || getActivePropertyId();
    const curProp = toCanonicalPropId(rawProp || '');

    const rawRooms = (Array.isArray(rawRoomsInput) && rawRoomsInput.length)
        ? rawRoomsInput
        : (typeof window !== 'undefined' ? (window.rooms || window.currentPropertyConfig?.rooms || []) : []);

    const activeRooms = rawRooms.filter(r => {
        if (!r || r.inactive) return false;
        if (r.property && curProp) {
            return toCanonicalPropId(r.property) === curProp;
        }
        return true;
    });
    if (activeRooms.length === 0) return "";

    const excludedList = [...(referenceRoomIds || []), ...(excludeRoomIds || [])].filter(Boolean);
    const occupiedSet = getOccupiedRoomSet({
        propertyId: curProp,
        checkIn,
        checkOut,
        excludeBookingId,
        includeCheckedOut: true,
        bookings,
        hotelRooms: activeRooms
    });

    const isRoomAvailable = room => {
        if (!room || !room.id) return false;
        if (excludedList.some(exId => matchesRoom(exId, room, activeRooms))) return false;
        if (isRoomInOccupiedSet(room.id, occupiedSet, activeRooms)) return false;
        return findRoomCollisions({
            bookingId: excludeBookingId,
            propertyId: curProp,
            checkIn,
            checkOut,
            roomIds: [room.id],
            includeCheckedOut: true,
            bookings,
            hotelRooms: activeRooms
        }).length === 0;
    };

    const availableRooms = activeRooms
        .map((room, idx) => ({ room, idx }))
        .filter(item => isRoomAvailable(item.room));
    if (availableRooms.length === 0) return "";

    const validRefs = (referenceRoomIds || []).filter(Boolean);
    const lastRef = validRefs.length > 0 ? validRefs[validRefs.length - 1] : '';
    const resolvedAnchor = lastRef ? resolveHotelRoom(lastRef, activeRooms) : null;
    const anchorIdx = resolvedAnchor
        ? activeRooms.findIndex(r => matchesRoom(r.id, resolvedAnchor.id, activeRooms))
        : -1;

    if (anchorIdx !== -1) {
        const anchorRoom = activeRooms[anchorIdx];
        const anchorBase = String(getBaseRoomId(anchorRoom, activeRooms) || '').trim().toLowerCase();
        const anchorCat = String(anchorRoom.category || anchorRoom.type || '').trim().toLowerCase();

        availableRooms.sort((a, b) => {
            const getRank = item => {
                const r = item.room;
                const candBase = String(getBaseRoomId(r, activeRooms) || '').trim().toLowerCase();
                const candCat = String(r.category || r.type || '').trim().toLowerCase();
                const sameBase = Boolean(anchorBase && candBase && candBase === anchorBase);
                const sameCat = Boolean(anchorCat && candCat && candCat === anchorCat);
                const tier = sameBase ? 0 : (sameCat ? 1 : 2);
                const delta = item.idx - anchorIdx;
                const isBackward = delta < 0 ? 1 : 0;
                const dist = Math.abs(delta);
                return { tier, isBackward, dist, idx: item.idx };
            };
            const ra = getRank(a);
            const rb = getRank(b);
            if (ra.tier !== rb.tier) return ra.tier - rb.tier;
            if (ra.tier === 0 && ra.isBackward !== rb.isBackward) return ra.isBackward - rb.isBackward;
            if (ra.dist !== rb.dist) return ra.dist - rb.dist;
            if (ra.isBackward !== rb.isBackward) return ra.isBackward - rb.isBackward;
            return ra.idx - rb.idx;
        });

        return availableRooms[0].room.id;
    }

    if (bookedType) {
        const typePicks = suggestRoomsForBooking({
            checkIn,
            checkOut,
            bookedType,
            unitCount: excludedList.length + 1,
            excludeBookingId
        }) || [];
        const picked = typePicks.find(id => {
            if (!id) return false;
            const rm = resolveHotelRoom(id, activeRooms);
            return rm && isRoomAvailable(rm);
        });
        if (picked) return picked;
    }

    return availableRooms[0].room.id;
}

if (typeof window !== 'undefined') {
    window.suggestRoomsForBooking = suggestRoomsForBooking;
    window.suggestClosestAvailableRoom = suggestClosestAvailableRoom;
    window.matchCategoryName = matchCategoryName;
}

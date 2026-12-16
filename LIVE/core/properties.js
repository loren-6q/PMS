// ==========================================================================
// core/properties.js - Dynamic Firestore Property Catalog & Config Loader
// Wild & Wandering Property Management System
// ==========================================================================

import { db, auth, appId } from './config.js';
import { signInAnonymously } from "https://www.gstatic.com/firebasejs/11.6.1/firebase-auth.js";
import { collection, getDocs, doc, getDoc } from "https://www.gstatic.com/firebasejs/11.6.1/firebase-firestore.js";

/**
 * Loads all property documents from Firestore into memory.
 */
export async function loadPropertiesCatalog() {
    if (window.availableProperties && window.availableProperties.length > 0) {
        return window.availableProperties;
    }
    try {
        if (!auth.currentUser) {
            await signInAnonymously(auth);
        }
        const snap = await getDocs(collection(db, 'artifacts', appId, 'public', 'data', 'properties'));
        const props = snap.docs.map(d => ({ id: d.id, ...d.data() }));
        window.availableProperties = props;
        window.activePropertiesList = props; // alias for compatibility
        return props;
    } catch (err) {
        console.error("[Properties Catalog Load Error]:", err);
        return [];
    }
}

/**
 * Loads a single property config document from Firestore.
 */
export async function getActivePropertyConfig(propId) {
    try {
        if (!auth.currentUser) await signInAnonymously(auth);
        const targetId = toCanonicalPropId(propId || getActivePropertyId());
        const snap = await getDoc(doc(db, 'artifacts', appId, 'public', 'data', 'properties', targetId));
        if (snap.exists()) {
            const data = { id: snap.id, ...snap.data() };
            window.currentPropertyConfig = data;
            return data;
        }
    } catch (err) {
        console.error("[Property Config Load Error]:", err);
    }
    return null;
}

/**
 * Dynamically resolves any raw input or slug against live Firestore documents.
 * Zero hardcoded dictionaries.
 */
export function toCanonicalPropId(rawId) {
    if (!rawId) {
        return localStorage.getItem('last_prop') || window.availableProperties?.[0]?.id || '';
    }
    const clean = String(rawId).trim().toLowerCase();
    const props = window.availableProperties || [];

    // 1. Exact match against Firestore document IDs
    const exact = props.find(p => p.id.toLowerCase() === clean);
    if (exact) return exact.id;

    // 2. Match against property short codes or names in Firestore
    const match = props.find(p => 
        (p.short && p.short.toLowerCase() === clean) ||
        (p.name && p.name.toLowerCase() === clean) ||
        p.id.toLowerCase().includes(clean)
    );
    if (match) return match.id;

    // 3. Fallback: return clean string
    return clean;
}

/**
 * Retrieves the active property ID from URL param or localStorage.
 */
export function getActivePropertyId() {
    const urlParams = new URLSearchParams(window.location.search);
    const pParam = urlParams.get('p') || localStorage.getItem('last_prop') || '';
    const canon = toCanonicalPropId(pParam);
    if (canon) localStorage.setItem('last_prop', canon);
    return canon;
}

/**
 * Returns the short display code (e.g. 'PROP1', 'PROP2') from Firestore metadata.
 */
export function toDisplayPropKey(propId) {
    const props = window.availableProperties || [];
    const match = props.find(p => p.id.toLowerCase() === String(propId).toLowerCase());
    return (match?.short || match?.id || propId || '').toUpperCase();
}

/**
 * Switches the active property, updates localStorage, and reloads with ?p= preserved.
 */
export function switchProperty(targetPropId) {
    const canon = toCanonicalPropId(targetPropId);
    localStorage.setItem('last_prop', canon);
    const url = new URL(window.location.href);
    url.searchParams.set('p', canon);
    window.location.href = url.toString();
}

export function parseChannexList(val) {
    if (Array.isArray(val)) return val;
    if (typeof val === 'string' && val.trim()) {
        try {
            const parsed = JSON.parse(val);
            return Array.isArray(parsed) ? parsed : [];
        } catch (e) {
            return [];
        }
    }
    return [];
}

export function serializeChannexList(arr) {
    return JSON.stringify(Array.isArray(arr) ? arr : []);
}

/**
 * Formats a canonical dorm bed display label: [Parent Room] № [01..NN].
 */
export function formatDormBedName(parentRoomName, bedNumber) {
    const cleanParent = String(parentRoomName || 'Dorm').trim();
    const paddedNum = String(bedNumber).padStart(2, '0');
    return `${cleanParent} № ${paddedNum}`;
}

export function tokenizeRoom(str) {
    if (!str) return [];
    return (String(str).toUpperCase().replace(/^ROOM\s+/, '').match(/[A-Z]+|\d+/g) || []).map(t => {
        const n = parseInt(t, 10);
        return isNaN(n) ? t : n;
    });
}

export function tokensMatch(t1, t2) {
    if (!t1.length || !t2.length || t1.length !== t2.length) return false;
    return t1.every((v, i) => v === t2[i]);
}

const isOpaqueGeneratedRoomId = str => /^(RM|BED)_/i.test(String(str || '').trim());
const stripRoomPunct = str => String(str || '').trim().toUpperCase().replace(/[№#\-_:\s]/g, '');

export function isDormRoomObj(hr) {
    if (!hr || typeof hr !== 'object') return false;
    const cat = String(hr.category || hr.type || '').toLowerCase();
    const bunk = String(hr.bunk || hr.bed || '').toLowerCase();
    const isPrivate = bunk.includes('private') || cat.includes('private') || hr.rule === 'private' || hr.isDorm === false;
    if (isPrivate) return false;
    return hr.isDorm === true ||
        (hr.rule && hr.rule !== 'private') ||
        cat.includes('dorm') ||
        bunk.includes('top') ||
        bunk.includes('bottom') ||
        bunk.includes('bot') ||
        (Boolean(hr.parentRoom) && hr.parentRoom !== hr.id);
}

function formatResolvedRoomName(hr) {
    if (!hr || typeof hr !== 'object') return '';
    if (isDormRoomObj(hr)) {
        if (hr.parentRoom && hr.bedNumber !== undefined && hr.bedNumber !== null) {
            return formatDormBedName(hr.parentRoom, hr.bedNumber);
        }
        if (hr.name && !/\bBed\s+\d+$/i.test(hr.name)) return hr.name;
        if (hr.parentRoom && hr.bedLabel) return `${hr.parentRoom} ${hr.bedLabel}`;
    }
    return hr.name || hr.id || '';
}

function normalizeDormBedTokens(tokens) {
    if (!Array.isArray(tokens) || tokens.length < 3) return tokens || [];
    const last = tokens[tokens.length - 1];
    const prev = tokens[tokens.length - 2];
    if (typeof last === 'number' && typeof prev === 'string' && /^(BED|NO|NUM|NR)$/.test(prev)) {
        return [...tokens.slice(0, -2), last];
    }
    return tokens;
}

function humanTokensMatch(candidateTokens, inputTokens, isDormCandidate) {
    if (!candidateTokens.length || !inputTokens.length) return false;
    if (tokensMatch(candidateTokens, inputTokens)) return true;
    if (!isDormCandidate) return false;
    return tokensMatch(normalizeDormBedTokens(candidateTokens), normalizeDormBedTokens(inputTokens));
}

export function resolveHotelRoom(rid, roomsList = (window.hotelRooms || [])) {
    if (!rid || !Array.isArray(roomsList) || roomsList.length === 0) return null;
    const raw = String(rid).trim();
    if (!raw) return null;
    const upper = raw.toUpperCase();
    const clean = stripRoomPunct(raw);
    const orderedRooms = [
        ...roomsList.filter(r => r && !r.inactive),
        ...roomsList.filter(r => r && r.inactive)
    ];

    // 1. Exact primary ID match (active-first, case-sensitive then case-insensitive)
    const exactCs = orderedRooms.find(r => r.id === raw);
    if (exactCs) return exactCs;
    const exactCi = orderedRooms.find(r => String(r.id || '').trim().toUpperCase() === upper);
    if (exactCi) return exactCi;

    // 2. Punctuation-stripped primary ID match
    if (clean) {
        const cleanIdMatch = orderedRooms.find(r => stripRoomPunct(r.id) === clean);
        if (cleanIdMatch) return cleanIdMatch;
    }

    // 3. Tokenized match only for legacy human-readable room IDs (never opaque rm_/bed_ IDs)
    const targetTokens = tokenizeRoom(raw);
    if (!isOpaqueGeneratedRoomId(raw) && targetTokens.length > 0) {
        const tokenIdMatch = orderedRooms.find(r => !isOpaqueGeneratedRoomId(r.id) && tokensMatch(tokenizeRoom(r.id), targetTokens));
        if (tokenIdMatch) return tokenIdMatch;
    }

    // 4. Current human display name match (for bookings or scans holding room display names)
    const nameMatch = orderedRooms.find(r => {
        const disp = formatResolvedRoomName(r).trim().toUpperCase();
        const nm = String(r.name || '').trim().toUpperCase();
        return (disp && disp === upper) || (nm && nm === upper);
    });
    if (nameMatch) return nameMatch;

    // 5. Historical alias / legacy ID match (preserved across renames)
    const getAliases = r => [
        ...(Array.isArray(r.aliases) ? r.aliases : []),
        ...(Array.isArray(r.legacyIds) ? r.legacyIds : [])
    ].filter(Boolean);

    const aliasExact = orderedRooms.find(r => getAliases(r).some(a => String(a).trim().toUpperCase() === upper));
    if (aliasExact) return aliasExact;

    // 6. Tokenized human display-name / non-opaque alias match (handles "Dorm 1 № 1", "Dorm 1 Bed 01", "Dorm 1 - 1")
    if (!isOpaqueGeneratedRoomId(raw) && targetTokens.length > 0) {
        const tokenNameMatch = orderedRooms.find(r => {
            const dorm = isDormRoomObj(r);
            const disp = formatResolvedRoomName(r);
            const nm = String(r.name || '').trim();
            if (disp && humanTokensMatch(tokenizeRoom(disp), targetTokens, dorm)) return true;
            if (nm && humanTokensMatch(tokenizeRoom(nm), targetTokens, dorm)) return true;
            return getAliases(r).some(a => !isOpaqueGeneratedRoomId(a) && humanTokensMatch(tokenizeRoom(a), targetTokens, dorm));
        });
        if (tokenNameMatch) return tokenNameMatch;
    }

    // 7. Punctuation-stripped fallback for aliases & names
    if (clean) {
        const aliasClean = orderedRooms.find(r => getAliases(r).some(a => stripRoomPunct(a) === clean));
        if (aliasClean) return aliasClean;

        const nameClean = orderedRooms.find(r => {
            const dispClean = stripRoomPunct(formatResolvedRoomName(r));
            const nmClean = stripRoomPunct(r.name);
            return (dispClean && dispClean === clean) || (nmClean && nmClean === clean);
        });
        if (nameClean) return nameClean;
    }

    return null;
}

export function resolveCanonicalRoomId(rid, roomsList = (window.hotelRooms || [])) {
    if (!rid) return rid;
    const hr = resolveHotelRoom(rid, roomsList);
    return hr ? hr.id : rid;
}

export function getRoomDisplayName(ridOrObj, roomsList = (window.hotelRooms || [])) {
    if (!ridOrObj) return '';
    if (typeof ridOrObj === 'object') return formatResolvedRoomName(ridOrObj);
    const hr = resolveHotelRoom(ridOrObj, roomsList);
    return hr ? formatResolvedRoomName(hr) : String(ridOrObj || '');
}

export function matchesRoom(assignedRoom, targetRoom, roomsList = (window.hotelRooms || [])) {
    if (!assignedRoom || !targetRoom) return false;
    const targetObj = typeof targetRoom === 'object' ? targetRoom : null;
    const targetId = targetObj ? targetObj.id : targetRoom;
    if (!targetId) return false;

    const strA = String(assignedRoom).trim().toUpperCase();
    const strB = String(targetId).trim().toUpperCase();
    if (strA === strB) return true;
    const cleanA = stripRoomPunct(assignedRoom);
    const cleanB = stripRoomPunct(targetId);
    if (cleanA && cleanB && cleanA === cleanB) return true;

    if (Array.isArray(roomsList) && roomsList.length > 0) {
        const resolvedAssigned = resolveHotelRoom(assignedRoom, roomsList);
        const resolvedTarget = targetObj || resolveHotelRoom(targetId, roomsList) || { id: targetId };
        if (resolvedAssigned && resolvedAssigned.id === resolvedTarget.id) return true;
    }

    if (targetObj) {
        const aliases = [
            targetObj.name,
            formatResolvedRoomName(targetObj),
            ...(Array.isArray(targetObj.aliases) ? targetObj.aliases : []),
            ...(Array.isArray(targetObj.legacyIds) ? targetObj.legacyIds : [])
        ].filter(Boolean);
        return aliases.some(a => {
            const u = String(a).trim().toUpperCase();
            return u === strA || (cleanA && stripRoomPunct(a) === cleanA);
        });
    }

    return false;
}

export function normalizeCatKey(str) {
    return String(str || '')
        .trim()
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, ' ')
        .trim();
}

/**
 * Case-insensitive canonical room category resolver.
 */
export function resolveRoomCategory(rawName, roomTypes = (window.roomTypes || [])) {
    if (!rawName || !Array.isArray(roomTypes) || roomTypes.length === 0) return '';
    const clean = String(rawName).trim().toLowerCase();
    const exact = roomTypes.find(r => String(r).trim().toLowerCase() === clean);
    if (exact) return exact;

    const norm = normalizeCatKey(rawName);
    if (!norm) return '';
    return roomTypes.find(r => normalizeCatKey(r) === norm) || '';
}

/**
 * Classifies active room categories into dorms vs privates.
 */
export function getClassifiedRooms() {
    const all = [...(window.roomTypes || [])];
    const hotelRooms = window.hotelRooms || [];
    const dormSet = new Set();
    const privSet = new Set();

    hotelRooms.forEach(hr => {
        const cat = hr.category || hr.type;
        if (!cat) return;
        if (hr.rule === 'private') privSet.add(cat);
        else if (hr.rule) dormSet.add(cat);
    });

    const dorms = all.filter(rt => dormSet.has(rt) || (!privSet.has(rt) && /dorm|bed|bunk/i.test(rt)));
    const privates = all.filter(rt => !dorms.includes(rt));
    return { all, dorms, privates };
}

/**
 * Resolves the canonical Private and Dorm Master Anchors with safe fallbacks.
 */
export function getResolvedAnchors() {
    const { all, dorms, privates } = getClassifiedRooms();
    let anchorP = resolveRoomCategory(window.pricingRules?.anchorPrivate, all);
    if (!anchorP) anchorP = privates[0] || all[0] || '';

    let anchorD = resolveRoomCategory(window.pricingRules?.anchorDorm, all);
    if (!anchorD) anchorD = dorms[0] || (all[1] && all[1] !== anchorP ? all[1] : '');

    return { anchorP, anchorD };
}

// Global window bridges
if (typeof window !== 'undefined') {
    window.loadPropertiesCatalog = loadPropertiesCatalog;
    window.getActivePropertyConfig = getActivePropertyConfig;
    window.toCanonicalPropId = toCanonicalPropId;
    window.getActivePropertyId = getActivePropertyId;
    window.toDisplayPropKey = toDisplayPropKey;
    window.switchProperty = switchProperty;
    window.formatDormBedName = formatDormBedName;
    window.tokenizeRoom = tokenizeRoom;
    window.tokensMatch = tokensMatch;
    window.isDormRoomObj = isDormRoomObj;
    window.resolveHotelRoom = resolveHotelRoom;
    window.resolveCanonicalRoomId = resolveCanonicalRoomId;
    window.getRoomDisplayName = getRoomDisplayName;
    window.matchesRoom = matchesRoom;
    window.resolveRoomCategory = resolveRoomCategory;
    window.getClassifiedRooms = getClassifiedRooms;
    window.getResolvedAnchors = getResolvedAnchors;
}

// ==========================================================================
// cm/cm-ripple.js - Bidirectional Relational Pricing Propagation Engine
// Wild & Wandering Channel Manager
// ==========================================================================

import { parseYMD, getLocalYMD, getNearestEvent } from '../core/dates.js';
import { roundCurrency } from '../core/money.js';
import { resolveChannelCode, isEventRatePlan } from '../core/channels.js';
import { resolveRoomCategory } from '../core/properties.js';

// --- Apply Arithmetic Operator to Base Rate ---
export function applyMath(baseVal, type, modifier, isReverse = false) {
    if (baseVal === "" || baseVal == null || isNaN(parseFloat(baseVal))) return "";
    const val = parseFloat(baseVal);
    let mod = parseFloat(modifier);
    if (isNaN(mod)) mod = 0;

    let res = val;
    if (type === '=' || type === 'sync') res = val;
    else if (!isReverse) {
        if (type === '+' || type === '+$' || type === 'add') res = Math.max(0, val + mod);
        if (type === '-' || type === '-$' || type === 'sub') res = Math.max(0, val - mod);
        if (type === '+%' || type === 'add_pct') res = val * (1 + (mod / 100));
        if (type === '-%' || type === 'sub_pct') res = Math.max(0, val * (1 - (mod / 100)));
    } else {
        if (type === '+' || type === '+$' || type === 'add') res = Math.max(0, val - mod);
        if (type === '-' || type === '-$' || type === 'sub') res = Math.max(0, val + mod);
        if (type === '+%' || type === 'add_pct') res = val / (1 + (mod / 100));
        if (type === '-%' || type === 'sub_pct') res = Math.max(0, val * (1 - (mod / 100)));
    }
    return roundCurrency(res);
}

export { getNearestEvent };

// --- Resolve Single-Night CM Rate ('DEF_NON_REF' | 'DIR_NON_REF' | 'DEF_EVT_NON_REF' | 'DIR_EVT_NON_REF') ---
function applyDirectChannelRule(baseRate) {
    if (baseRate === null || baseRate === undefined || isNaN(parseFloat(baseRate))) return null;
    let computed = parseFloat(baseRate);
    const rulesList = window.pricingRules?.channelRules || [];
    let rule = rulesList.find(r => resolveChannelCode(r.code) === 'WEB')
            || window.pricingRules?.channels?.['WEB']
            || window.pricingRules?.channels?.['DIR']
            || window.pricingRules?.channels?.['DIRECT'];

    if (!rule) {
        const legacyDirPct = parseFloat(window.pricingRules?.directDiscountPct ?? window.pricingRules?.webDiscountPct);
        if (!isNaN(legacyDirPct) && legacyDirPct !== 0) {
            rule = { op: '-%', val: Math.abs(legacyDirPct) };
        }
    }

    if (rule) {
        const op = rule.op || rule.type || 'sync';
        const val = rule.val ?? (rule.markupPct || 0);
        computed = applyMath(computed, op, val);
    }
    return roundCurrency(computed);
}

export function getCmNightRate(dateStr, roomCategory, planType = 'DEF_NON_REF', options = {}) {
    const timeline = window.masterPricing?.timeline || {};
    const dayObj = timeline[dateStr] || {};
    const allRooms = window.roomTypes || [];
    const canonicalRoom = resolveRoomCategory(roomCategory, allRooms) || roomCategory;
    const roomObj = dayObj[canonicalRoom] || dayObj[roomCategory] || {};
    const eventsList = (window.eventDates && window.eventDates.length) ? window.eventDates : (window.fmpDates || []);

    if (planType === 'DEF_EVT_NON_REF' || planType === 'DIR_EVT_NON_REF') {
        const applyDir = planType === 'DIR_EVT_NON_REF';
        if (roomObj.fmp !== undefined && roomObj.fmp !== "" && !isNaN(parseFloat(roomObj.fmp))) {
            const rawFmp = roundCurrency(parseFloat(roomObj.fmp));
            return applyDir ? applyDirectChannelRule(rawFmp) : rawFmp;
        }
        // On peak day, event rate equals peak standard rate if fmp is blank
        const dMs = parseYMD(dateStr);
        if (dMs && getNearestEvent(dMs, eventsList) === 0 && roomObj.std !== undefined && roomObj.std !== "" && !isNaN(parseFloat(roomObj.std))) {
            const rawPeak = roundCurrency(parseFloat(roomObj.std));
            return applyDir ? applyDirectChannelRule(rawPeak) : rawPeak;
        }
        // Outside event curve dates, fall back cleanly
        const fallback = options?.fallbackPlan || 'DIR_NON_REF';
        return getCmNightRate(dateStr, canonicalRoom, fallback, options);
    }

    if (roomObj.std === undefined || roomObj.std === "" || isNaN(parseFloat(roomObj.std))) return null;
    const stdRate = roundCurrency(parseFloat(roomObj.std));

    if (planType === 'DIR_NON_REF') {
        return applyDirectChannelRule(stdRate);
    }

    return stdRate;
}

// --- Compute Multi-Night CM Stay Quote & Restrictions ---
export function getCmStayQuote({ checkIn, nights = 1, roomCategory, planType = 'DEF_NON_REF', fallbackPlan = null } = {}) {
    const startMs = parseYMD(checkIn);
    const numNights = Math.max(1, parseInt(nights, 10) || 1);
    if (!startMs || !roomCategory) {
        return {
            complete: false,
            nights: numNights,
            foundNights: 0,
            total: null,
            avgNightly: null,
            nightly: [],
            hasFmpRates: false,
            hasEventPeak: false,
            restrictions: { stop: false, cta: false, maxMinStay: 0 }
        };
    }

    const timeline = window.masterPricing?.timeline || {};
    const allRooms = window.roomTypes || [];
    const canonicalRoom = resolveRoomCategory(roomCategory, allRooms) || roomCategory;
    const eventsList = (window.eventDates && window.eventDates.length) ? window.eventDates : (window.fmpDates || []);
    const isEvtPlan = planType === 'DEF_EVT_NON_REF' || planType === 'DIR_EVT_NON_REF';

    let total = 0;
    let foundNights = 0;
    const nightly = [];
    let stop = false;
    let cta = false;
    let maxMinStay = 0;
    let hasFmpRates = false;
    let hasEventPeak = false;

    for (let i = 0; i < numNights; i++) {
        const dMs = startMs + (i * 86400000);
        const dStr = new Date(dMs).toISOString().split('T')[0];
        const rate = getCmNightRate(dStr, canonicalRoom, planType, { fallbackPlan });
        const dayObj = timeline[dStr] || {};
        const dayRoom = dayObj[canonicalRoom] || dayObj[roomCategory] || {};
        const globalObj = dayObj.GLOBAL || {};
        const evtRestr = dayObj.evtRestrictions || {};

        if (dayRoom.fmp !== undefined && dayRoom.fmp !== "" && !isNaN(parseFloat(dayRoom.fmp))) {
            hasFmpRates = true;
        }
        if (getNearestEvent(dMs, eventsList) === 0) {
            hasEventPeak = true;
        }

        const nightStop = (isEvtPlan && (dayRoom.evt_stop ?? evtRestr.stop))
            ? true
            : Boolean(dayRoom.stop || dayRoom.stopSell || globalObj.stop);
        if (nightStop) stop = true;

        if (i === 0) {
            const nightCta = (isEvtPlan && dayRoom.evt_cta !== undefined && dayRoom.evt_cta !== null && dayRoom.evt_cta !== "")
                ? Boolean(dayRoom.evt_cta)
                : ((isEvtPlan && evtRestr.cta !== undefined && evtRestr.cta !== null && evtRestr.cta !== "")
                    ? Boolean(evtRestr.cta)
                    : Boolean(dayRoom.cta || globalObj.cta));
            if (nightCta) cta = true;
        }

        const pickFirstVal = (...vals) => {
            for (const v of vals) {
                if (v !== undefined && v !== null && v !== "") return parseInt(v, 10) || 0;
            }
            return 0;
        };

        const mStay = isEvtPlan
            ? pickFirstVal(dayRoom.evt_min_arr, dayRoom.evt_min, evtRestr.min_arr, evtRestr.min, dayRoom.min_arr, dayRoom.min, globalObj.min_arr, globalObj.min)
            : pickFirstVal(dayRoom.min_arr, dayRoom.min, globalObj.min_arr, globalObj.min);
        if (mStay > maxMinStay) maxMinStay = mStay;

        nightly.push({ date: dStr, rate });
        if (rate !== null && !isNaN(rate)) {
            total += rate;
            foundNights++;
        }
    }

    const complete = foundNights === numNights;
    const roundedTotal = complete ? roundCurrency(total) : null;
    const avgNightly = complete ? roundCurrency(roundedTotal / numNights) : null;

    return {
        complete,
        nights: numNights,
        foundNights,
        total: roundedTotal,
        avgNightly,
        nightly,
        hasFmpRates,
        hasEventPeak,
        restrictions: { stop, cta, maxMinStay }
    };
}

// --- Compute Derived Rate Plan Price (With LOS, Channel, Policy & Promo Rules) ---
export function computeLosBreakdown(dateStr, room, ratePlan) {
    if (!ratePlan) return null;
    const dayObj = (window.masterPricing && window.masterPricing.timeline) ? (window.masterPricing.timeline[dateStr] || {}) : {};
    const roomObj = dayObj[room] || {};
    const isEvents = typeof window.isEventPricingEnabled === 'function' ? window.isEventPricingEnabled() : false;

    const isEvtProduct = isEventRatePlan(ratePlan);
    const isRefPolicy = (ratePlan.policy === 'ref' || ratePlan.policy === 'event-ref')
        || (/ref|refundable/i.test(ratePlan.ratePlanTitle || '') && !/non-?ref/i.test(ratePlan.ratePlanTitle || ''));

    let rawBasePrice;
    if (isEvtProduct) {
        if (!isEvents) return null;
        rawBasePrice = roomObj.fmp;
    } else {
        rawBasePrice = roomObj.std;
    }

    if (rawBasePrice === undefined || rawBasePrice === "" || isNaN(parseFloat(rawBasePrice))) return null;
    const basePrice = parseFloat(rawBasePrice);
    let computed = basePrice;

    // 1. Optional Length-of-Stay (Weekly / Monthly) Discount on Base Net
    const eventsSet = new Set(window.eventDates || []);
    const isEventDate = isEvents && eventsSet.has(dateStr);
    const isLosPlan = !!ratePlan.isLos;
    const rawLosDisc = isLosPlan ? Math.max(0, Math.min(95, parseFloat(ratePlan.losDiscountPct) || 0)) : 0;
    const appliedLosDiscPct = (isLosPlan && !(ratePlan.losExcludeEvents && isEventDate)) ? rawLosDisc : 0;
    if (appliedLosDiscPct > 0) {
        computed = applyMath(computed, '-%', appliedLosDiscPct);
    }
    const afterLosNet = roundCurrency(computed);

    // 2. Channel Rule (Commission Markup / Direct Discount)
    const rawChan = ratePlan.channel || 'DEF';
    const chanCode = resolveChannelCode(rawChan);
    let channelRule = null;

    if (chanCode !== 'DEF') {
        const rulesList = window.pricingRules?.channelRules || [];
        channelRule = rulesList.find(r => resolveChannelCode(r.code) === chanCode)
                   || window.pricingRules?.channels?.[chanCode]
                   || window.pricingRules?.channels?.[rawChan]
                   || null;

        if (!channelRule && chanCode === 'WEB') {
            const legacyDirPct = parseFloat(window.pricingRules?.directDiscountPct ?? window.pricingRules?.webDiscountPct);
            if (!isNaN(legacyDirPct) && legacyDirPct !== 0) {
                channelRule = { op: '-%', val: Math.abs(legacyDirPct) };
            }
        }

        if (channelRule) {
            const op = channelRule.op || channelRule.type || 'sync';
            const val = channelRule.val ?? (channelRule.markupPct || 0);
            computed = applyMath(computed, op, val);
        }
    }
    const afterChannel = roundCurrency(computed);

    // 3. Cancellation Policy Markup
    if (isRefPolicy) {
        const rType = (isEvtProduct && isEvents)
            ? (window.pricingRules?.evtRefType || '+%')
            : (window.pricingRules?.stdRefType || '+%');
        const rVal = (isEvtProduct && isEvents)
            ? (window.pricingRules?.evtRefVal ?? window.pricingRules?.evtRefundableMarkup ?? 25)
            : (window.pricingRules?.stdRefVal ?? window.pricingRules?.stdRefundableMarkup ?? 25);
        computed = applyMath(computed, rType, rVal);
    }
    const afterPolicy = roundCurrency(computed);

    // 4. Margin-Preserving OTA Promo Compensation
    const losMinNights = isLosPlan ? Math.max(1, parseInt(ratePlan.losMinNights, 10) || 7) : 1;
    const promoMode = isLosPlan ? (ratePlan.losPromoMode || 'inherit') : 'inherit';
    const promoResult = evaluatePromoStack(dateStr, chanCode, room, null, {
        stayNights: losMinNights,
        promoMode,
        includedPromoIds: Array.isArray(ratePlan.losIncludedPromoIds) ? ratePlan.losIncludedPromoIds : null
    });

    computed *= promoResult.multiplier;
    const pushedRate = roundCurrency(computed);

    // What guest actually pays if full active channel promos apply on the OTA side
    const fullChannelStack = evaluatePromoStack(dateStr, chanCode, room, null, { stayNights: losMinNights, promoMode: 'inherit' });
    const fullRemainingFactor = fullChannelStack.effectiveDiscountPct > 0
        ? (1 - (fullChannelStack.effectiveDiscountPct / 100))
        : 1;
    const appliedRemainingFactor = promoResult.effectiveDiscountPct > 0
        ? (1 - (promoResult.effectiveDiscountPct / 100))
        : 1;

    return {
        basePrice: roundCurrency(basePrice),
        isLosPlan,
        losMinNights,
        appliedLosDiscPct,
        afterLosNet,
        chanCode,
        channelRule,
        afterChannel,
        isRefPolicy,
        afterPolicy,
        promoMode,
        promoResult,
        fullChannelStack,
        pushedRate,
        guestPaysIfPlanPromosOnly: roundCurrency(pushedRate * appliedRemainingFactor),
        guestPaysIfFullChannelPromosApply: roundCurrency(pushedRate * fullRemainingFactor)
    };
}

export function computeDynamicPlanRate(dateStr, room, ratePlan) {
    const breakdown = computeLosBreakdown(dateStr, room, ratePlan);
    return breakdown ? breakdown.pushedRate : null;
}

// --- Evaluate Margin-Preserving OTA Promo Stack ---
export function evaluatePromoStack(dateStr, chanCode, room, asOfDateStr = null, options = {}) {
    const emptyRes = { applied: [], winner: null, superseded: [], stackable: [], multiplier: 1, effectiveDiscountPct: 0, totalMarkupPct: 0 };
    const resolvedChan = resolveChannelCode(chanCode);
    if (!resolvedChan || resolvedChan === 'DEF' || resolvedChan === 'WEB') {
        return emptyRes;
    }

    const promoMode = options?.promoMode || 'inherit';
    if (promoMode === 'none') {
        return emptyRes;
    }

    const stayNights = Math.max(1, parseInt(options?.stayNights, 10) || 1);
    const includedSet = (promoMode === 'custom' && Array.isArray(options?.includedPromoIds))
        ? new Set(options.includedPromoIds)
        : null;
    const excludedSet = Array.isArray(options?.excludedPromoIds)
        ? new Set(options.excludedPromoIds)
        : null;

    const asOf = asOfDateStr || getLocalYMD(new Date());
    const eventsSet = new Set(window.eventDates || []);

    const matching = (window.promoRules || []).filter(pr => {
        if (!pr || !pr.active || !pr.channel || pr.channel === 'ALL') return false;
        if (resolveChannelCode(pr.channel) !== resolvedChan) return false;
        if (includedSet && !includedSet.has(pr.id)) return false;
        if (excludedSet && excludedSet.has(pr.id)) return false;

        const minNights = Math.max(1, parseInt(pr.minNights, 10) || 1);
        if (stayNights < minNights) return false;

        const scopes = Array.isArray(pr.scopes) && pr.scopes.length ? pr.scopes : [pr.scope || 'ALL'];
        const isScopeMatch = scopes.includes('ALL') || (room && scopes.includes(room));
        if (!isScopeMatch) return false;

        const hasBookBounds = !!(pr.bookStart || pr.bookEnd);
        const bookAlw = pr.bookAlways !== undefined ? !!pr.bookAlways : !hasBookBounds;
        if (!bookAlw) {
            if (pr.bookStart && asOf < pr.bookStart) return false;
            if (pr.bookEnd && asOf > pr.bookEnd) return false;
        }

        const minAdv = parseInt(pr.minAdvanceDays, 10) || 0;
        if (minAdv > 0) {
            const leadDays = Math.round((parseYMD(dateStr) - parseYMD(asOf)) / 86400000);
            if (leadDays < minAdv) return false;
        }

        const stayAlw = pr.stayAlways !== undefined ? !!pr.stayAlways : !!pr.isAlways;
        const sStart = pr.stayStart || pr.startDate || '';
        const sEnd = pr.stayEnd || pr.endDate || '';
        if (!stayAlw) {
            if (sStart && dateStr < sStart) return false;
            if (sEnd && dateStr > sEnd) return false;
        }

        if (pr.excludeEvents && eventsSet.has(dateStr)) return false;
        if (Array.isArray(pr.excludedDates) && pr.excludedDates.includes(dateStr)) return false;

        return true;
    });

    const nonStacking = matching.filter(pr => !pr.stackable);
    const stackable = matching.filter(pr => !!pr.stackable);

    let winner = null;
    const superseded = [];
    nonStacking.forEach(pr => {
        if (!winner || (parseFloat(pr.discountPct) || 0) > (parseFloat(winner.discountPct) || 0)) {
            if (winner) superseded.push(winner);
            winner = pr;
        } else {
            superseded.push(pr);
        }
    });

    const applied = [
        ...(winner ? [winner] : []),
        ...stackable
    ];

    let multiplier = 1;
    let remainingFactor = 1;
    applied.forEach(pr => {
        const disc = (parseFloat(pr.discountPct) || 0) / 100;
        if (disc > 0 && disc < 1) {
            multiplier *= (1 / (1 - disc));
            remainingFactor *= (1 - disc);
        }
    });

    return {
        applied,
        winner,
        superseded,
        stackable,
        multiplier,
        effectiveDiscountPct: (1 - remainingFactor) * 100,
        totalMarkupPct: (multiplier - 1) * 100
    };
}

// --- Propagate Anchor Rate Changes Across Linked Rooms (Rates Only — Restrictions Never Ripple) ---
export function rippleDay(dateStr, startRoom, forceRipple = false) {
    window.masterPricing = window.masterPricing || { timeline: {}, relationships: [] };
    window.masterPricing.timeline[dateStr] = window.masterPricing.timeline[dateStr] || {};
    const dMs = parseYMD(dateStr);
    const minDiff = getNearestEvent(dMs);
    const isPeak = (minDiff === 0);

    const allRooms = window.roomTypes || [];
    const canonicalStart = resolveRoomCategory(startRoom, allRooms);
    if (!canonicalStart) return;

    const adj = {};
    allRooms.forEach(r => { adj[r] = []; });

    (window.masterPricing.relationships || []).forEach(rel => {
        const rawA = rel.anchor || rel.source || rel.from || rel.roomA;
        const rawB = rel.target || rel.to || rel.roomB;
        if (!rawA || rawA === 'unlinked' || !rawB) return;

        const roomA = resolveRoomCategory(rawA, allRooms);
        const roomB = resolveRoomCategory(rawB, allRooms);
        if (!roomA || !roomB || roomA === roomB) return;

        const op = rel.type || rel.op || '+';
        const val = rel.val ?? rel.modifier ?? 0;
        const opFmp = rel.typeFmp || rel.opFmp || op;
        const valFmp = rel.valFmp ?? rel.modifierFmp ?? val;

        adj[roomA].push({ to: roomB, type: op, val, typeFmp: opFmp, valFmp, isReverse: false });
        adj[roomB].push({ to: roomA, type: op, val, typeFmp: opFmp, valFmp, isReverse: true });
    });

    const queue = [canonicalStart];
    const visited = new Set([canonicalStart]);

    while (queue.length > 0) {
        const cur = queue.shift();
        const curVals = window.masterPricing.timeline[dateStr][cur] || {};

        (adj[cur] || []).forEach(edge => {
            if (visited.has(edge.to)) return;

            visited.add(edge.to);
            window.masterPricing.timeline[dateStr][edge.to] = window.masterPricing.timeline[dateStr][edge.to] || { isOverride: {} };
            const nextVals = window.masterPricing.timeline[dateStr][edge.to];
            nextVals.isOverride = nextVals.isOverride || {};

            if (isPeak) {
                if ((forceRipple || !nextVals.isOverride.std) && curVals.std !== undefined && curVals.std !== "") {
                    nextVals.std = applyMath(curVals.std, edge.typeFmp, edge.valFmp, edge.isReverse);
                }
                if ((forceRipple || !nextVals.isOverride.fmp) && curVals.fmp !== undefined && curVals.fmp !== "") {
                    nextVals.fmp = applyMath(curVals.fmp, edge.typeFmp, edge.valFmp, edge.isReverse);
                }
            } else {
                if ((forceRipple || !nextVals.isOverride.std) && curVals.std !== undefined && curVals.std !== "") {
                    nextVals.std = applyMath(curVals.std, edge.type, edge.val, edge.isReverse);
                }
                if ((forceRipple || !nextVals.isOverride.fmp) && curVals.fmp !== undefined && curVals.fmp !== "") {
                    nextVals.fmp = applyMath(curVals.fmp, edge.type, edge.val, edge.isReverse);
                }
            }

            queue.push(edge.to);
            window.dirtyDates = window.dirtyDates || new Set();
            window.dirtyDates.add(dateStr);
            window.dirtyCellKeys = window.dirtyCellKeys || new Set();
            window.justSyncedCellKeys = window.justSyncedCellKeys || new Set();
            window.dirtyCellKeys.add(`${dateStr}|${edge.to}`);
            window.justSyncedCellKeys.delete(`${dateStr}|${edge.to}`);
        });
    }
}

if (typeof window !== 'undefined') {
    window.applyMath = applyMath;
    window.getNearestEvent = getNearestEvent;
    window.getCmNightRate = getCmNightRate;
    window.getCmStayQuote = getCmStayQuote;
    window.computeLosBreakdown = computeLosBreakdown;
    window.computeDynamicPlanRate = computeDynamicPlanRate;
    window.evaluatePromoStack = evaluatePromoStack;
    window.rippleDay = rippleDay;
}

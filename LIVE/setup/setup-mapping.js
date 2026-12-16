// ==========================================================================
// setup/setup-mapping.js - Channex Room Type & Rate Plan Mapping
// Wild & Wandering Property Management System
//
// ARCHITECTURE CONTRACT:
// - Pure Step 3 UI & Mapping Binder
// - Zero raw Channex API URLs, pagination, or JSON:API payload wrappers
// - Delegates all Channex API communication strictly to ChannexClient
// ==========================================================================

import { customAlert } from '../core/ui-dialogs.js';
import { ChannexClient } from '../channex.js';
import { CANONICAL_OTA_LIST, getChannelByCode, resolveChannelCode } from '../core/channels.js';

function normalizeCatName(val) {
    return String(val || '').trim().toLowerCase();
}

function findChannexMapForCategory(cat, catId = null, channexMap = window.channexMap || [], includeGhost = false) {
    const catNorm = normalizeCatName(cat);
    const matches = channexMap.filter(m => {
        if (!m || !m.channexId) return false;
        if (!includeGhost && m.isGhost) return false;
        if (catId && m.catId && m.catId === catId) return true;
        return normalizeCatName(m.pmsCategory) === catNorm;
    });
    return matches.find(m => !m.isGhost) || matches[0] || null;
}

function findGhostMapsForCategory(cat, catId = null, channexMap = window.channexMap || []) {
    const catNorm = normalizeCatName(cat);
    return channexMap.filter(m => {
        if (!m || !m.channexId || !m.isGhost) return false;
        if (catId && m.catId && m.catId === catId) return true;
        return normalizeCatName(m.pmsCategory) === catNorm;
    });
}

export async function fetchChannexData() {
    const apiKey = document.getElementById('chan-api-key')?.value.trim();
    const propId = document.getElementById('chan-prop-id')?.value.trim();

    if (!apiKey || !propId) {
        return customAlert("Credentials Required", "Enter both Distribution API Key and Property ID.");
    }

    try {
        customAlert("Syncing...", "Fetching room types, rate plans, and connected channels...");

        const { rooms, ratePlans, derivedRatePlans, policies, channels } = await ChannexClient.fetchPropertySetupData(propId, apiKey);

        window.channexRooms = rooms;
        window.channexRatePlans = ratePlans;
        window.channexDerivedPlans = derivedRatePlans || [];
        window.channexPolicies = policies.length ? policies : (window.channexPolicies || []);
        window.channexConnectedChannels = channels.length ? channels : (window.channexConnectedChannels || []);

        reconcileChannexMappingsWithLivePlans();
        renderStep3UnifiedMapping();
        let saved = true;
        if (typeof window.savePropertyToDatabase === 'function') {
            saved = await window.savePropertyToDatabase(false);
        }
        if (saved !== false) {
            customAlert(
                "Synced & Saved",
                `Loaded ${window.channexRooms.length} rooms, ${window.channexRatePlans.length} base plans, ${window.channexDerivedPlans.length} derived plans, and ${window.channexConnectedChannels.length} connected channels.`
            );
        }

    } catch (err) {
        console.error("[Distribution Fetch Error]:", err);
        customAlert("Sync Failed", err.message);
    }
}

function getConnectedChannelsByCode() {
    const byCode = new Map();
    (window.channexConnectedChannels || []).forEach(c => {
        const code = resolveChannelCode(c.attributes?.channel || c.attributes?.title);
        if (!code || code === 'DEF' || code === 'WEB' || code === 'OTH') return;
        const title = (c.attributes?.title || getChannelByCode(code).name || code).trim();
        if (!byCode.has(code)) byCode.set(code, []);
        byCode.get(code).push({ id: c.id, code, title });
    });
    return byCode;
}

export function getAvailableMappingChannels() {
    const byCode = getConnectedChannelsByCode();
    const options = [
        { val: "DEF", label: "DEF - Default Rate" },
        { val: "WEB", label: "WEB - Direct Website" }
    ];

    const listedCodes = new Set(['DEF', 'WEB']);
    CANONICAL_OTA_LIST.forEach(ch => {
        listedCodes.add(ch.code);
        const conns = byCode.get(ch.code) || [];
        if (conns.length > 1) {
            conns.forEach(conn => {
                options.push({
                    val: `${ch.code}::${conn.id}`,
                    label: `${ch.code} - ${conn.title}`
                });
            });
            options.push({ val: ch.code, label: `${ch.code} - ${ch.name} (All)` });
        } else if (conns.length === 1) {
            options.push({
                val: `${ch.code}::${conns[0].id}`,
                label: `${ch.code} - ${conns[0].title}`
            });
        } else {
            options.push({ val: ch.code, label: `${ch.code} - ${ch.name}` });
        }
    });

    byCode.forEach((conns, code) => {
        if (listedCodes.has(code)) return;
        if (conns.length > 1) {
            conns.forEach(conn => {
                options.push({ val: `${code}::${conn.id}`, label: `${code} - ${conn.title}` });
            });
            options.push({ val: code, label: `${code} (All)` });
        } else if (conns.length === 1) {
            options.push({ val: `${code}::${conns[0].id}`, label: `${code} - ${conns[0].title}` });
        }
    });

    return options;
}

function getMappingSelectValue(mapping) {
    if (!mapping || !mapping.channel) return 'DEF';
    const byCode = getConnectedChannelsByCode();
    const conns = byCode.get(mapping.channel) || [];
    if (mapping.channelId && conns.some(c => c.id === mapping.channelId)) {
        return `${mapping.channel}::${mapping.channelId}`;
    }
    if (conns.length === 1) {
        return `${mapping.channel}::${conns[0].id}`;
    }
    return mapping.channel;
}

const AVAILABLE_POLICIES = [
    { val: "non-ref", label: "Non-Refundable" },
    { val: "ref", label: "Refundable (+%)" },
    { val: "event-non-ref", label: "Event Non-Refundable" },
    { val: "event-ref", label: "Event Refundable (+%)" },
    { val: "ignore", label: "-- Ignore / Do Not Sync --" }
];

export function detectRatePlanClassification(title, plan = null) {
    const channel = resolveChannelCode(title);
    const byCode = getConnectedChannelsByCode();
    const conns = byCode.get(channel) || [];
    let matchedConn = conns.length === 1 ? conns[0] : null;

    if (conns.length > 1) {
        const titleLower = title.toLowerCase();
        matchedConn = conns.find(c => titleLower.includes(c.title.toLowerCase())) || null;
    }

    const isEvt = /\b(event|peak|full[-_\s]?moon|fmp|pkg|package)\b/i.test(title);
    const isNonRef = /\b(non[-_\s]?ref(undable)?|nr\b|n[-_]?ref|no[-_\s]?refund|nonrefundable)\b/i.test(title);
    const isExplicitFlex = !isNonRef && /\b(flex(ible)?|ref(undable)?|free[-_\s]?cancel(lation)?|standard|std)\b/i.test(title);

    let policy = "non-ref";
    const planPolicyId = plan?.attributes?.cancellation_policy_id || plan?.relationships?.cancellation_policy?.data?.id;
    const linkedChannexPolicy = (window.channexPolicies || []).find(cp => cp.id === planPolicyId);
    const channexPolicyTitle = linkedChannexPolicy?.attributes?.title || '';

    if (isNonRef) {
        policy = isEvt ? "event-non-ref" : "non-ref";
    } else if (isExplicitFlex || /\b(flex|free|standard)\b/i.test(channexPolicyTitle)) {
        policy = isEvt ? "event-ref" : "ref";
    } else {
        policy = isEvt ? "event-non-ref" : "non-ref";
    }

    const isMonthly = /\bmonthly\b/i.test(title);
    const isWeekly = /\bweekly\b/i.test(title);
    const explicitMinMatch = title.match(/\b(\d+)\s*\+\s*(?:n|nt|nts|night|nights)\b/i)
        || title.match(/\((\d+)\+?\s*(?:n|nt|nts|night|nights)\)/i)
        || title.match(/\bmin(?:imum)?\s*(\d+)\s*(?:n|nt|nts|night|nights)\b/i);
    const isLos = isMonthly || isWeekly || !!explicitMinMatch || /\b(long[-\s]?stay|los)\b/i.test(title);
    const losMinNights = explicitMinMatch ? Math.max(2, parseInt(explicitMinMatch[1], 10)) : (isMonthly ? 28 : (isWeekly ? 7 : 1));
    const losLabel = isMonthly ? 'Monthly' : (isWeekly ? 'Weekly' : (isLos ? `${losMinNights}+ Nts` : ''));

    return {
        channel,
        channelId: matchedConn?.id || null,
        connectionTitle: matchedConn?.title || null,
        policy,
        isEvent: policy.startsWith('event'),
        isLos,
        losMinNights,
        losLabel
    };
}

// --------------------------------------------------------------------------
// WHITE-LABEL EMBEDDED CHANNEX WORKSPACE IFRAME
// --------------------------------------------------------------------------

export async function openChannexMappingIframe(routePath = '/channels', headless = true) {
    const apiKey = document.getElementById('chan-api-key')?.value.trim() || window.channexConfig?.apiKey;
    const propId = document.getElementById('chan-prop-id')?.value.trim() || window.channexConfig?.propId;

    if (!apiKey || !propId) {
        return customAlert("Credentials Required", "Enter both Distribution API Key and Property ID first.");
    }

    try {
        customAlert("Opening Channel Mapping...", "Preparing secure channel mapping workspace...");
        const iframeUrl = await ChannexClient.getEmbeddedChannelMappingUrl(propId, apiKey, routePath, headless);
        document.getElementById('custom-alert')?.classList.add('hidden');

        let modal = document.getElementById('channex-iframe-modal');
        if (!modal) {
            modal = document.createElement('div');
            modal.id = 'channex-iframe-modal';
            modal.className = 'fixed inset-0 z-[9500] bg-slate-900/80 backdrop-blur-xs flex items-center justify-center p-2 sm:p-4';
            document.body.appendChild(modal);
        }

        const isChannels = routePath === '/channels' && headless;
        const isRooms = routePath === '/rooms' && headless;
        const isFull = !headless;

        const tabBtnClass = (active) => active
            ? 'px-2.5 py-1 rounded bg-white text-slate-900 font-black text-[10px] uppercase cursor-pointer shadow-2xs'
            : 'px-2.5 py-1 rounded bg-slate-800 hover:bg-slate-700 text-slate-300 font-bold text-[10px] uppercase cursor-pointer';

        modal.innerHTML = `
            <div class="bg-white rounded-xl shadow-2xl w-full max-w-6xl h-[92vh] flex flex-col overflow-hidden border-2 border-slate-800">
                <div class="bg-slate-900 text-white px-3 py-2 flex flex-wrap items-center justify-between gap-2 shrink-0 text-xs">
                    <div class="flex items-center gap-2 flex-wrap">
                        <i data-lucide="globe" size="14" class="text-indigo-400"></i>
                        <span class="font-black uppercase tracking-wider mr-1">Channel Manager:</span>
                        <div class="flex items-center gap-1 bg-slate-950 p-0.5 rounded border border-slate-700">
                            <button type="button" onclick="window.openChannexMappingIframe('/channels', true)" class="${tabBtnClass(isChannels)}">
                                Channel Mapping &amp; % Markup
                            </button>
                            <button type="button" onclick="window.openChannexMappingIframe('/rooms', true)" class="${tabBtnClass(isRooms)}">
                                Rooms &amp; Rates
                            </button>
                            <button type="button" onclick="window.openChannexMappingIframe('/rooms', false)" class="${tabBtnClass(isFull)}">
                                Full Distribution Console
                            </button>
                        </div>
                    </div>
                    <div class="flex items-center gap-2">
                        <button type="button" onclick="window.fetchChannexData()" class="px-2.5 py-1 bg-emerald-600 hover:bg-emerald-700 text-white rounded font-black text-[10px] uppercase cursor-pointer">
                            Refresh PMS Data
                        </button>
                        <button type="button" onclick="window.closeChannexMappingIframe()" class="px-2.5 py-1 bg-rose-600 hover:bg-rose-700 text-white rounded font-black text-[10px] uppercase cursor-pointer">
                            Close
                        </button>
                    </div>
                </div>
                <div class="bg-indigo-50 border-b border-indigo-200 px-3 py-1 text-[10.5px] font-semibold text-indigo-950 shrink-0 flex items-center justify-between gap-2 flex-wrap">
                    <span><strong>Tip:</strong> Under <strong>Channel Mapping</strong>, edit any connected channel&apos;s rate plan mapping to set a direct <strong>Simple % Markup</strong> or discount (e.g. +10% on Expedia) without creating extra rate plans.</span>
                </div>
                <iframe src="${iframeUrl}" class="flex-1 w-full h-full border-0 bg-white"></iframe>
            </div>
        `;
        modal.classList.remove('hidden');
        if (window.lucide) window.lucide.createIcons();
    } catch (err) {
        console.error("[Channel Mapping IFrame Error]:", err);
        customAlert("Channel Mapping Error", err.message);
    }
}

export function closeChannexMappingIframe() {
    const modal = document.getElementById('channex-iframe-modal');
    if (modal) modal.classList.add('hidden');
}

// --------------------------------------------------------------------------
// NATIVE DISTRIBUTION ROOM / RATE PLAN CLEANUP (DELETE UNUSED / DUPLICATES)
// --------------------------------------------------------------------------

export async function deleteChannexRoomTypeById(roomTypeId, title = '') {
    const apiKey = document.getElementById('chan-api-key')?.value.trim() || window.channexConfig?.apiKey;
    if (!apiKey) return customAlert("Credentials Required", "Enter Distribution API Key first.");

    customAlert(
        "Delete Distribution Room Type",
        `Permanently delete "${title || roomTypeId}" from your Distribution Engine? (Any attached rate plans for this room type will also be removed.)`,
        true,
        async () => {
            try {
                await ChannexClient.deleteRoomType(roomTypeId, apiKey);
                window.channexRooms = (window.channexRooms || []).filter(r => r.id !== roomTypeId);
                window.channexRatePlans = (window.channexRatePlans || []).filter(p => (p.attributes?.room_type_id || p.relationships?.room_type?.data?.id) !== roomTypeId);
                window.channexDerivedPlans = (window.channexDerivedPlans || []).filter(p => (p.attributes?.room_type_id || p.relationships?.room_type?.data?.id) !== roomTypeId);
                window.channexMap = (window.channexMap || []).filter(m => m.channexId !== roomTypeId);
                window.channexRateMap = (window.channexRateMap || []).filter(r => r.channexRoomId !== roomTypeId);
                if (typeof window.savePropertyToDatabase === 'function') {
                    await window.savePropertyToDatabase(false);
                }
                renderStep3UnifiedMapping();
                customAlert("Deleted", `Removed "${title || roomTypeId}" from your Distribution Engine.`);
            } catch (err) {
                console.error("[Delete Distribution Room Type Error]:", err);
                customAlert("Delete Failed", err.message);
            }
        }
    );
}

export async function deleteChannexRatePlanById(ratePlanId, title = '') {
    const apiKey = document.getElementById('chan-api-key')?.value.trim() || window.channexConfig?.apiKey;
    if (!apiKey) return customAlert("Credentials Required", "Enter Distribution API Key first.");

    customAlert(
        "Delete Rate Plan",
        `Permanently delete rate plan "${title || ratePlanId}" from your Distribution Engine?`,
        true,
        async () => {
            try {
                await ChannexClient.deleteRatePlan(ratePlanId, apiKey);
                window.channexRatePlans = (window.channexRatePlans || []).filter(p => p.id !== ratePlanId);
                window.channexDerivedPlans = (window.channexDerivedPlans || []).filter(p => p.id !== ratePlanId);
                window.channexRateMap = (window.channexRateMap || []).filter(r => r.ratePlanId !== ratePlanId);
                if (typeof window.savePropertyToDatabase === 'function') {
                    await window.savePropertyToDatabase(false);
                }
                renderStep3UnifiedMapping();
                customAlert("Deleted", `Removed rate plan "${title || ratePlanId}".`);
            } catch (err) {
                console.error("[Delete Rate Plan Error]:", err);
                customAlert("Delete Failed", err.message);
            }
        }
    );
}

let showChannexCleanupDrawer = false;

export function toggleChannexCleanupDrawer() {
    showChannexCleanupDrawer = !showChannexCleanupDrawer;
    renderStep3UnifiedMapping();
}

function buildChannexCleanupCardHtml() {
    const rooms = window.channexRooms || [];
    if (rooms.length === 0) return '';

    const mappedIds = new Set((window.channexMap || []).map(m => m.channexId).filter(Boolean));
    const unmappedRooms = rooms.filter(r => !mappedIds.has(r.id));

    return `
        <div class="setup-card border-slate-300">
            <div class="setup-card-header cursor-pointer bg-slate-50" onclick="window.toggleChannexCleanupDrawer()">
                <div class="flex items-center gap-2">
                    <i data-lucide="trash-2" size="14" class="text-rose-600"></i>
                    <span class="setup-card-title text-slate-800">Published Room Types Manager (${rooms.length} Total${unmappedRooms.length ? ` • ${unmappedRooms.length} Unmapped` : ''})</span>
                </div>
                <span class="text-[10px] font-black uppercase text-indigo-700">${showChannexCleanupDrawer ? 'Hide ▴' : 'Manage / Delete ▾'}</span>
            </div>
            ${showChannexCleanupDrawer ? `
                <div class="p-2.5 bg-white border-t border-slate-200 space-y-1 text-xs max-h-60 overflow-y-auto">
                    ${rooms.map(r => {
                        const title = r.attributes?.title || r.id;
                        const isMapped = mappedIds.has(r.id);
                        const planCount = (window.channexRatePlans || []).filter(p => (p.attributes?.room_type_id || p.relationships?.room_type?.data?.id) === r.id).length;
                        const safeTitle = title.replace(/'/g, "\\'");
                        return `
                            <div class="flex items-center justify-between py-1 px-2 rounded border ${isMapped ? 'border-slate-200 bg-slate-50/50' : 'border-amber-300 bg-amber-50/40'}">
                                <div class="flex items-center gap-2 truncate">
                                    <span class="font-bold text-slate-800 truncate">${title}</span>
                                    <span class="text-[9px] font-black uppercase px-1.5 py-0.2 rounded ${isMapped ? 'bg-emerald-100 text-emerald-800' : 'bg-amber-200 text-amber-900'}">
                                        ${isMapped ? 'Mapped' : 'Unmapped'} • ${planCount} plan${planCount === 1 ? '' : 's'}
                                    </span>
                                </div>
                                <button type="button" onclick="window.deleteChannexRoomTypeById('${r.id}', '${safeTitle}')" class="px-2 py-0.5 rounded bg-rose-50 hover:bg-rose-600 text-rose-700 hover:text-white border border-rose-200 font-black text-[9.5px] uppercase cursor-pointer transition-colors shrink-0">
                                    Delete
                                </button>
                            </div>
                        `;
                    }).join('')}
                </div>
            ` : ''}
        </div>
    `;
}

// --------------------------------------------------------------------------
// LENGTH-OF-STAY (WEEKLY / MONTHLY) RATE PLAN MANAGER
// --------------------------------------------------------------------------

function extractDerivedDiscountPct(plan) {
    const attr = plan?.attributes || {};
    const opt0 = Array.isArray(attr.options) ? attr.options[0] : null;
    const rateRules = opt0?.derived_option?.rate || attr.derived_option?.rate || [];
    if (Array.isArray(rateRules) && rateRules.length > 0 && Array.isArray(rateRules[0])) {
        return Math.abs(parseFloat(rateRules[0][1]) || 0);
    }
    const rawVal = opt0?.derive_by?.rate?.value ?? attr.rate_modifiers?.[0]?.value ?? 0;
    return Math.abs(parseFloat(rawVal) || 0);
}

function buildDerivedOptionsPayload(baseOptions, discountPct) {
    const pct = Math.max(0, Math.min(99, Number(discountPct) || 0));
    const derivedRule = pct > 0
        ? { rate: [["decrease_by_percent", String(pct)]] }
        : {};

    return baseOptions.map((opt, idx) => ({
        occupancy: opt.occupancy || 1,
        is_primary: opt.is_primary !== undefined ? !!opt.is_primary : idx === 0,
        rate: opt.rate ?? 0,
        derived_option: derivedRule
    }));
}

function extractDerivedMinStay(plan) {
    const attr = plan?.attributes || {};
    const opt0 = Array.isArray(attr.options) ? attr.options[0] : null;
    const candidates = [
        attr.min_stay_through,
        attr.min_stay_arrival,
        opt0?.min_stay_through,
        opt0?.min_stay_arrival
    ];

    for (const raw of candidates) {
        if (Array.isArray(raw)) {
            const nums = raw.map(n => parseInt(n, 10)).filter(n => Number.isFinite(n) && n > 0);
            const nonOne = nums.find(n => n > 1);
            if (nonOne) return nonOne;
        } else if (raw !== undefined && raw !== null && raw !== '') {
            const n = parseInt(raw, 10);
            if (Number.isFinite(n) && n > 1) return n;
        }
    }

    const titleMatch = String(attr.title || '').match(/\((\d+)\+?\s*Nts?\)/i);
    if (titleMatch) {
        const parsed = parseInt(titleMatch[1], 10);
        if (Number.isFinite(parsed) && parsed > 1) return parsed;
    }

    for (const raw of candidates) {
        if (Array.isArray(raw)) {
            const n = raw.map(x => parseInt(x, 10)).find(x => Number.isFinite(x) && x >= 1);
            if (n) return n;
        } else if (raw !== undefined && raw !== null && raw !== '') {
            const n = parseInt(raw, 10);
            if (Number.isFinite(n) && n >= 1) return n;
        }
    }

    return 1;
}

function buildParentPlanOptionsHtml(roomTypeId, currentParentId, fallbackTitle = 'Parent Plan') {
    const parentLookup = new Map((window.channexRatePlans || []).map(p => [p.id, p]));
    const sameRoomPlans = (window.channexRatePlans || []).filter(p =>
        (p.attributes?.room_type_id || p.relationships?.room_type?.data?.id) === roomTypeId
    );
    const list = sameRoomPlans.length > 0 ? sameRoomPlans : (window.channexRatePlans || []);
    if (list.length === 0) {
        return `<option value="${currentParentId}" selected>${fallbackTitle}</option>`;
    }
    const hasCurrent = list.some(p => p.id === currentParentId);
    const currentFallback = (!hasCurrent && currentParentId)
        ? `<option value="${currentParentId}" selected>${parentLookup.get(currentParentId)?.attributes?.title || fallbackTitle}</option>`
        : '';
    return currentFallback + list.map(p => {
        const pm = (window.channexRateMap || []).find(r => r.ratePlanId === p.id);
        const ch = pm?.channel || resolveChannelCode(p.attributes?.title || '');
        return `<option value="${p.id}" ${p.id === currentParentId ? 'selected' : ''}>[${ch}] ${p.attributes?.title || p.id}</option>`;
    }).join('');
}

function getDerivedPlanDisplayInfo(dp) {
    const attr = dp?.attributes || {};
    const title = attr.title || dp?.id || 'Derived Plan';
    const roomTypeId = attr.room_type_id || dp?.relationships?.room_type?.data?.id || '';
    const parentId = attr.parent_rate_plan_id || dp?.relationships?.parent_rate_plan?.data?.id || '';
    const parentPlanObj = (window.channexRatePlans || []).find(p => p.id === parentId);
    const parentMap = (window.channexRateMap || []).find(r => r.ratePlanId === parentId);
    const parentTitle = parentPlanObj?.attributes?.title || parentMap?.ratePlanTitle || (parentId ? `...${parentId.slice(-8)}` : 'Unlinked');
    const parentChan = resolveChannelCode(parentMap?.channel || parentTitle || 'DEF');
    const expectedChan = resolveChannelCode(title);
    const roomMap = (window.channexMap || []).find(m => m.channexId === roomTypeId);
    const roomLabel = roomMap?.pmsCategory || roomMap?.channexTitle || '';
    const discPct = extractDerivedDiscountPct(dp);
    const minStay = extractDerivedMinStay(dp);
    const wrongDefParent = (parentChan === 'DEF' && expectedChan !== 'DEF');
    return { title, roomTypeId, parentId, parentTitle, parentChan, expectedChan, roomLabel, discPct, minStay, wrongDefParent };
}

function buildDerivedLosCardHtml() {
    const derivedPlans = window.channexDerivedPlans || [];
    const allOpts = getAvailableMappingChannels();
    const byCode = getConnectedChannelsByCode();
    const isConnOpt = (c) => c.val.includes('::') || byCode.has(c.val.split('::')[0]);
    const channelOptsList = [
        ...allOpts.filter(c => c.val === 'DEF' || c.val === 'WEB'),
        ...allOpts.filter(c => c.val !== 'DEF' && c.val !== 'WEB' && isConnOpt(c)),
        ...allOpts.filter(c => c.val !== 'DEF' && c.val !== 'WEB' && !isConnOpt(c))
    ];
    const defaultCreateChan = (
        channelOptsList.find(c => c.val === 'BDC' || c.val.startsWith('BDC::'))
        || channelOptsList[0]
    )?.val || 'DEF';
    const channelOpts = channelOptsList
        .map(c => `<option value="${c.val}" ${c.val === defaultCreateChan ? 'selected' : ''}>${c.label}</option>`)
        .join('');

    const derivedRowsHtml = derivedPlans.map(dp => {
        const info = getDerivedPlanDisplayInfo(dp);
        const safeTitle = info.title.replace(/'/g, "\\'");
        const parentOptsHtml = buildParentPlanOptionsHtml(info.roomTypeId, info.parentId, info.parentTitle);

        return `
            <tr class="hover:bg-slate-50 align-middle ${info.wrongDefParent ? 'bg-rose-50/40' : ''}">
                <td class="py-1.5 px-2">
                    <div class="flex items-center gap-1.5 flex-wrap">
                        <span class="px-1 py-0.2 rounded bg-amber-500 text-slate-950 text-[8px] font-black uppercase">DERIVED</span>
                        <span class="font-bold text-slate-800">${info.title}</span>
                    </div>
                    <div class="text-[9.5px] text-slate-500 font-semibold">${info.roomLabel ? `Room: ${info.roomLabel}` : `ID: ...${dp.id.slice(-8)}`}</div>
                    ${info.wrongDefParent ? `<div class="mt-0.5 text-[9.5px] font-black text-rose-700">⚠ Linked to DEF instead of ${info.expectedChan}! Switch Parent Plan to [${info.expectedChan}].</div>` : ''}
                </td>
                <td class="py-1.5 px-1.5">
                    <select id="los-parent-${dp.id}" class="table-input !w-full max-w-[260px] text-[10.5px] font-bold ${info.wrongDefParent ? 'border-rose-500 text-rose-800 bg-rose-50' : ''}">${parentOptsHtml}</select>
                </td>
                <td class="py-1.5 px-1.5 text-center">
                    <div class="inline-flex items-center gap-0.5">
                        <input type="number" id="los-min-${dp.id}" min="1" max="365" value="${info.minStay}" class="table-input !w-12 text-center font-black">
                        <span class="text-[9.5px] font-bold text-slate-500">n</span>
                    </div>
                </td>
                <td class="py-1.5 px-1.5 text-center">
                    <div class="inline-flex items-center gap-0.5">
                        <span class="font-black text-rose-600">-</span>
                        <input type="number" id="los-disc-${dp.id}" min="0" max="95" step="any" value="${info.discPct}" class="table-input !w-14 text-center font-black text-emerald-700">
                        <span class="text-[9.5px] font-bold text-slate-500">%</span>
                    </div>
                </td>
                <td class="py-1.5 px-2 text-right whitespace-nowrap space-x-1">
                    <button type="button" onclick="window.updateDerivedLosPlan('${dp.id}', 'los')" class="px-2 py-1 rounded bg-indigo-600 hover:bg-indigo-700 text-white font-black text-[9.5px] uppercase cursor-pointer">
                        Update
                    </button>
                    <button type="button" onclick="window.deleteChannexRatePlanById('${dp.id}', '${safeTitle}')" class="px-1.5 py-1 rounded bg-rose-50 hover:bg-rose-600 text-rose-700 hover:text-white border border-rose-200 font-black text-[9.5px] uppercase cursor-pointer">
                        Del
                    </button>
                </td>
            </tr>
        `;
    }).join('');

    const rowsHtml = derivedPlans.length > 0
        ? derivedRowsHtml
        : `<tr><td colspan="5" class="p-3 text-center text-[10.5px] text-slate-400 italic">No Weekly / Monthly derived rate plans created yet. Click "Sync Rooms & Rates" or create derived plans above.</td></tr>`;

    return `
        <div class="setup-card border-amber-200" data-tip="setup.derivedLos">
            <div class="setup-card-header bg-amber-50/70">
                <div>
                    <div class="flex items-center gap-2 flex-wrap">
                        <h3 class="setup-card-title text-amber-950">
                            <i data-lucide="percent" size="14" class="text-amber-600"></i> Weekly / Monthly Derived Rate Plans (${derivedPlans.length})
                        </h3>
                        <span class="px-1.5 py-0.2 rounded bg-white text-amber-900 border border-amber-200 text-[8.5px] font-black uppercase">Optional</span>
                    </div>
                    <span class="setup-card-subtitle">Automatically inherits prices &amp; restrictions from a parent plan. If you use dedicated Promo-Compensated OTA plans, link them to that OTA&apos;s parent plan rather than DEF.</span>
                </div>
            </div>
            <div class="p-3 space-y-2.5 text-xs">
                <div class="bg-slate-50 p-2.5 rounded border border-slate-200 flex flex-wrap items-end gap-2">
                    <div>
                        <label class="label-base">Parent Channel</label>
                        <select id="los-new-channel" class="table-input font-bold !w-44">${channelOpts}</select>
                    </div>
                    <div>
                        <label class="label-base">Parent Policy</label>
                        <select id="los-new-policy" class="table-input font-bold !w-36">
                            <option value="non-ref">Non-Refundable</option>
                            <option value="ref">Refundable</option>
                        </select>
                    </div>
                    <div>
                        <label class="label-base">Plan Label</label>
                        <input type="text" id="los-new-label" value="Weekly" placeholder="Weekly / Monthly" class="table-input font-bold !w-28">
                    </div>
                    <div>
                        <label class="label-base">Min Stay</label>
                        <input type="number" id="los-new-min" value="7" min="2" max="365" class="table-input font-black text-center !w-16">
                    </div>
                    <div>
                        <label class="label-base">Discount (%)</label>
                        <input type="number" id="los-new-disc" value="10" min="0" max="95" step="any" class="table-input font-black text-center text-emerald-700 !w-16">
                    </div>
                    <button type="button" onclick="window.createDerivedLosPlansForAllRooms()" class="btn-setup-save !py-1 !px-3">
                        + Create Derived Plans
                    </button>
                </div>

                <div class="overflow-x-auto border border-slate-200 rounded bg-white">
                    <table class="w-full text-left text-xs border-collapse">
                        <thead class="bg-slate-100 text-[9px] font-black uppercase text-slate-500 border-b border-slate-200">
                            <tr>
                                <th class="py-1 px-2">Rate Plan Title</th>
                                <th class="py-1 px-1.5 w-64">Parent Rate Plan</th>
                                <th class="py-1 px-1.5 text-center w-20">Min Stay</th>
                                <th class="py-1 px-1.5 text-center w-24">Discount (%)</th>
                                <th class="py-1 px-2 text-right w-28">Action</th>
                            </tr>
                        </thead>
                        <tbody class="divide-y divide-slate-100">${rowsHtml}</tbody>
                    </table>
                </div>
            </div>
        </div>
    `;
}

function reconcileChannexMappingsWithLivePlans() {
    const liveRooms = window.channexRooms || [];
    const livePlans = window.channexRatePlans || [];
    const liveDerived = window.channexDerivedPlans || [];

    if (liveRooms.length > 0) {
        const liveRoomIds = new Set(liveRooms.map(r => r.id));
        window.channexMap = (window.channexMap || []).filter(m => m && m.channexId && liveRoomIds.has(m.channexId));
    }

    if (livePlans.length > 0) {
        const livePlanById = new Map(livePlans.map(p => [p.id, p]));
        const derivedIds = new Set(liveDerived.map(d => d.id));
        window.channexRateMap = (window.channexRateMap || []).filter(r =>
            r && r.ratePlanId && livePlanById.has(r.ratePlanId) && !derivedIds.has(r.ratePlanId)
        );
        window.channexRateMap.forEach(r => {
            const p = livePlanById.get(r.ratePlanId);
            const liveRoomId = p?.attributes?.room_type_id || p?.relationships?.room_type?.data?.id;
            if (liveRoomId) r.channexRoomId = liveRoomId;
        });

        const existingIds = new Set(window.channexRateMap.map(r => r.ratePlanId));
        (window.channexMap || []).forEach(m => {
            if (!m?.channexId) return;
            livePlans.forEach(plan => {
                const rId = plan.attributes?.room_type_id || plan.relationships?.room_type?.data?.id;
                if (rId !== m.channexId || existingIds.has(plan.id)) return;
                const title = plan.attributes?.title || plan.id;
                const detected = detectRatePlanClassification(title, plan);
                existingIds.add(plan.id);
                window.channexRateMap.push({
                    ratePlanId: plan.id,
                    pmsCategory: m.pmsCategory,
                    catId: m.catId || null,
                    channexRoomId: m.channexId,
                    ratePlanTitle: title,
                    channel: detected.channel,
                    channelId: detected.channelId,
                    connectionTitle: detected.connectionTitle,
                    product: detected.isEvent ? 'evt' : 'std',
                    policy: detected.policy,
                    rateType: detected.policy,
                    isEvent: detected.isEvent,
                    isGhost: !!m.isGhost,
                    ...(detected.isLos ? {
                        isLos: true,
                        losLabel: detected.losLabel || 'LOS',
                        losMinNights: detected.losMinNights || 7,
                        losDiscountPct: 0,
                        losPromoMode: 'none'
                    } : {})
                });
            });
        });
    }
}

export async function createDerivedLosPlansForAllRooms() {
    const apiKey = document.getElementById('chan-api-key')?.value.trim() || window.channexConfig?.apiKey;
    const propId = document.getElementById('chan-prop-id')?.value.trim() || window.channexConfig?.propId;
    const currency = document.getElementById('prop-currency')?.value || window.currentPropertyConfig?.currency || 'THB';

    if (!apiKey || !propId) {
        return customAlert("Credentials Required", "Enter both Distribution API Key and Property ID first.");
    }

    const rawTarget = document.getElementById('los-new-channel')?.value || 'BDC';
    const [targetChannel, targetChannelId = null] = rawTarget.includes('::') ? rawTarget.split('::') : [rawTarget, null];
    const hasMultiConnForChannel = (getConnectedChannelsByCode().get(targetChannel) || []).length > 1;
    const targetPolicy = document.getElementById('los-new-policy')?.value || 'non-ref';
    const tierLabel = (document.getElementById('los-new-label')?.value || 'Weekly').trim();
    const minNights = Math.max(2, parseInt(document.getElementById('los-new-min')?.value, 10) || 7);
    const discountPct = Math.max(0, Math.min(95, parseFloat(document.getElementById('los-new-disc')?.value) || 0));

    try {
        customAlert("Creating Derived Plans...", `Validating live parent plans & creating ${tierLabel} plan(s)...`);

        // Ensure we have live base/derived plans for this exact property UUID
        if ((window.channexRatePlans || []).length === 0) {
            const setupData = await ChannexClient.fetchPropertySetupData(propId, apiKey);
            window.channexRooms = setupData.rooms || window.channexRooms || [];
            window.channexRatePlans = setupData.ratePlans || [];
            window.channexDerivedPlans = setupData.derivedRatePlans || window.channexDerivedPlans || [];
        }
        reconcileChannexMappingsWithLivePlans();

        const rawMappings = (window.channexRateMap || []).filter(r =>
            resolveChannelCode(r.channel || 'DEF') === targetChannel &&
            (!hasMultiConnForChannel || !targetChannelId || !r.channelId || r.channelId === targetChannelId) &&
            (r.policy || 'non-ref') === targetPolicy &&
            !r.isEvent &&
            !r.isLos &&
            r.ratePlanId
        );

        const livePlanMap = new Map();
        (window.channexRatePlans || []).forEach(p => {
            const pPropId = p.attributes?.property_id || p.relationships?.property?.data?.id;
            if (!pPropId || pPropId === propId) {
                livePlanMap.set(p.id, p);
            }
        });

        const seenParentIds = new Set();
        const validMappings = [];
        let skippedStale = 0;

        rawMappings.forEach(pm => {
            if (seenParentIds.has(pm.ratePlanId)) return;
            const livePlan = livePlanMap.get(pm.ratePlanId);
            if (!livePlan) {
                skippedStale++;
                return;
            }
            seenParentIds.add(pm.ratePlanId);
            validMappings.push({ pm, parentPlan: livePlan });
        });

        if (validMappings.length === 0) {
            return customAlert(
                "No Parent Plans Found",
                `No live ${targetChannel} (${targetPolicy}) base rate plans exist for property ${propId}. Check your Channel & Policy dropdowns in Step 3 or click "Sync Rooms & Rates".`
            );
        }

        window.channexDerivedPlans = window.channexDerivedPlans || [];
        let created = 0;
        let skippedDup = 0;
        const coveredCats = new Set();
        const errors = [];

        for (const { pm, parentPlan } of validMappings) {
            coveredCats.add(pm.pmsCategory);
            const roomTypeId = parentPlan.attributes?.room_type_id || parentPlan.relationships?.room_type?.data?.id || pm.channexRoomId;
            const chanPrefix = targetChannel === 'DEF' ? '' : `[${targetChannel}] `;
            const title = `${chanPrefix}${tierLabel} (${minNights}+ Nts) ${pm.pmsCategory}`.trim();

            const alreadyExists = window.channexDerivedPlans.some(dp => {
                const dpParentId = dp.attributes?.parent_rate_plan_id || dp.relationships?.parent_rate_plan?.data?.id;
                const dpTitle = String(dp.attributes?.title || '').trim().toLowerCase();
                return dpParentId === pm.ratePlanId && dpTitle === title.toLowerCase();
            });
            if (alreadyExists) {
                skippedDup++;
                continue;
            }

            const baseOptions = Array.isArray(parentPlan.attributes?.options) && parentPlan.attributes.options.length > 0
                ? parentPlan.attributes.options
                : [{ occupancy: 1, is_primary: true, rate: 0 }];

            const derivedOptions = buildDerivedOptionsPayload(baseOptions, discountPct);
            const rateMode = derivedOptions.length > 1 ? 'cascade' : 'derived';

            try {
                const res = await ChannexClient.createRatePlan(propId, {
                    title,
                    room_type_id: roomTypeId,
                    parent_rate_plan_id: pm.ratePlanId,
                    rate_mode: rateMode,
                    currency,
                    sell_mode: parentPlan.attributes?.sell_mode || 'per_room',
                    meal_type: parentPlan.attributes?.meal_type || 'none',
                    inherit_rate: true,
                    inherit_closed_to_arrival: true,
                    inherit_closed_to_departure: true,
                    inherit_stop_sell: true,
                    inherit_max_stay: true,
                    inherit_min_stay_arrival: false,
                    inherit_min_stay_through: false,
                    min_stay_through: minNights,
                    min_stay_arrival: 1,
                    options: derivedOptions
                }, apiKey);

                if (res?.data) {
                    window.channexDerivedPlans.push(res.data);
                    created++;
                }
            } catch (itemErr) {
                console.error(`[Create Derived LOS Error] ${pm.pmsCategory} (${pm.ratePlanId}):`, itemErr);
                errors.push(`${pm.pmsCategory}: ${itemErr.message}`);
            }
        }

        const missingCats = Array.from(new Set(
            (window.channexMap || []).map(m => m.pmsCategory).filter(c => c && !coveredCats.has(c))
        ));

        if (created > 0 || skippedStale > 0) {
            if (typeof window.savePropertyToDatabase === 'function') {
                await window.savePropertyToDatabase(false);
            }
            renderStep3UnifiedMapping();
        }

        const extraNotes = [];
        if (skippedDup > 0) extraNotes.push(`${skippedDup} existing skipped`);
        if (skippedStale > 0) extraNotes.push(`${skippedStale} stale mapping(s) cleaned`);
        const missingNote = missingCats.length > 0
            ? `\n\nRooms skipped (no ${targetChannel} ${targetPolicy} base plan mapped): ${missingCats.join(', ')}`
            : '';

        if (errors.length > 0) {
            return customAlert(
                created > 0 ? "Partially Created" : "Creation Failed",
                `${created > 0 ? `Created & saved ${created} derived plan(s). ` : ''}${extraNotes.length ? `(${extraNotes.join(', ')})\n\n` : ''}${errors.join('\n')}${missingNote}`
            );
        }

        customAlert(
            "Success",
            `Created & saved ${created} derived ${tierLabel} rate plan(s) (-${discountPct}%, Min ${minNights} nights)${extraNotes.length ? ` (${extraNotes.join(', ')})` : ''}.${missingNote}`
        );
    } catch (err) {
        console.error("[Create Derived LOS Error]:", err);
        customAlert("Creation Failed", err.message);
    }
}

export async function updateDerivedLosPlan(ratePlanId, idPrefix = 'los') {
    const apiKey = document.getElementById('chan-api-key')?.value.trim() || window.channexConfig?.apiKey;
    if (!apiKey) return customAlert("Credentials Required", "Enter Distribution API Key first.");

    const minNights = Math.max(1, parseInt(document.getElementById(`${idPrefix}-min-${ratePlanId}`)?.value, 10) || 7);
    const discountPct = Math.max(0, Math.min(95, parseFloat(document.getElementById(`${idPrefix}-disc-${ratePlanId}`)?.value) || 0));
    const newParentId = document.getElementById(`${idPrefix}-parent-${ratePlanId}`)?.value || '';

    const existing = (window.channexDerivedPlans || []).find(p => p.id === ratePlanId);
    const currentParentId = existing?.attributes?.parent_rate_plan_id || existing?.relationships?.parent_rate_plan?.data?.id || '';
    const baseOptions = Array.isArray(existing?.attributes?.options) && existing.attributes.options.length > 0
        ? existing.attributes.options
        : [{ occupancy: 1, is_primary: true, rate: 0 }];

    const updatedOptions = buildDerivedOptionsPayload(baseOptions, discountPct);
    const rateMode = updatedOptions.length > 1 ? 'cascade' : 'derived';

    try {
        const payload = {
            rate_mode: rateMode,
            inherit_rate: true,
            inherit_closed_to_arrival: true,
            inherit_closed_to_departure: true,
            inherit_stop_sell: true,
            inherit_max_stay: true,
            inherit_min_stay_arrival: false,
            inherit_min_stay_through: false,
            min_stay_through: minNights,
            options: updatedOptions
        };
        if (newParentId && newParentId !== currentParentId) {
            payload.parent_rate_plan_id = newParentId;
        }

        const res = await ChannexClient.updateRatePlan(ratePlanId, payload, apiKey);

        if (res?.data && existing) {
            existing.attributes = { ...(existing.attributes || {}), ...(res.data.attributes || {}) };
            if (newParentId) {
                existing.attributes.parent_rate_plan_id = newParentId;
                existing.relationships = existing.relationships || {};
                existing.relationships.parent_rate_plan = { data: { id: newParentId, type: 'rate_plan' } };
            }
            if (res.data.relationships) existing.relationships = res.data.relationships;
        }
        if (typeof window.savePropertyToDatabase === 'function') {
            await window.savePropertyToDatabase(false);
        }
        renderStep3UnifiedMapping();
        customAlert("Updated", `Updated & saved derived plan (-${discountPct}%, ${minNights}-night minimum).`);
    } catch (err) {
        console.error("[Update Derived LOS Error]:", err);
        customAlert("Update Failed", err.message);
    }
}

// --------------------------------------------------------------------------
// STEP 3 UNIFIED MAPPING RENDERER
// --------------------------------------------------------------------------

let step3ShowRates = true;
const step3ExpandedCats = new Set();

export function setStep3RateView(showRates) {
    step3ShowRates = !!showRates;
    if (step3ShowRates) step3ExpandedCats.clear();
    renderStep3UnifiedMapping();
}

export function toggleStep3CategoryRates(cat) {
    if (!cat) return;
    if (step3ExpandedCats.has(cat)) step3ExpandedCats.delete(cat);
    else step3ExpandedCats.add(cat);
    renderStep3UnifiedMapping();
}

function buildPlanTableRowsHtml(plans, cat, catId, channexRoomId, availableChannels, ghostTag = '') {
    const safeCat = cat.replace(/'/g, "\\'");
    return plans.map(plan => {
        const title = plan.attributes?.title || plan.id;
        const safeTitle = title.replace(/'/g, "\\'");
        let mapping = window.channexRateMap.find(r => r.ratePlanId === plan.id);
        const detected = detectRatePlanClassification(title, plan);

        if (!mapping) {
            mapping = {
                ratePlanId: plan.id,
                pmsCategory: cat,
                catId: catId || null,
                channexRoomId,
                ratePlanTitle: title,
                channel: detected.channel,
                channelId: detected.channelId,
                connectionTitle: detected.connectionTitle,
                product: detected.isEvent ? 'evt' : 'std',
                policy: detected.policy,
                rateType: detected.policy,
                isEvent: detected.isEvent,
                ...(detected.isLos ? {
                    isLos: true,
                    losLabel: detected.losLabel || 'LOS',
                    losMinNights: detected.losMinNights || 7,
                    losDiscountPct: 0,
                    losPromoMode: 'none'
                } : {})
            };
            window.channexRateMap.push(mapping);
        } else {
            mapping.pmsCategory = cat;
            if (catId) mapping.catId = catId;
            if (!mapping.channexRoomId && channexRoomId) mapping.channexRoomId = channexRoomId;
            if (!mapping.channel || mapping.channel === "DEF" || mapping.channel === "DEFAULT") {
                if (detected.channel !== "DEF") {
                    mapping.channel = detected.channel;
                    mapping.channelId = detected.channelId;
                    mapping.connectionTitle = detected.connectionTitle;
                }
            }
            if (!mapping.policy || mapping.policy === "non-ref") {
                if (detected.policy !== "non-ref") {
                    mapping.policy = detected.policy;
                    mapping.rateType = detected.policy;
                    mapping.isEvent = detected.isEvent;
                }
            }
            if (mapping.isLos === undefined && detected.isLos) {
                mapping.isLos = true;
                mapping.losLabel = detected.losLabel || 'LOS';
                mapping.losMinNights = detected.losMinNights || 7;
                mapping.losDiscountPct = mapping.losDiscountPct ?? 0;
            }
        }

        const selectedChannelVal = getMappingSelectValue(mapping);
        const hasSavedCustomConn = mapping.channelId && !availableChannels.some(c => c.val === selectedChannelVal);
        const channelOptsHtml = (hasSavedCustomConn
            ? [{ val: selectedChannelVal, label: `${mapping.channel} - ${mapping.connectionTitle || mapping.channelId.slice(-6)}` }, ...availableChannels]
            : availableChannels
        ).map(ch => `<option value="${ch.val}" ${selectedChannelVal === ch.val ? 'selected' : ''}>${ch.label}</option>`).join('');

        const isEventPlan = mapping.policy?.startsWith('event');
        const isFlexPolicy = mapping.policy === 'ref' || mapping.policy === 'event-ref';
        const losBadge = mapping.isLos
            ? `<span class="px-1.5 py-0.2 rounded bg-amber-100 text-amber-900 border border-amber-300 text-[8.5px] font-black uppercase">LOS ${mapping.losMinNights || 7}+N</span>`
            : '';

        let policySelectClass = 'table-input font-bold text-xs cursor-pointer';
        if (isEventPlan) {
            policySelectClass += ' border-pink-400 text-pink-700 bg-pink-50/20';
        } else if (isFlexPolicy) {
            policySelectClass += ' border-emerald-400 text-emerald-700 bg-emerald-50/20';
        }

        return `
            <tr class="hover:bg-slate-50/80 transition-colors">
                <td class="py-1.5 px-2">
                    <div class="flex items-center gap-1.5 flex-wrap">
                        <span class="font-bold text-slate-800 text-xs">${title}</span>
                        <span class="rate-plan-badge ${isEventPlan ? 'setup-badge-event' : 'setup-badge-std'}">${isEventPlan ? 'EVENT' : 'STD'}</span>
                        ${losBadge}
                        ${ghostTag}
                    </div>
                    <div class="font-mono text-[9.5px] text-slate-400 mt-0.5">ID: ...${plan.id.slice(-8)}</div>
                </td>
                <td class="py-1.5 px-2">
                    <select tabindex="0" class="table-input font-bold text-xs cursor-pointer" onchange="window.updateRatePlanClassification('${plan.id}', '${safeCat}', '${channexRoomId}', '${safeTitle}', 'channel', this.value, this)">
                        ${channelOptsHtml}
                    </select>
                </td>
                <td class="py-1.5 px-2">
                    <select tabindex="0" class="${policySelectClass}" onchange="window.updateRatePlanClassification('${plan.id}', '${safeCat}', '${channexRoomId}', '${safeTitle}', 'policy', this.value, this)">
                        ${AVAILABLE_POLICIES.map(pol => `
                            <option value="${pol.val}" ${mapping.policy === pol.val ? 'selected' : ''}>${pol.label}</option>
                        `).join('')}
                    </select>
                </td>
                <td class="py-1.5 px-2 text-center w-12">
                    <button type="button" onclick="window.deleteChannexRatePlanById('${plan.id}', '${safeTitle}')" class="text-slate-400 hover:text-rose-600 cursor-pointer p-1" title="Delete rate plan">
                        <i data-lucide="trash-2" size="13"></i>
                    </button>
                </td>
            </tr>
        `;
    }).join('');
}

export function renderStep3UnifiedMapping() {
    const container = document.getElementById('unified-mapping-container');
    if (!container) return;
    container.innerHTML = '';

    const definitions = (window.roomDefinitions || []).filter(r => !r.inactive);
    const pmsCategories = Array.from(new Set(definitions.map(r => (r.category || '').trim()).filter(Boolean)));

    if (pmsCategories.length === 0) {
        container.innerHTML = `<div class="p-6 text-center text-slate-400 font-bold text-xs uppercase">No PMS room categories defined yet. Complete Step 2 first.</div>`;
        return;
    }

    const catToId = new Map();
    const idToCat = new Map();
    definitions.forEach(d => {
        const c = (d.category || '').trim();
        if (c && d.catId) {
            catToId.set(c, d.catId);
            idToCat.set(d.catId, c);
        }
    });

    const activeCatSet = new Set(pmsCategories.map(c => c.toLowerCase()));

    window.channexMap = (window.channexMap || [])
        .map(m => {
            if (m.catId && idToCat.has(m.catId)) m.pmsCategory = idToCat.get(m.catId);
            const matchedCat = pmsCategories.find(c => normalizeCatName(c) === normalizeCatName(m.pmsCategory));
            if (matchedCat) {
                m.pmsCategory = matchedCat;
                if (!m.catId && catToId.has(matchedCat)) m.catId = catToId.get(matchedCat);
            }
            return m;
        })
        .filter(m => m.pmsCategory && activeCatSet.has(m.pmsCategory.trim().toLowerCase()));

    window.channexRateMap = (window.channexRateMap || [])
        .map(rp => {
            if (rp.catId && idToCat.has(rp.catId)) rp.pmsCategory = idToCat.get(rp.catId);
            const matchedCat = pmsCategories.find(c => normalizeCatName(c) === normalizeCatName(rp.pmsCategory));
            if (matchedCat) {
                rp.pmsCategory = matchedCat;
                if (!rp.catId && catToId.has(matchedCat)) rp.catId = catToId.get(matchedCat);
            }
            return rp;
        })
        .filter(rp => rp.pmsCategory && activeCatSet.has(rp.pmsCategory.trim().toLowerCase()));

    const ghostRoomIds = new Set((window.channexMap || []).filter(m => m.isGhost).map(m => m.channexId));
    const mappedChannexIds = new Set((window.channexMap || []).map(m => m.channexId).filter(Boolean));
    const unmappedChannexRooms = (window.channexRooms || []).filter(cr => cr?.id && !mappedChannexIds.has(cr.id));
    const mappedCount = pmsCategories.filter(cat => !!findChannexMapForCategory(cat, catToId.get(cat))).length;

    const toolbar = document.createElement('div');
    toolbar.className = 'flex flex-wrap items-center justify-between gap-2 bg-white px-3 py-1.5 rounded-lg border border-slate-200 shadow-2xs text-xs';
    toolbar.innerHTML = `
        <div class="flex items-center gap-2 flex-wrap">
            <span class="font-black uppercase text-slate-700">Room & Rate Mapping</span>
            <span class="px-2 py-0.5 rounded-full text-[10px] font-black ${mappedCount === pmsCategories.length ? 'bg-emerald-100 text-emerald-800' : 'bg-amber-100 text-amber-900'}">
                ${mappedCount} / ${pmsCategories.length} Rooms Mapped • ${window.channexRateMap.length} Active Plans
            </span>
        </div>
        <div class="flex items-center gap-2 flex-wrap">
            <button type="button" onclick="window.openChannexMappingIframe('/channels', true)" data-tip="setup.simpleMarkup" class="px-2.5 py-1 rounded bg-indigo-600 hover:bg-indigo-700 text-white font-black text-[10px] uppercase cursor-pointer flex items-center gap-1 shadow-2xs">
                <i data-lucide="percent" size="12"></i> Simple % Markup &amp; Channel Mapping
            </button>
            <div class="flex items-center bg-slate-100 rounded p-0.5 border border-slate-200 text-[10px] font-black uppercase">
                <span class="px-1.5 text-slate-400">DISPLAY:</span>
                <button type="button" onclick="window.setStep3RateView(false)" class="px-2.5 py-0.5 rounded cursor-pointer transition-colors ${!step3ShowRates ? 'bg-white text-indigo-700 shadow-2xs font-black' : 'text-slate-600 hover:bg-white'}">Rooms Only</button>
                <button type="button" onclick="window.setStep3RateView(true)" class="px-2.5 py-0.5 rounded cursor-pointer transition-colors ${step3ShowRates ? 'bg-white text-indigo-700 shadow-2xs font-black' : 'text-slate-600 hover:bg-white'}">All Rates</button>
            </div>
        </div>
    `;
    container.appendChild(toolbar);

    const cleanupHtml = buildChannexCleanupCardHtml();
    if (cleanupHtml) {
        const cleanupWrap = document.createElement('div');
        cleanupWrap.innerHTML = cleanupHtml;
        container.appendChild(cleanupWrap.firstElementChild);
    }

    const derivedWrapper = document.createElement('div');
    derivedWrapper.innerHTML = buildDerivedLosCardHtml();
    container.appendChild(derivedWrapper.firstElementChild);

    const availableChannels = getAvailableMappingChannels();

    pmsCategories.forEach(cat => {
        const catId = catToId.get(cat) || null;
        const currentMap = findChannexMapForCategory(cat, catId);
        const ghostMaps = findGhostMapsForCategory(cat, catId);
        const isMapped = !!(currentMap && currentMap.channexId);
        const hasAnyMappedRoom = isMapped || ghostMaps.length > 0;
        const safeCatAttr = cat.replace(/'/g, "\\'");

        const card = document.createElement('div');
        card.className = isMapped ? 'mapping-card-mapped' : 'mapping-card-unmapped';

        let selectOptions = `<option value="">-- UNMAPPED / IGNORED --</option>`;
        const roomsList = window.channexRooms || [];
        if (currentMap?.channexId && !roomsList.some(cr => cr.id === currentMap.channexId)) {
            selectOptions += `<option value="${currentMap.channexId}" selected>${currentMap.channexTitle || currentMap.channexId}</option>`;
        }
        roomsList.forEach(cr => {
            const isSel = currentMap?.channexId === cr.id ? 'selected' : '';
            const ghostPrefix = ghostRoomIds.has(cr.id) ? '[GHOST] ' : '';
            selectOptions += `<option value="${cr.id}" ${isSel}>${ghostPrefix}${cr.attributes?.title || cr.id}</option>`;
        });

        const matchingPlans = isMapped
            ? (window.channexRatePlans || []).filter(p => (p.attributes?.room_type_id || p.relationships?.room_type?.data?.id) === currentMap.channexId)
            : [];

        const ghostPlanEntries = ghostMaps.flatMap(gm => {
            const plans = (window.channexRatePlans || []).filter(p => (p.attributes?.room_type_id || p.relationships?.room_type?.data?.id) === gm.channexId);
            return plans.map(plan => ({ gm, plan }));
        });

        const roomChannexIdSet = new Set([
            ...(isMapped ? [currentMap.channexId] : []),
            ...ghostMaps.map(gm => gm.channexId)
        ].filter(Boolean));
        const roomDerivedPlans = (window.channexDerivedPlans || []).filter(dp =>
            roomChannexIdSet.has(dp?.attributes?.room_type_id || dp?.relationships?.room_type?.data?.id)
        );

        const totalPlanCount = matchingPlans.length + ghostPlanEntries.length + roomDerivedPlans.length;
        const isCardPlansVisible = step3ShowRates || step3ExpandedCats.has(cat);

        const linkGhostSelectHtml = unmappedChannexRooms.length > 0
            ? `<select class="table-input !w-auto max-w-[200px] text-[10px] font-bold bg-white text-indigo-900 py-0.5" onchange="if(this.value){ window.addGhostRoomMapping('${safeCatAttr}', this.value); this.value=''; }" title="Link an existing unmapped mirror room type as a Ghost Room">
                <option value="">+ Link Existing Ghost Room...</option>
                ${unmappedChannexRooms.map(cr => `<option value="${cr.id}">${cr.attributes?.title || cr.id}</option>`).join('')}
               </select>`
            : '';

        const ghostStripHtml = (ghostMaps.length > 0 || unmappedChannexRooms.length > 0)
            ? `<div class="px-3 py-1.5 bg-indigo-50/80 border-b border-indigo-200 flex flex-wrap items-center justify-between gap-2 text-[10.5px]">
                <div class="flex items-center gap-1.5 flex-wrap">
                    <span class="px-1.5 py-0.5 rounded bg-indigo-600 text-white font-black uppercase text-[8.5px]" data-tip="setup.ghostRoom">GHOST ROOMS</span>
                    ${ghostMaps.length > 0 ? ghostMaps.map(gm => {
                        const gPlanCount = (window.channexRatePlans || []).filter(p => (p.attributes?.room_type_id || p.relationships?.room_type?.data?.id) === gm.channexId).length;
                        const countCls = gPlanCount === 0
                            ? 'bg-amber-100 text-amber-900 border-amber-300'
                            : 'bg-indigo-100 text-indigo-800 border-indigo-200';
                        return `
                            <span class="inline-flex items-center gap-1.5 px-2 py-0.5 rounded bg-white border border-indigo-300 font-bold text-indigo-950">
                                <span>${gm.channexTitle || gm.channexId}</span>
                                <span class="px-1 py-0.2 rounded border text-[8.5px] font-black uppercase ${countCls}">${gPlanCount} plan${gPlanCount === 1 ? '' : 's'}</span>
                                <button type="button" onclick="window.openCreateRatePlanModal('rates', 'GHOST::${gm.channexId}')" class="px-1.5 py-0.2 rounded bg-indigo-600 hover:bg-indigo-700 text-white font-black uppercase text-[8.5px] cursor-pointer" title="Create or clone rate plans for this Ghost Room">+ Add Rates</button>
                                <button type="button" onclick="window.removeGhostRoomMapping('${gm.channexId}')" class="text-slate-400 hover:text-rose-600 font-black cursor-pointer leading-none ml-0.5" title="Unlink this Ghost Room mapping">&times;</button>
                            </span>
                        `;
                    }).join('') : `<span class="text-[10px] text-slate-500 font-semibold">None linked</span>`}
                </div>
                ${linkGhostSelectHtml}
               </div>`
            : '';

        let ratePlansHtml = '';
        if (hasAnyMappedRoom && isCardPlansVisible) {
            if (totalPlanCount > 0) {
                const primaryRows = isMapped
                    ? buildPlanTableRowsHtml(matchingPlans, cat, catId, currentMap.channexId, availableChannels)
                    : '';
                const ghostRows = ghostMaps.map(gm => {
                    const gPlans = (window.channexRatePlans || []).filter(p => (p.attributes?.room_type_id || p.relationships?.room_type?.data?.id) === gm.channexId);
                    const tag = `<span class="px-1.5 py-0.2 rounded bg-indigo-100 text-indigo-800 border border-indigo-300 text-[8px] font-black uppercase" title="${(gm.channexTitle || 'Ghost Room').replace(/"/g, '&quot;')}">GHOST</span>`;
                    return buildPlanTableRowsHtml(gPlans, cat, catId, gm.channexId, availableChannels, tag);
                }).join('');

                const derivedRoomRows = roomDerivedPlans.map(dp => {
                    const info = getDerivedPlanDisplayInfo(dp);
                    const safeTitle = info.title.replace(/'/g, "\\'");
                    const parentOptsHtml = buildParentPlanOptionsHtml(info.roomTypeId, info.parentId, info.parentTitle);
                    return `
                        <tr class="${info.wrongDefParent ? 'bg-rose-50/70' : 'bg-amber-50/35'} hover:bg-amber-50/70 transition-colors">
                            <td class="py-1.5 px-2">
                                <div class="flex items-center gap-1.5 flex-wrap">
                                    <span class="font-bold text-slate-800 text-xs">${info.title}</span>
                                    <span class="px-1.5 py-0.2 rounded bg-amber-500 text-slate-950 text-[8px] font-black uppercase">DERIVED</span>
                                    ${info.wrongDefParent ? `<span class="px-1.5 py-0.2 rounded bg-rose-600 text-white text-[8px] font-black uppercase">⚠ Parent is DEF</span>` : ''}
                                </div>
                                <div class="font-mono text-[9.5px] text-slate-400 mt-0.5">ID: ...${dp.id.slice(-8)}</div>
                            </td>
                            <td class="py-1.5 px-2">
                                <select id="roomlos-parent-${dp.id}" class="table-input font-bold text-xs cursor-pointer ${info.wrongDefParent ? 'border-rose-500 text-rose-800 bg-rose-50' : ''}">${parentOptsHtml}</select>
                            </td>
                            <td class="py-1.5 px-2">
                                <div class="flex items-center gap-1">
                                    <input type="number" id="roomlos-min-${dp.id}" min="1" max="365" value="${info.minStay}" class="table-input !w-12 text-center font-black text-xs" title="Min Stay">
                                    <span class="text-[9.5px] font-bold text-slate-500">N</span>
                                    <span class="font-black text-rose-600 ml-1">-</span>
                                    <input type="number" id="roomlos-disc-${dp.id}" min="0" max="95" step="any" value="${info.discPct}" class="table-input !w-14 text-center font-black text-xs text-emerald-700" title="Discount %">
                                    <span class="text-[9.5px] font-bold text-slate-500">%</span>
                                    <button type="button" onclick="window.updateDerivedLosPlan('${dp.id}', 'roomlos')" class="ml-1 px-2 py-0.5 rounded bg-indigo-600 hover:bg-indigo-700 text-white font-black text-[9px] uppercase cursor-pointer">Save</button>
                                </div>
                            </td>
                            <td class="py-1.5 px-2 text-center w-12">
                                <button type="button" onclick="window.deleteChannexRatePlanById('${dp.id}', '${safeTitle}')" class="text-slate-400 hover:text-rose-600 cursor-pointer p-1" title="Delete rate plan">
                                    <i data-lucide="trash-2" size="13"></i>
                                </button>
                            </td>
                        </tr>
                    `;
                }).join('');

                ratePlansHtml = `
                    <div class="overflow-x-auto p-2 bg-white">
                        <table class="w-full text-left text-xs border-collapse">
                            <thead class="bg-slate-100/70 border-b border-slate-200 text-slate-500 font-black text-[9px] uppercase tracking-wider">
                                <tr>
                                    <th class="py-1 px-2">RATE PLAN NAME</th>
                                    <th class="py-1 px-2 w-56">CHANNEL / PARENT PLAN</th>
                                    <th class="py-1 px-2 w-56">POLICY / DERIVED RULES</th>
                                    <th class="py-1 px-2 text-center w-12">DEL</th>
                                </tr>
                            </thead>
                            <tbody class="divide-y divide-slate-100">
                                ${primaryRows}
                                ${ghostRows}
                                ${derivedRoomRows}
                            </tbody>
                        </table>
                    </div>
                `;
            } else {
                const defaultTargetKey = isMapped ? `PRIMARY::${safeCatAttr}` : `GHOST::${ghostMaps[0].channexId}`;
                ratePlansHtml = `
                    <div class="p-3 bg-white flex flex-wrap items-center justify-between gap-2 text-[10.5px] text-slate-500">
                        <span class="italic">No rate plans created yet. Add rate plans or click "Sync Rooms & Rates" to refresh.</span>
                        <button type="button" onclick="window.openCreateRatePlanModal('rates', '${defaultTargetKey}')" class="px-2 py-0.5 rounded bg-indigo-600 hover:bg-indigo-700 text-white font-black uppercase text-[9.5px] cursor-pointer">+ Add Rate Plans</button>
                    </div>
                `;
            }
        }

        const plansToggleBadge = (hasAnyMappedRoom && !step3ShowRates)
            ? `<button type="button" onclick="window.toggleStep3CategoryRates('${safeCatAttr}')" class="px-2 py-0.5 rounded bg-white/90 hover:bg-white text-emerald-900 border border-emerald-300 text-[9.5px] font-black uppercase cursor-pointer">
                ${totalPlanCount} Plan${totalPlanCount === 1 ? '' : 's'} ${isCardPlansVisible ? '▴' : '▸'}
               </button>`
            : '';

        card.innerHTML = `
            <div class="${isMapped ? 'mapping-header-mapped' : 'mapping-header-unmapped'}">
                <div class="flex items-center gap-2">
                    <span class="${isMapped ? 'mapping-badge-mapped' : 'mapping-badge-unmapped'}">${isMapped ? 'MAPPED ✓' : 'UNMAPPED ⚠'}</span>
                    <span class="font-black text-xs uppercase tracking-wide text-slate-900">${cat}</span>
                    ${plansToggleBadge}
                </div>
                <div class="w-64">
                    <select class="table-input font-bold bg-white text-slate-800" onchange="window.updateRoomTypeMapping('${safeCatAttr}', this.value)">
                        ${selectOptions}
                    </select>
                </div>
            </div>
            ${ghostStripHtml}
            ${ratePlansHtml}
        `;

        container.appendChild(card);
    });

    if (window.lucide) window.lucide.createIcons();
}

export function addGhostRoomMapping(pmsCategory, channexId) {
    if (!pmsCategory || !channexId) return;
    window.channexMap = window.channexMap || [];
    window.channexRateMap = window.channexRateMap || [];

    const defMatch = (window.roomDefinitions || []).find(d => !d.inactive && normalizeCatName(d.category) === normalizeCatName(pmsCategory));
    const catId = defMatch?.catId || null;
    const cRoom = (window.channexRooms || []).find(r => r.id === channexId);
    const title = cRoom?.attributes?.title || channexId;

    window.channexMap = window.channexMap.filter(m => m.channexId !== channexId);
    window.channexMap.push({ pmsCategory, catId, channexId, channexTitle: title, isGhost: true });

    const matchingPlans = (window.channexRatePlans || []).filter(p => {
        const rId = p.attributes?.room_type_id || p.relationships?.room_type?.data?.id;
        return rId === channexId;
    });

    matchingPlans.forEach(plan => {
        const planTitle = plan.attributes?.title || plan.id;
        const detected = detectRatePlanClassification(planTitle, plan);
        window.channexRateMap = window.channexRateMap.filter(r => r.ratePlanId !== plan.id);
        window.channexRateMap.push({
            pmsCategory,
            catId,
            channexRoomId: channexId,
            ratePlanId: plan.id,
            ratePlanTitle: planTitle,
            channel: detected.channel,
            channelId: detected.channelId,
            connectionTitle: detected.connectionTitle,
            policy: detected.policy,
            rateType: detected.policy,
            isEvent: detected.isEvent,
            isGhost: true
        });
    });

    renderStep3UnifiedMapping();
}

export function removeGhostRoomMapping(channexId) {
    if (!channexId) return;
    window.channexMap = (window.channexMap || []).filter(m => m.channexId !== channexId);
    window.channexRateMap = (window.channexRateMap || []).filter(r => r.channexRoomId !== channexId);
    renderStep3UnifiedMapping();
}

export function updateRoomTypeMapping(pmsCategory, channexId) {
    window.channexMap = window.channexMap || [];
    window.channexRateMap = window.channexRateMap || [];

    const defMatch = (window.roomDefinitions || []).find(d => !d.inactive && normalizeCatName(d.category) === normalizeCatName(pmsCategory));
    const catId = defMatch?.catId || null;

    const removedPrimaryIds = new Set(
        window.channexMap
            .filter(m => !m.isGhost && (normalizeCatName(m.pmsCategory) === normalizeCatName(pmsCategory) || (catId && m.catId === catId)))
            .map(m => m.channexId)
    );

    window.channexMap = window.channexMap.filter(m =>
        (m.isGhost && m.channexId !== channexId) ||
        (!m.isGhost && normalizeCatName(m.pmsCategory) !== normalizeCatName(pmsCategory) && (!catId || m.catId !== catId) && (!channexId || m.channexId !== channexId))
    );
    window.channexRateMap = window.channexRateMap.filter(r =>
        !removedPrimaryIds.has(r.channexRoomId) && (!channexId || r.channexRoomId !== channexId)
    );

    if (channexId) {
        const cRoom = (window.channexRooms || []).find(r => r.id === channexId);
        const title = cRoom?.attributes?.title || channexId;

        window.channexMap.push({ pmsCategory, catId, channexId, channexTitle: title, isGhost: false });

        const matchingPlans = (window.channexRatePlans || []).filter(p => {
            const rId = p.attributes?.room_type_id || p.relationships?.room_type?.data?.id;
            return rId === channexId;
        });

        matchingPlans.forEach(plan => {
            const planTitle = plan.attributes?.title || plan.id;
            const detected = detectRatePlanClassification(planTitle, plan);
            window.channexRateMap = window.channexRateMap.filter(r => r.ratePlanId !== plan.id);
            window.channexRateMap.push({
                pmsCategory,
                catId,
                channexRoomId: channexId,
                ratePlanId: plan.id,
                ratePlanTitle: planTitle,
                channel: detected.channel,
                channelId: detected.channelId,
                connectionTitle: detected.connectionTitle,
                policy: detected.policy,
                rateType: detected.policy,
                isEvent: detected.isEvent
            });
        });
    }

    renderStep3UnifiedMapping();
}

export function getDynamicBatchRateTemplates() {
    const byCode = getConnectedChannelsByCode();
    const configuredCodes = (window.pricingRules?.channelRules || []).map(r => resolveChannelCode(r.code || r.name)).filter(Boolean);
    const activeCodes = Array.from(new Set(['BDC', ...byCode.keys(), ...configuredCodes])).filter(c => c !== 'DEF' && c !== 'WEB');

    const templates = [
        { id: 'def_non_ref', titleTpl: 'Non-Refundable {CAT}', channel: 'DEF', channelId: null, connectionTitle: null, policy: 'non-ref', checked: true, isEvent: false, group: 'core' },
        { id: 'def_ref', titleTpl: 'Refundable {CAT}', channel: 'DEF', channelId: null, connectionTitle: null, policy: 'ref', checked: true, isEvent: false, group: 'core' }
    ];

    activeCodes.forEach(code => {
        const conns = byCode.get(code) || [];
        if (conns.length > 1) {
            conns.forEach(conn => {
                templates.push(
                    { id: `${code.toLowerCase()}_${conn.id}_non_ref`, titleTpl: `[${code}] ${conn.title} Non-Refundable {CAT}`, channel: code, channelId: conn.id, connectionTitle: conn.title, policy: 'non-ref', checked: false, isEvent: false, group: 'ota' },
                    { id: `${code.toLowerCase()}_${conn.id}_ref`, titleTpl: `[${code}] ${conn.title} Refundable {CAT}`, channel: code, channelId: conn.id, connectionTitle: conn.title, policy: 'ref', checked: false, isEvent: false, group: 'ota' }
                );
            });
        } else {
            const singleConn = conns[0] || null;
            templates.push(
                { id: `${code.toLowerCase()}_non_ref`, titleTpl: `[${code}] Non-Refundable {CAT}`, channel: code, channelId: singleConn?.id || null, connectionTitle: singleConn?.title || null, policy: 'non-ref', checked: false, isEvent: false, group: 'ota' },
                { id: `${code.toLowerCase()}_ref`, titleTpl: `[${code}] Refundable {CAT}`, channel: code, channelId: singleConn?.id || null, connectionTitle: singleConn?.title || null, policy: 'ref', checked: false, isEvent: false, group: 'ota' }
            );
        }
    });

    templates.push(
        { id: 'evt_non_ref', titleTpl: 'Event Non-Refundable {CAT}', channel: 'DEF', channelId: null, connectionTitle: null, policy: 'event-non-ref', checked: false, isEvent: true, group: 'event' },
        { id: 'evt_ref', titleTpl: 'Event Refundable {CAT}', channel: 'DEF', channelId: null, connectionTitle: null, policy: 'event-ref', checked: false, isEvent: true, group: 'event' }
    );

    return templates;
}

export function switchCreateModalTab(tab = 'rooms') {
    const btnRooms = document.getElementById('tab-btn-create-rooms');
    const btnRates = document.getElementById('tab-btn-create-rates');
    const paneRooms = document.getElementById('create-modal-pane-rooms');
    const paneRates = document.getElementById('create-modal-pane-rates');

    const isRooms = tab === 'rooms';

    if (btnRooms && btnRates) {
        btnRooms.className = isRooms
            ? "flex-1 py-1.5 text-center font-black text-[11px] uppercase border-b-2 border-indigo-600 text-indigo-700 cursor-pointer transition-colors"
            : "flex-1 py-1.5 text-center font-bold text-[11px] uppercase border-b-2 border-transparent text-slate-500 hover:text-slate-800 cursor-pointer transition-colors";

        btnRates.className = !isRooms
            ? "flex-1 py-1.5 text-center font-black text-[11px] uppercase border-b-2 border-indigo-600 text-indigo-700 cursor-pointer transition-colors"
            : "flex-1 py-1.5 text-center font-bold text-[11px] uppercase border-b-2 border-transparent text-slate-500 hover:text-slate-800 cursor-pointer transition-colors";
    }

    if (paneRooms) paneRooms.classList.toggle('hidden', !isRooms);
    if (paneRates) paneRates.classList.toggle('hidden', isRooms);
}

export function toggleGhostRoomMode(isGhost) {
    const prefixWrap = document.getElementById('crp-ghost-prefix-wrap');
    if (prefixWrap) {
        prefixWrap.classList.toggle('hidden', !isGhost);
    }
    const chks = document.querySelectorAll('.crp-roomtype-chk');
    const defs = (window.roomDefinitions || []).filter(r => !r.inactive);
    chks.forEach(chk => {
        if (isGhost) {
            chk.checked = false;
        } else {
            const catId = defs.find(r => normalizeCatName(r.category) === normalizeCatName(chk.value))?.catId || null;
            chk.checked = !findChannexMapForCategory(chk.value, catId);
        }
    });
}

function getAllRateTargetEntries() {
    const defs = (window.roomDefinitions || []).filter(r => !r.inactive);
    const categories = Array.from(new Set(defs.map(r => (r.category || '').trim()).filter(Boolean)));
    const entries = [];

    categories.forEach(cat => {
        const catId = defs.find(r => normalizeCatName(r.category) === normalizeCatName(cat))?.catId || null;
        const primaryMap = findChannexMapForCategory(cat, catId);
        entries.push({
            key: `PRIMARY::${cat}`,
            pmsCategory: cat,
            catId,
            channexId: primaryMap?.channexId || null,
            label: cat,
            titleLabel: cat,
            isGhost: false
        });

        const ghosts = findGhostMapsForCategory(cat, catId);
        ghosts.forEach(gm => {
            const gTitle = gm.channexTitle || `Ghost ${cat}`;
            entries.push({
                key: `GHOST::${gm.channexId}`,
                pmsCategory: cat,
                catId,
                channexId: gm.channexId,
                label: gTitle,
                titleLabel: gTitle,
                isGhost: true
            });
        });
    });

    return entries;
}

export function openCreateRatePlanModal(initialTab = 'rooms', preselectedTargetKey = null) {
    const modal = document.getElementById('create-rate-plan-modal');
    if (!modal) return;

    const ghostChk = document.getElementById('crp-ghost-mode');
    const ghostPrefixWrap = document.getElementById('crp-ghost-prefix-wrap');
    const ghostPrefixInput = document.getElementById('crp-ghost-prefix');
    if (ghostChk) ghostChk.checked = false;
    if (ghostPrefixWrap) ghostPrefixWrap.classList.add('hidden');
    if (ghostPrefixInput) ghostPrefixInput.value = 'Ghost ';

    const defs = (window.roomDefinitions || []).filter(r => !r.inactive);
    const categories = Array.from(new Set(defs.map(r => (r.category || '').trim()).filter(Boolean)));
    const allPlans = window.channexRatePlans || [];

    const roomTypeChecklist = document.getElementById('crp-roomtype-checklist');
    if (roomTypeChecklist) {
        roomTypeChecklist.innerHTML = categories.map(cat => {
            const sameCat = defs.filter(r => normalizeCatName(r.category) === normalizeCatName(cat));
            const catId = sameCat[0]?.catId || null;
            const isDorm = sameCat.some(r => r.rule !== 'private');
            const totalBeds = sameCat.reduce((s, r) => s + parseInt(r.beds || r.units || 1, 10), 0);
            const isMapped = !!findChannexMapForCategory(cat, catId);
            const ghostCount = findGhostMapsForCategory(cat, catId).length;

            return `
                <label class="flex items-center justify-between p-2 rounded hover:bg-slate-100 cursor-pointer border border-slate-200 bg-white">
                    <div class="flex items-center gap-2 truncate">
                        <input type="checkbox" class="crp-roomtype-chk" value="${cat}" ${!isMapped ? 'checked' : ''}>
                        <span class="font-bold text-slate-800 truncate text-[11px]">${cat}</span>
                    </div>
                    <div class="flex items-center gap-1.5 shrink-0">
                        ${ghostCount > 0 ? `<span class="text-[8.5px] font-black uppercase px-1.5 py-0.5 rounded bg-indigo-100 text-indigo-800 border border-indigo-200">${ghostCount} Ghost</span>` : ''}
                        <span class="text-[9px] font-black uppercase px-2 py-0.5 rounded ${
                            isDorm ? 'bg-amber-100 text-amber-800 border border-amber-200' : 'bg-indigo-50 text-indigo-700 border border-indigo-200'
                        }">
                            ${isDorm ? `${totalBeds} Beds (Dorm)` : `${sameCat.length} Unit(s)`}
                        </span>
                        <span class="text-[9px] font-black uppercase px-2 py-0.5 rounded ${
                            isMapped ? 'bg-emerald-100 text-emerald-800' : 'bg-slate-100 text-slate-500'
                        }">
                            ${isMapped ? 'Mapped ✓' : 'Unmapped'}
                        </span>
                    </div>
                </label>
            `;
        }).join('');
    }

    const rateTargets = getAllRateTargetEntries();
    const rateChecklist = document.getElementById('crp-room-checklist');
    if (rateChecklist) {
        rateChecklist.innerHTML = rateTargets.map(t => {
            const isChecked = preselectedTargetKey ? t.key === preselectedTargetKey : !t.isGhost;
            return `
                <label class="flex items-center gap-1.5 font-bold cursor-pointer text-xs p-1 hover:bg-slate-100 rounded ${t.isGhost ? 'text-indigo-800' : ''}">
                    <input type="checkbox" class="crp-cat-chk" value="${t.key}" data-ghost="${t.isGhost ? 'true' : 'false'}" ${isChecked ? 'checked' : ''}>
                    <span>${t.label}</span>
                    ${t.isGhost ? `<span class="px-1 py-0.2 rounded bg-indigo-100 text-indigo-800 border border-indigo-200 text-[8px] font-black uppercase">GHOST</span>` : ''}
                    ${!t.channexId ? `<span class="text-[8.5px] font-bold text-amber-600">(Unmapped)</span>` : ''}
                </label>
            `;
        }).join('');
    }

    const cloneSourceSelect = document.getElementById('crp-clone-source');
    if (cloneSourceSelect) {
        const sourceTargets = rateTargets.filter(t => {
            if (!t.channexId) return false;
            return allPlans.some(p => (p.attributes?.room_type_id || p.relationships?.room_type?.data?.id) === t.channexId);
        });

        cloneSourceSelect.innerHTML = `<option value="">-- Select Source Room --</option>` + sourceTargets.map(t => {
            const count = allPlans.filter(p => (p.attributes?.room_type_id || p.relationships?.room_type?.data?.id) === t.channexId).length;
            return `<option value="${t.key}">${t.isGhost ? '[GHOST] ' : ''}${t.label} (${count} Plans)</option>`;
        }).join('');
    }

    const batchListEl = document.getElementById('crp-batch-plans-list');
    window.currentBatchTemplates = getDynamicBatchRateTemplates();
    if (batchListEl) {
        const renderTplCard = (tpl, i) => `
            <label class="flex items-center justify-between p-1.5 rounded border border-slate-200 bg-white hover:bg-slate-50 cursor-pointer">
                <div class="flex items-center gap-1.5 truncate">
                    <input type="checkbox" class="crp-batch-tpl-chk" data-idx="${i}" ${tpl.checked ? 'checked' : ''}>
                    <span class="font-bold text-slate-800 text-[10.5px] truncate">${tpl.titleTpl.replace(' {CAT}', '')}</span>
                </div>
                <div class="flex items-center gap-1 shrink-0 text-[8.5px] font-black uppercase">
                    <span class="px-1.5 py-0.2 rounded bg-slate-100 text-slate-600 border border-slate-200">${tpl.channel}</span>
                    <span class="px-1.5 py-0.2 rounded ${tpl.isEvent ? 'bg-pink-100 text-pink-700 border border-pink-200' : 'bg-emerald-100 text-emerald-800 border border-emerald-200'}">${tpl.policy}</span>
                </div>
            </label>
        `;
        const coreItems = window.currentBatchTemplates.map((t, i) => ({ t, i })).filter(x => x.t.group === 'core');
        const otaItems = window.currentBatchTemplates.map((t, i) => ({ t, i })).filter(x => x.t.group === 'ota');
        const evtItems = window.currentBatchTemplates.map((t, i) => ({ t, i })).filter(x => x.t.group === 'event');

        batchListEl.innerHTML = `
            <div class="col-span-full text-[9px] font-black uppercase text-emerald-800 tracking-wider pt-0.5">
                1. Core Rate Plans (Recommended Default)
            </div>
            ${coreItems.map(x => renderTplCard(x.t, x.i)).join('')}
            ${otaItems.length > 0 ? `
                <div class="col-span-full text-[9px] font-black uppercase text-amber-900 tracking-wider pt-1.5 border-t border-amber-200/70">
                    2. Dedicated Channel Plans (Advanced — For Promos &amp; Channel-Specific Rules Only)
                </div>
                ${otaItems.map(x => renderTplCard(x.t, x.i)).join('')}
            ` : ''}
            ${evtItems.length > 0 ? `
                <div class="col-span-full text-[9px] font-black uppercase text-pink-800 tracking-wider pt-1.5 border-t border-amber-200/70">
                    3. Event Rate Plans (Advanced — Required Only If Event Curves Are Enabled)
                </div>
                ${evtItems.map(x => renderTplCard(x.t, x.i)).join('')}
            ` : ''}
        `;
    }

    renderOptionCChannelPills();

    switchCreateModalTab(initialTab);

    modal.classList.remove('hidden');
    modal.style.display = 'flex';
    if (window.lucide && typeof window.lucide.createIcons === 'function') {
        window.lucide.createIcons();
    }
}

export function closeCreateRatePlanModal() {
    const modal = document.getElementById('create-rate-plan-modal');
    if (modal) {
        modal.classList.add('hidden');
        modal.style.display = 'none';
    }
}

export function toggleAllTargetRoomTypes(mode = 'all') {
    const chks = document.querySelectorAll('.crp-roomtype-chk');
    const defs = (window.roomDefinitions || []).filter(r => !r.inactive);
    chks.forEach(chk => {
        if (mode === 'all') chk.checked = true;
        else if (mode === 'none') chk.checked = false;
        else if (mode === 'unmapped') {
            const catId = defs.find(r => normalizeCatName(r.category) === normalizeCatName(chk.value))?.catId || null;
            chk.checked = !findChannexMapForCategory(chk.value, catId);
        }
    });
}

export function toggleAllTargetRooms(mode) {
    document.querySelectorAll('.crp-cat-chk').forEach(chk => {
        if (mode === 'ghosts') chk.checked = chk.dataset.ghost === 'true';
        else if (mode === 'primary') chk.checked = chk.dataset.ghost !== 'true';
        else chk.checked = !!mode;
    });
}

export function toggleBatchPresetPlans(checked) {
    document.querySelectorAll('.crp-batch-tpl-chk').forEach(chk => chk.checked = checked);
}

async function resolveChannexPolicyId(targetPolicyType, propId, apiKey) {
    if (!window.channexPolicies || window.channexPolicies.length === 0) {
        try {
            window.channexPolicies = await ChannexClient.fetchCancellationPolicies(propId, apiKey);
        } catch (e) {
            console.warn("[Channex] Policy fetch fallback failed:", e);
        }
    }

    const policies = window.channexPolicies || [];
    if (policies.length === 0) return null;

    const isFlex = targetPolicyType === 'ref' || targetPolicyType === 'event-ref';

    if (isFlex) {
        const flexPolicy = policies.find(p => {
            const t = (p.attributes?.title || '').toLowerCase();
            const logic = (p.attributes?.logic || '').toLowerCase();
            return !t.includes('non') && (t.includes('flex') || t.includes('free') || t.includes('standard') || logic !== 'non_refundable');
        });
        return flexPolicy ? flexPolicy.id : policies[0].id;
    } else {
        const nonRefPolicy = policies.find(p => {
            const t = (p.attributes?.title || '').toLowerCase();
            const logic = (p.attributes?.logic || '').toLowerCase();
            return t.includes('non') || logic === 'non_refundable';
        });
        return nonRefPolicy ? nonRefPolicy.id : policies[0].id;
    }
}

export async function executeCreateAndPushRoomTypes() {
    const chks = Array.from(document.querySelectorAll('.crp-roomtype-chk:checked')).map(c => c.value);
    if (chks.length === 0) return customAlert("Input Required", "Select at least one room category to push.");

    const apiKey = document.getElementById('chan-api-key')?.value.trim() || window.channexConfig?.apiKey;
    const propId = document.getElementById('chan-prop-id')?.value.trim() || window.channexConfig?.propId;

    if (!apiKey || !propId) {
        return customAlert("Credentials Required", "Enter both Distribution API Key and Property ID first.");
    }

    const isGhost = !!document.getElementById('crp-ghost-mode')?.checked;
    const rawPrefix = document.getElementById('crp-ghost-prefix')?.value ?? 'Ghost ';
    const ghostPrefix = isGhost ? (rawPrefix.trim() ? `${rawPrefix.trim()} ` : 'Ghost ') : '';

    const defs = (window.roomDefinitions || []).filter(r => !r.inactive);
    window.channexRooms = window.channexRooms || [];
    window.channexMap = window.channexMap || [];

    try {
        customAlert("Creating Room Types...", `Publishing ${chks.length} ${isGhost ? 'ghost ' : ''}room type(s)...`);
        let createdCount = 0;

        for (const cat of chks) {
            const sameCat = defs.filter(r => normalizeCatName(r.category) === normalizeCatName(cat));
            const catId = sameCat[0]?.catId || null;
            const isDorm = sameCat.some(r => r.rule !== 'private');
            const totalBeds = sameCat.reduce((s, r) => s + parseInt(r.beds || r.units || 1, 10), 0);
            const occAdults = isDorm ? 1 : Math.max(1, parseInt(sameCat[0]?.beds || 2, 10));
            const countOfRooms = isDorm ? totalBeds : Math.max(1, sameCat.length);
            const bedCapacity = Math.max(1, parseInt(sameCat[0]?.beds || 1, 10));
            const channexTitle = isGhost ? `${ghostPrefix}${cat}`.trim() : cat;

            const res = await ChannexClient.createRoomType(propId, {
                title: channexTitle,
                count_of_rooms: countOfRooms,
                occ_adults: occAdults,
                occ_children: 0,
                occ_infants: 0,
                default_occupancy: occAdults,
                room_kind: isDorm ? 'dorm' : 'room',
                ...(isDorm ? { capacity: bedCapacity } : {})
            }, apiKey);

            if (res?.data) {
                window.channexRooms.push(res.data);

                if (isGhost) {
                    window.channexMap.push({
                        pmsCategory: cat,
                        catId,
                        channexId: res.data.id,
                        channexTitle,
                        isGhost: true
                    });
                } else {
                    const existing = findChannexMapForCategory(cat, catId);
                    if (existing) {
                        existing.pmsCategory = cat;
                        if (catId) existing.catId = catId;
                        existing.channexId = res.data.id;
                        existing.channexTitle = channexTitle;
                        existing.isGhost = false;
                    } else {
                        window.channexMap.push({
                            pmsCategory: cat,
                            catId,
                            channexId: res.data.id,
                            channexTitle,
                            isGhost: false
                        });
                    }
                }
                createdCount++;
            }
        }

        if (typeof window.savePropertyToDatabase === 'function') {
            await window.savePropertyToDatabase(false);
        }

        closeCreateRatePlanModal();
        renderStep3UnifiedMapping();
        customAlert(
            "Success",
            isGhost
                ? `Created ${createdCount} Ghost Room type(s) and linked them to your existing PMS categories.`
                : `Created ${createdCount} room type(s) and automatically paired your Step 2 categories.`
        );
    } catch (err) {
        console.error("[Create Room Types Error]:", err);
        customAlert("Creation Failed", err.message);
    }
}

export async function executeCloneRatePlans() {
    const sourceKey = document.getElementById('crp-clone-source')?.value;
    if (!sourceKey) return customAlert("Input Required", "Please select a source room to clone plans from.");

    const targetKeys = Array.from(document.querySelectorAll('.crp-cat-chk:checked')).map(c => c.value);
    if (targetKeys.length === 0) return customAlert("Input Required", "Select at least one target room.");

    const apiKey = document.getElementById('chan-api-key')?.value.trim() || window.channexConfig?.apiKey;
    const propId = document.getElementById('chan-prop-id')?.value.trim() || window.channexConfig?.propId;
    const currency = document.getElementById('prop-currency')?.value || window.currentPropertyConfig?.currency || 'THB';

    if (!apiKey || !propId) {
        return customAlert("Credentials Required", "Enter both Distribution API Key and Property ID.");
    }

    const targetLookup = new Map(getAllRateTargetEntries().map(t => [t.key, t]));
    const srcTarget = targetLookup.get(sourceKey) || targetLookup.get(`PRIMARY::${sourceKey}`);
    if (!srcTarget?.channexId) {
        return customAlert("Error", `Source "${sourceKey}" is not mapped to a Distribution Room Type.`);
    }

    const allPlans = window.channexRatePlans || [];
    const sourcePlans = allPlans.filter(p => (p.attributes?.room_type_id || p.relationships?.room_type?.data?.id) === srcTarget.channexId);

    if (sourcePlans.length === 0) {
        return customAlert("No Plans", `No primary rate plans found under "${srcTarget.label}".`);
    }

    const resolvedTargets = targetKeys.map(k => targetLookup.get(k) || targetLookup.get(`PRIMARY::${k}`)).filter(Boolean);
    const unmappedTargets = resolvedTargets.filter(t => !t.channexId);

    if (unmappedTargets.length > 0) {
        return customAlert("Target Not Mapped", `Cannot create rate plans. The following categories are not yet paired to a Distribution Room Type:\n• ${unmappedTargets.map(u => u.label).join('\n• ')}`);
    }

    try {
        const totalOps = resolvedTargets.length * sourcePlans.length;
        customAlert("Cloning...", `Checking & creating up to ${totalOps} rate plan(s)...`);
        let createdCount = 0;
        let skippedCount = 0;

        for (const tgt of resolvedTargets) {
            const existingMapped = (window.channexRateMap || []).filter(r =>
                r.channexRoomId
                    ? r.channexRoomId === tgt.channexId
                    : (!tgt.isGhost && normalizeCatName(r.pmsCategory) === normalizeCatName(tgt.pmsCategory))
            );
            const existingChannexPlans = (window.channexRatePlans || []).filter(
                p => (p.attributes?.room_type_id || p.relationships?.room_type?.data?.id) === tgt.channexId
            );

            for (const sp of sourcePlans) {
                const spTitle = sp.attributes?.title || sp.id;
                const spDetected = detectRatePlanClassification(spTitle, sp);
                const spMap = (window.channexRateMap || []).find(r => r.ratePlanId === sp.id) || spDetected;

                let newTitle = spTitle;
                const escSource = srcTarget.titleLabel.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
                if (new RegExp(escSource, 'i').test(newTitle)) {
                    newTitle = newTitle.replace(new RegExp(escSource, 'gi'), tgt.titleLabel);
                } else {
                    newTitle = `${newTitle} ${tgt.titleLabel}`;
                }

                newTitle = newTitle.replace(/\s+Rate\b/gi, '').trim();

                const tgtChan = spMap.channel || 'DEF';
                const tgtChanId = spMap.channelId || '';
                const tgtPol = spMap.policy || 'non-ref';

                const alreadyExists =
                    existingMapped.some(r =>
                        (r.channel || 'DEF') === tgtChan &&
                        (r.channelId || '') === tgtChanId &&
                        (r.policy || 'non-ref') === tgtPol
                    ) ||
                    existingChannexPlans.some(p =>
                        (p.attributes?.title || '').trim().toLowerCase() === newTitle.toLowerCase()
                    );

                if (alreadyExists) {
                    skippedCount++;
                    continue;
                }

                const sourcePolicyId = sp.attributes?.cancellation_policy_id || sp.relationships?.cancellation_policy?.data?.id;
                const matchedPolicyId = sourcePolicyId || await resolveChannexPolicyId(spMap.policy || 'non-ref', propId, apiKey);
                const sourceSellMode = sp.attributes?.sell_mode || 'per_room';

                const res = await ChannexClient.createRatePlan(propId, {
                    title: newTitle,
                    room_type_id: tgt.channexId,
                    currency: currency,
                    sell_mode: sourceSellMode,
                    meal_type: sp.attributes?.meal_type || 'none',
                    ...(matchedPolicyId ? { cancellation_policy_id: matchedPolicyId } : {}),
                    options: sp.attributes?.options || [{ occupancy: 1, is_primary: true, rate: 0 }]
                }, apiKey);

                if (res?.data) {
                    window.channexRatePlans.push(res.data);
                    window.channexRateMap = window.channexRateMap || [];
                    window.channexRateMap.push({
                        ratePlanId: res.data.id,
                        pmsCategory: tgt.pmsCategory,
                        catId: tgt.catId,
                        channexRoomId: tgt.channexId,
                        ratePlanTitle: newTitle,
                        channel: spMap.channel || 'DEF',
                        channelId: spMap.channelId || null,
                        connectionTitle: spMap.connectionTitle || null,
                        policy: spMap.policy || 'non-ref',
                        rateType: spMap.rateType || spMap.policy || 'non-ref',
                        isEvent: !!spMap.isEvent,
                        isGhost: !!tgt.isGhost
                    });

                    createdCount++;
                }
            }
        }

        if (typeof window.savePropertyToDatabase === 'function') {
            await window.savePropertyToDatabase(false);
        }

        closeCreateRatePlanModal();
        renderStep3UnifiedMapping();
        customAlert("Success", `Cloned ${createdCount} missing rate plan(s) from "${srcTarget.label}"${skippedCount ? ` (${skippedCount} existing skipped)` : ''}.`);
    } catch (err) {
        console.error("[Clone Rate Plans Error]:", err);
        customAlert("Cloning Failed", err.message);
    }
}

export async function executeBatchCreateRatePlans() {
    const targetKeys = Array.from(document.querySelectorAll('.crp-cat-chk:checked')).map(c => c.value);
    if (targetKeys.length === 0) return customAlert("Input Required", "Select at least one target room.");

    const chkIndices = Array.from(document.querySelectorAll('.crp-batch-tpl-chk:checked')).map(c => parseInt(c.dataset.idx, 10));
    if (chkIndices.length === 0) return customAlert("Input Required", "Select at least one rate plan template to create.");

    const apiKey = document.getElementById('chan-api-key')?.value.trim() || window.channexConfig?.apiKey;
    const propId = document.getElementById('chan-prop-id')?.value.trim() || window.channexConfig?.propId;
    const currency = document.getElementById('prop-currency')?.value || window.currentPropertyConfig?.currency || 'THB';

    if (!apiKey || !propId) {
        return customAlert("Credentials Required", "Enter both Distribution API Key and Property ID.");
    }

    const defs = (window.roomDefinitions || []).filter(r => !r.inactive);
    const targetLookup = new Map(getAllRateTargetEntries().map(t => [t.key, t]));
    const resolvedTargets = targetKeys.map(k => targetLookup.get(k) || targetLookup.get(`PRIMARY::${k}`)).filter(Boolean);
    const unmappedTargets = resolvedTargets.filter(t => !t.channexId);

    if (unmappedTargets.length > 0) {
        return customAlert("Target Not Mapped", `Cannot create rate plans. The following categories are not yet paired to a Distribution Room Type:\n• ${unmappedTargets.map(u => u.label).join('\n• ')}\n\nUse the 'Room Types' tab to publish them first.`);
    }

    const templates = window.currentBatchTemplates || getDynamicBatchRateTemplates();
    const selectedTemplates = chkIndices.map(i => templates[i]);
    const totalOps = resolvedTargets.length * selectedTemplates.length;

    try {
        customAlert("Pushing Suite...", `Checking & pushing up to ${totalOps} rate plan(s) across ${resolvedTargets.length} room(s)...`);
        let createdCount = 0;
        let skippedCount = 0;

        for (const tgt of resolvedTargets) {
            const sameCat = defs.filter(r => normalizeCatName(r.category) === normalizeCatName(tgt.pmsCategory));
            const isDorm = sameCat.some(r => r.rule !== 'private');
            const existingMapped = (window.channexRateMap || []).filter(r =>
                r.channexRoomId
                    ? r.channexRoomId === tgt.channexId
                    : (!tgt.isGhost && normalizeCatName(r.pmsCategory) === normalizeCatName(tgt.pmsCategory))
            );
            const existingChannexPlans = (window.channexRatePlans || []).filter(
                p => (p.attributes?.room_type_id || p.relationships?.room_type?.data?.id) === tgt.channexId
            );

            for (const tpl of selectedTemplates) {
                const finalTitle = tpl.titleTpl.replace(/{CAT}/g, tgt.titleLabel).trim();
                const tplChan = tpl.channel || 'DEF';
                const tplChanId = tpl.channelId || '';
                const tplPol = tpl.policy || 'non-ref';

                const alreadyExists =
                    existingMapped.some(r =>
                        (r.channel || 'DEF') === tplChan &&
                        (r.channelId || '') === tplChanId &&
                        (r.policy || 'non-ref') === tplPol
                    ) ||
                    existingChannexPlans.some(p =>
                        (p.attributes?.title || '').trim().toLowerCase() === finalTitle.toLowerCase()
                    );

                if (alreadyExists) {
                    skippedCount++;
                    continue;
                }

                const matchedPolicyId = await resolveChannexPolicyId(tpl.policy, propId, apiKey);

                const res = await ChannexClient.createRatePlan(propId, {
                    title: finalTitle,
                    room_type_id: tgt.channexId,
                    currency: currency,
                    sell_mode: isDorm ? 'per_person' : 'per_room',
                    meal_type: 'none',
                    ...(matchedPolicyId ? { cancellation_policy_id: matchedPolicyId } : {}),
                    options: [{ occupancy: 1, is_primary: true, rate: 0 }]
                }, apiKey);

                if (res?.data) {
                    window.channexRatePlans = window.channexRatePlans || [];
                    window.channexRatePlans.push(res.data);

                    window.channexRateMap = window.channexRateMap || [];
                    window.channexRateMap.push({
                        ratePlanId: res.data.id,
                        pmsCategory: tgt.pmsCategory,
                        catId: tgt.catId,
                        channexRoomId: tgt.channexId,
                        ratePlanTitle: finalTitle,
                        channel: tpl.channel,
                        channelId: tpl.channelId || null,
                        connectionTitle: tpl.connectionTitle || null,
                        policy: tpl.policy,
                        rateType: tpl.policy,
                        isEvent: tpl.isEvent,
                        isGhost: !!tgt.isGhost
                    });

                    createdCount++;
                }
            }
        }

        if (typeof window.savePropertyToDatabase === 'function') {
            await window.savePropertyToDatabase(false);
        }

        closeCreateRatePlanModal();
        renderStep3UnifiedMapping();
        customAlert("Success", `Created ${createdCount} missing rate plan(s)${skippedCount ? ` (${skippedCount} existing skipped)` : ''}.`);
    } catch (err) {
        console.error("[Batch Create Rate Plans Error]:", err);
        customAlert("Creation Failed", err.message);
    }
}

window.crpCustomChannel = 'DEF';
window.crpCustomChannelId = null;
window.crpCustomConnectionTitle = null;
window.crpCustomPolicy = 'non-ref';

export function renderOptionCChannelPills() {
    const container = document.getElementById('crp-channel-pills');
    if (!container) return;

    const byCode = getConnectedChannelsByCode();
    const configuredCodes = (window.pricingRules?.channelRules || []).map(r => r.code);

    const primaryPills = [
        { val: 'DEF', label: 'DEF' },
        { val: 'WEB', label: 'WEB' }
    ];
    const seenPrimaryCodes = new Set(['DEF', 'WEB']);

    byCode.forEach((conns, code) => {
        seenPrimaryCodes.add(code);
        if (conns.length > 1) {
            conns.forEach(c => primaryPills.push({ val: `${code}::${c.id}`, label: `${code} (${c.title})` }));
        } else if (conns.length === 1) {
            primaryPills.push({ val: `${code}::${conns[0].id}`, label: code });
        }
    });

    [...configuredCodes, 'BDC', 'HWL', 'EXP'].forEach(code => {
        if (code && !seenPrimaryCodes.has(code)) {
            seenPrimaryCodes.add(code);
            primaryPills.push({ val: code, label: code });
        }
    });

    const activeVal = window.crpCustomChannelId
        ? `${window.crpCustomChannel}::${window.crpCustomChannelId}`
        : (window.crpCustomChannel || 'DEF');

    let html = primaryPills.map(p => {
        const isSel = (activeVal === p.val);
        return `
            <button type="button" onclick="window.setOptionCChannel('${p.val}')" class="crp-c-chan-btn px-2 py-0.5 rounded text-[9px] font-black uppercase cursor-pointer border ${
                isSel ? 'border-indigo-600 bg-indigo-600 text-white shadow-xs' : 'border-slate-300 bg-slate-50 hover:bg-slate-100 text-slate-700'
            }" data-val="${p.val}">${p.label}</button>
        `;
    }).join('');

    const otherOtas = CANONICAL_OTA_LIST.filter(ch => !seenPrimaryCodes.has(ch.code));
    const isOtherSelected = !primaryPills.some(p => p.val === activeVal);

    html += `
        <select id="crp-channel-dropdown" onchange="window.setOptionCChannel(this.value)" class="table-input font-bold text-[10px] !w-32 ml-1 ${
            isOtherSelected ? 'border-indigo-600 bg-indigo-50 text-indigo-700' : ''
        }">
            <option value="">+ More OTAs (${otherOtas.length})</option>
            ${otherOtas.map(ch => `
                <option value="${ch.code}" ${activeVal === ch.code ? 'selected' : ''}>${ch.code} - ${ch.name}</option>
            `).join('')}
        </select>
    `;

    container.innerHTML = html;
    updateOptionCPreview();
}

export function setOptionCChannel(rawVal) {
    if (!rawVal) return;
    if (rawVal.includes('::')) {
        const [code, connId] = rawVal.split('::');
        const conn = (getConnectedChannelsByCode().get(code) || []).find(c => c.id === connId);
        window.crpCustomChannel = code;
        window.crpCustomChannelId = connId;
        window.crpCustomConnectionTitle = conn?.title || null;
    } else {
        window.crpCustomChannel = rawVal;
        window.crpCustomChannelId = null;
        window.crpCustomConnectionTitle = null;
    }

    document.querySelectorAll('.crp-c-chan-btn').forEach(btn => {
        const isSel = btn.dataset.val === rawVal;
        btn.className = `crp-c-chan-btn px-2 py-0.5 rounded text-[9px] font-black uppercase cursor-pointer border ${
            isSel ? 'border-indigo-600 bg-indigo-600 text-white shadow-xs' : 'border-slate-300 bg-slate-50 hover:bg-slate-100 text-slate-700'
        }`;
    });

    const dd = document.getElementById('crp-channel-dropdown');
    if (dd) {
        dd.value = rawVal;
        const isOther = Array.from(dd.options).some(o => o.value === rawVal && o.value !== "");
        dd.className = `table-input font-bold text-[10px] !w-32 ml-1 ${isOther ? 'border-indigo-600 bg-indigo-50 text-indigo-700' : ''}`;
    }

    updateOptionCPreview();
}

export function setOptionCPolicy(pol) {
    window.crpCustomPolicy = pol;
    document.querySelectorAll('.crp-c-pol-btn').forEach(btn => {
        const isSel = btn.dataset.val === pol;
        btn.className = `crp-c-pol-btn px-2 py-0.5 rounded text-[9px] font-black uppercase cursor-pointer border ${
            isSel ? 'border-emerald-600 bg-emerald-600 text-white shadow-xs' : 'border-slate-300 bg-slate-50 hover:bg-slate-100 text-slate-700'
        }`;
    });
    updateOptionCPreview();
}

export function getOptionCChannelPrefix(chan) {
    return (chan === 'DEF' || !chan) ? '' : `[${chan}]`;
}

export function getOptionCPolicyLabel(pol) {
    switch (pol) {
        case 'ref': return 'Refundable';
        case 'event-non-ref': return 'Event Non-Refundable';
        case 'event-ref': return 'Event Refundable';
        default: return 'Non-Refundable';
    }
}

export function updateOptionCPreview() {
    const previewEl = document.getElementById('crp-custom-preview-text');
    if (!previewEl) return;

    const chan = window.crpCustomChannel || 'DEF';
    const pol = window.crpCustomPolicy || 'non-ref';
    const customSuffix = document.getElementById('crp-custom-name')?.value.trim() || '';

    const prefix = getOptionCChannelPrefix(chan);
    const policyLabel = getOptionCPolicyLabel(pol);

    const parts = [prefix, policyLabel, customSuffix].filter(Boolean);
    previewEl.innerText = `${parts.join(' ')} [Room]`;
}

export async function executeCreateAndPushRatePlan() {
    const targetKeys = Array.from(document.querySelectorAll('.crp-cat-chk:checked')).map(c => c.value);
    if (targetKeys.length === 0) return customAlert("Input Required", "Select at least one target room.");

    const apiKey = document.getElementById('chan-api-key')?.value.trim() || window.channexConfig?.apiKey;
    const propId = document.getElementById('chan-prop-id')?.value.trim() || window.channexConfig?.propId;
    const currency = document.getElementById('prop-currency')?.value || window.currentPropertyConfig?.currency || 'THB';

    if (!apiKey || !propId) {
        return customAlert("Credentials Required", "Enter both Distribution API Key and Property ID before creating rate plans.");
    }

    const defs = (window.roomDefinitions || []).filter(r => !r.inactive);
    const targetLookup = new Map(getAllRateTargetEntries().map(t => [t.key, t]));
    const resolvedTargets = targetKeys.map(k => targetLookup.get(k) || targetLookup.get(`PRIMARY::${k}`)).filter(Boolean);
    const unmapped = resolvedTargets.filter(t => !t.channexId);

    if (unmapped.length > 0) {
        return customAlert("Mapping Required", `Cannot create rate plans. The following categories are not yet paired to a Distribution Room Type:\n• ${unmapped.map(u => u.label).join('\n• ')}\n\nUse the 'Room Types' tab to create them first.`);
    }

    const channel = window.crpCustomChannel || 'DEF';
    const channelId = window.crpCustomChannelId || null;
    const connectionTitle = window.crpCustomConnectionTitle || null;
    const policy = window.crpCustomPolicy || 'non-ref';
    const customSuffix = document.getElementById('crp-custom-name')?.value.trim() || '';

    const prefix = getOptionCChannelPrefix(channel);
    const policyLabel = getOptionCPolicyLabel(policy);
    const matchedPolicyId = await resolveChannexPolicyId(policy, propId, apiKey);

    try {
        customAlert("Creating Rate Plans...", `Creating ${resolvedTargets.length} rate plan(s)...`);
        let createdCount = 0;

        for (const tgt of resolvedTargets) {
            const sameCat = defs.filter(r => normalizeCatName(r.category) === normalizeCatName(tgt.pmsCategory));
            const finalTitle = [prefix, policyLabel, customSuffix, tgt.titleLabel].filter(Boolean).join(' ').trim();
            const isDorm = sameCat.some(r => r.rule !== 'private');

            const res = await ChannexClient.createRatePlan(propId, {
                title: finalTitle,
                room_type_id: tgt.channexId,
                currency: currency,
                sell_mode: isDorm ? 'per_person' : 'per_room',
                meal_type: 'none',
                ...(matchedPolicyId ? { cancellation_policy_id: matchedPolicyId } : {}),
                options: [{ occupancy: 1, is_primary: true, rate: 0 }]
            }, apiKey);

            if (res?.data) {
                window.channexRatePlans = window.channexRatePlans || [];
                window.channexRatePlans.push(res.data);

                window.channexRateMap = window.channexRateMap || [];
                window.channexRateMap.push({
                    ratePlanId: res.data.id,
                    pmsCategory: tgt.pmsCategory,
                    catId: tgt.catId,
                    channexRoomId: tgt.channexId,
                    ratePlanTitle: finalTitle,
                    channel: channel,
                    channelId: channelId,
                    connectionTitle: connectionTitle,
                    policy: policy,
                    rateType: policy,
                    isEvent: policy.startsWith('event'),
                    isGhost: !!tgt.isGhost
                });

                createdCount++;
            }
        }

        if (typeof window.savePropertyToDatabase === 'function') {
            await window.savePropertyToDatabase(false);
        }

        closeCreateRatePlanModal();
        renderStep3UnifiedMapping();
        customAlert("Success", `Created and mapped ${createdCount} rate plan(s).`);
    } catch (err) {
        console.error("[Create Rate Plan Error]:", err);
        customAlert("Creation Failed", err.message);
    }
}

export function updateRatePlanClassification(ratePlanId, pmsCategory, channexRoomId, ratePlanTitle, field, value, selectEl = null) {
    window.channexRateMap = window.channexRateMap || [];
    let mapping = window.channexRateMap.find(r => r.ratePlanId === ratePlanId);

    if (value === 'ignore') {
        const idx = window.channexRateMap.findIndex(r => r.ratePlanId === ratePlanId);
        if (idx > -1) window.channexRateMap.splice(idx, 1);
    } else {
        if (!mapping) {
            mapping = {
                ratePlanId,
                pmsCategory,
                channexRoomId,
                ratePlanTitle,
                channel: 'DEF',
                channelId: null,
                connectionTitle: null,
                policy: 'non-ref',
                rateType: 'non-ref',
                isEvent: false
            };
            window.channexRateMap.push(mapping);
        }

        if (field === 'channel') {
            if (value.includes('::')) {
                const [code, connId] = value.split('::');
                const conn = (getConnectedChannelsByCode().get(code) || []).find(c => c.id === connId);
                mapping.channel = code;
                mapping.channelId = connId;
                mapping.connectionTitle = conn?.title || null;
            } else {
                mapping.channel = value;
                mapping.channelId = null;
                mapping.connectionTitle = null;
            }
        } else {
            mapping[field] = value;
        }

        if (field === 'policy') {
            mapping.rateType = value;
            mapping.isEvent = value.startsWith('event');
            mapping.product = mapping.isEvent ? 'evt' : 'std';
        }
    }

    if (selectEl) {
        const tr = selectEl.closest('tr');
        if (tr) {
            const badge = tr.querySelector('.rate-plan-badge');
            const isEvent = mapping?.policy?.startsWith('event');
            const isFlex = mapping?.policy === 'ref' || mapping?.policy === 'event-ref';

            if (badge) {
                badge.innerText = isEvent ? 'EVENT' : 'STD';
                badge.className = `rate-plan-badge ${isEvent ? 'setup-badge-event' : 'setup-badge-std'}`;
            }

            if (field === 'policy') {
                selectEl.className = `table-input font-bold text-xs cursor-pointer ${
                    isEvent ? 'border-pink-400 text-pink-700 bg-pink-50/20' : (isFlex ? 'border-emerald-400 text-emerald-700 bg-emerald-50/20' : '')
                }`;
            }
        }
    }
}

if (typeof window !== 'undefined') {
    window.fetchChannexData = fetchChannexData;
    window.openChannexMappingIframe = openChannexMappingIframe;
    window.closeChannexMappingIframe = closeChannexMappingIframe;
    window.deleteChannexRoomTypeById = deleteChannexRoomTypeById;
    window.deleteChannexRatePlanById = deleteChannexRatePlanById;
    window.toggleChannexCleanupDrawer = toggleChannexCleanupDrawer;
    window.createDerivedLosPlansForAllRooms = createDerivedLosPlansForAllRooms;
    window.updateDerivedLosPlan = updateDerivedLosPlan;
    window.setStep3RateView = setStep3RateView;
    window.toggleStep3CategoryRates = toggleStep3CategoryRates;
    window.renderStep3UnifiedMapping = renderStep3UnifiedMapping;
    window.updateRoomTypeMapping = updateRoomTypeMapping;
    window.addGhostRoomMapping = addGhostRoomMapping;
    window.removeGhostRoomMapping = removeGhostRoomMapping;
    window.updateRatePlanClassification = updateRatePlanClassification;
    window.switchCreateModalTab = switchCreateModalTab;
    window.toggleGhostRoomMode = toggleGhostRoomMode;
    window.openCreateRatePlanModal = openCreateRatePlanModal;
    window.closeCreateRatePlanModal = closeCreateRatePlanModal;
    window.toggleAllTargetRoomTypes = toggleAllTargetRoomTypes;
    window.toggleAllTargetRooms = toggleAllTargetRooms;
    window.toggleBatchPresetPlans = toggleBatchPresetPlans;
    window.executeCreateAndPushRoomTypes = executeCreateAndPushRoomTypes;
    window.executeCloneRatePlans = executeCloneRatePlans;
    window.executeBatchCreateRatePlans = executeBatchCreateRatePlans;
    window.executeCreateAndPushRatePlan = executeCreateAndPushRatePlan;
    window.setOptionCChannel = setOptionCChannel;
    window.setOptionCPolicy = setOptionCPolicy;
    window.updateOptionCPreview = updateOptionCPreview;
}

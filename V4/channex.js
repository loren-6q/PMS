// ==========================================================================
// channex.js - Certified Official Channex Transmission & Outbox Engine
// Wild & Wandering Property Management System
//
// ARCHITECTURE CONTRACT & CHANNEX CERTIFICATION COMPLIANCE:
// - Single Source of Truth for ALL Channex API endpoints, pagination & schemas
// - Paced Outbox Rate Limiter (strictly <= 18 ARI calls/min)
// - Exponential backoff for 429 (Retry-After) and 5xx responses
// - Contiguous Date Range Compressor (single 'date' vs 'date_from'/'date_to')
// - Real-time PMS inventory deduction (calculates net physical availability)
// - Discrete Dispatchers: isolated Rate, Restriction, or Availability updates
// - Test 1: Full Sync (Exactly 2 API calls for 500 days)
// - Tests 2-8: Isolated price, min stay, stop sell, and CTA/CTD updates
// - Tests 9-10: Real-time PMS booking inventory sync (triggerAutoSync)
// - Test 11: Booking Revision Acknowledgement (POST /booking_revisions/{id}/ack)
// ==========================================================================

import { isOccupyingBooking } from './core/occupancy.js';
import { parseYMD, getLocalYMD, getTodayYMD } from './core/dates.js';
import { toCanonicalPropId, resolveRoomCategory, resolveHotelRoom, normalizeCatKey } from './core/properties.js';
import { isEventRatePlan, registerDynamicChannels } from './core/channels.js';
import { customAlert } from './core/ui-dialogs.js';

const CHANNEX_STAGING_HOST = "staging.channex.io";
const CHANNEX_PRODUCTION_HOST = "app.channex.io";

// --------------------------------------------------------------------------
// 1. RATE-LIMITED HTTP CLIENT WITH EXPONENTIAL BACKOFF (TEST 12)
// --------------------------------------------------------------------------

export class ChannexRateLimiter {
    constructor(maxPerMinute = 18) {
        this.maxPerMinute = maxPerMinute;
        this.tokens = maxPerMinute;
        this.queue = [];
        this.lastRefill = Date.now();
        this.isDraining = false;
        setInterval(() => this.refill(), 3000);
    }

    refill() {
        const now = Date.now();
        const elapsed = now - this.lastRefill;
        const addTokens = (elapsed / 60000) * this.maxPerMinute;
        this.tokens = Math.min(this.maxPerMinute, this.tokens + addTokens);
        this.lastRefill = now;
        this.drain();
    }

    enqueue(task) {
        return new Promise((resolve, reject) => {
            this.queue.push({ task, resolve, reject });
            this.drain();
        });
    }

    async drain() {
        if (this.isDraining) return;
        this.isDraining = true;

        while (this.queue.length > 0 && this.tokens >= 1) {
            this.tokens -= 1;
            const { task, resolve, reject } = this.queue.shift();
            task().then(resolve).catch(reject);
        }

        this.isDraining = false;
    }
}

export const limiter = new ChannexRateLimiter(18);

export const ChannexClient = {
    getHost(isStaging = false) {
        return isStaging ? CHANNEX_STAGING_HOST : CHANNEX_PRODUCTION_HOST;
    },

    getBaseUrl(isStaging = false) {
        return `https://${this.getHost(isStaging)}/api/v1`;
    },

    async request(endpoint, options = {}, apiKey, isStaging = undefined, retries = 4, backoffMs = 1000) {
        const key = apiKey || window.channexConfig?.apiKey || localStorage.getItem('cm_master_channex_api_key');
        if (!key) throw new Error("Distribution API key is required.");

        const staging = typeof isStaging === 'boolean'
            ? isStaging
            : !!(window.channexConfig?.isStaging || window.channexConfig?.env === 'staging');
        const url = `${this.getBaseUrl(staging)}${endpoint}`;
        const headers = {
            "user-api-key": key,
            "Content-Type": "application/json",
            ...(options.headers || {})
        };

        const executeCall = async () => {
            try {
                const response = await fetch(url, { ...options, headers });

                // Rate limited (429) -> Honor Retry-After header
                if (response.status === 429) {
                    const retryHeader = response.headers.get("Retry-After");
                    const wait = retryHeader ? parseInt(retryHeader, 10) * 1000 : backoffMs;
                    console.warn(`[Channex Rate Limit 429] Waiting ${wait}ms before retrying ${endpoint}...`);
                    await new Promise(r => setTimeout(r, wait));
                    return ChannexClient.request(endpoint, options, key, staging, retries - 1, backoffMs * 2);
                }

                // 5xx Server Error -> Exponential backoff
                if (response.status >= 500 && retries > 0) {
                    console.warn(`[Channex Server Error ${response.status}] Retrying in ${backoffMs}ms...`);
                    await new Promise(r => setTimeout(r, backoffMs));
                    return ChannexClient.request(endpoint, options, key, staging, retries - 1, backoffMs * 2);
                }

                const json = await response.json().catch(() => ({}));
                if (!response.ok) {
                    const errTitle = json?.errors?.title || json?.message || response.statusText;
                    const errDetails = json?.errors?.details ? ` — ${JSON.stringify(json.errors.details)}` : '';
                    throw new Error(`Channel Sync Error (${response.status}): ${errTitle}${errDetails}`);
                }
                return json;
            } catch (err) {
                if (retries > 0 && !err.message.includes("401") && !err.message.includes("403")) {
                    await new Promise(r => setTimeout(r, backoffMs));
                    return ChannexClient.request(endpoint, options, key, staging, retries - 1, backoffMs * 2);
                }
                throw err;
            }
        };

        return limiter.enqueue(executeCall);
    },

    // --- PAGINATED COLLECTION FETCHER (ALL PAGES) ---
    async requestAll(endpoint, options = {}, apiKey, isStaging = undefined, limit = 100) {
        let page = 1;
        const allItems = [];
        while (page <= 25) {
            const sep = endpoint.includes('?') ? '&' : '?';
            const pagedEndpoint = `${endpoint}${sep}pagination[page]=${page}&pagination[limit]=${limit}`;
            const json = await this.request(pagedEndpoint, options, apiKey, isStaging);
            const items = Array.isArray(json?.data) ? json.data : [];
            allItems.push(...items);

            const total = Number(json?.meta?.total);
            if (Number.isFinite(total) && total > 0) {
                if (allItems.length >= total || items.length === 0) break;
            } else if (items.length < limit) {
                break;
            }
            page++;
        }
        return allItems;
    },

    // --- PROPERTY INVENTORY & SETUP DATA FETCHERS ---
    async fetchPropertySetupData(propId, apiKey, isStaging = undefined) {
        if (!propId) throw new Error("Property ID is required.");

        const rooms = await this.requestAll(`/room_types?filter[property_id]=${propId}`, {}, apiKey, isStaging);
        const allPlans = await this.requestAll(`/rate_plans?filter[property_id]=${propId}`, {}, apiKey, isStaging);

        let policies = [];
        try {
            policies = await this.requestAll(`/cancellation_policies?filter[property_id]=${propId}`, {}, apiKey, isStaging);
        } catch (err) {
            console.warn("[Channex] Could not fetch cancellation policies:", err);
        }

        let channels = [];
        try {
            channels = await this.requestAll(`/channels?filter[property_id]=${propId}`, {}, apiKey, isStaging);
        } catch (err) {
            console.warn("[Channex] Could not fetch connected channels:", err);
        }

        try {
            const catalogRes = await this.request('/channels/list', { method: 'GET' }, apiKey, isStaging);
            const catalogList = Array.isArray(catalogRes?.data) ? catalogRes.data : [];
            if (catalogList.length > 0) registerDynamicChannels(catalogList);
        } catch (err) {
            console.warn("[Channex] Could not fetch full channel catalog:", err);
        }

        const propPlans = allPlans.filter(p => {
            const attr = p.attributes || {};
            const rel = p.relationships || {};
            const planPropId = attr.property_id || rel.property?.data?.id;
            if (planPropId && planPropId !== propId) return false;
            const hasChannel = !!(rel.channel?.data?.id || attr.channel_id);
            return !hasChannel && !attr.ui_read_only;
        });

        // Primary base plans only (excludes derived LOS plans so the main matrix stays clean)
        const isPlanDerived = (p) => {
            const attr = p.attributes || {};
            const rel = p.relationships || {};
            const hasParent = !!(rel.parent_rate_plan?.data?.id || attr.parent_rate_plan_id);
            const isDerivedMode = attr.rate_mode === 'derived' || attr.rate_mode === 'cascade';
            return hasParent || !!attr.is_derived || isDerivedMode;
        };

        const ratePlans = propPlans.filter(p => !isPlanDerived(p));

        // Derived plans (e.g. Weekly / Monthly LOS plans) managed separately
        const derivedRatePlans = propPlans.filter(p => isPlanDerived(p));

        return { rooms, ratePlans, derivedRatePlans, policies, channels };
    },

    async fetchCancellationPolicies(propId, apiKey, isStaging = undefined) {
        if (!propId) throw new Error("Property ID is required.");
        return this.requestAll(`/cancellation_policies?filter[property_id]=${propId}`, {}, apiKey, isStaging);
    },

    async createRoomType(propId, roomTypeFields, apiKey, isStaging = undefined) {
        if (!propId) throw new Error("Property ID is required.");
        return this.request('/room_types', {
            method: 'POST',
            body: JSON.stringify({
                room_type: {
                    property_id: propId,
                    ...roomTypeFields
                }
            })
        }, apiKey, isStaging);
    },

    async createRatePlan(propId, ratePlanFields, apiKey, isStaging = undefined) {
        if (!propId) throw new Error("Property ID is required.");
        return this.request('/rate_plans', {
            method: 'POST',
            body: JSON.stringify({
                rate_plan: {
                    property_id: propId,
                    ...ratePlanFields
                }
            })
        }, apiKey, isStaging);
    },

    async updateRatePlan(ratePlanId, ratePlanFields, apiKey, isStaging = undefined) {
        if (!ratePlanId) throw new Error("Rate Plan ID is required.");
        return this.request(`/rate_plans/${ratePlanId}`, {
            method: 'PUT',
            body: JSON.stringify({
                rate_plan: ratePlanFields
            })
        }, apiKey, isStaging);
    },

    async deleteRoomType(roomTypeId, apiKey, isStaging = undefined) {
        if (!roomTypeId) throw new Error("Room Type ID is required.");
        return this.request(`/room_types/${roomTypeId}`, {
            method: 'DELETE'
        }, apiKey, isStaging);
    },

    async deleteRatePlan(ratePlanId, apiKey, isStaging = undefined) {
        if (!ratePlanId) throw new Error("Rate Plan ID is required.");
        return this.request(`/rate_plans/${ratePlanId}`, {
            method: 'DELETE'
        }, apiKey, isStaging);
    },

    async getEmbeddedChannelMappingUrl(propId, apiKey, redirectPath = '/channels', headless = true, isStaging = undefined) {
        if (!propId) throw new Error("Property ID is required.");
        const res = await this.request('/auth/one_time_token', {
            method: 'POST',
            body: JSON.stringify({
                one_time_token: {
                    property_id: propId
                }
            })
        }, apiKey, isStaging);
        const token = res?.data?.attributes?.token || res?.data?.token || res?.token;
        if (!token) throw new Error("Could not obtain Channel Mapping one-time session token.");
        const host = this.getHost(
            typeof isStaging === 'boolean'
                ? isStaging
                : !!(window.channexConfig?.isStaging || window.channexConfig?.env === 'staging')
        );
        const modeParam = headless ? '&app_mode=headless' : '';
        return `https://${host}/auth/exchange?oauth_session_key=${encodeURIComponent(token)}${modeParam}&redirect_to=${encodeURIComponent(redirectPath)}&property_id=${encodeURIComponent(propId)}`;
    },

    async createRatePlan(propId, ratePlanFields, apiKey, isStaging = undefined) {
        if (!propId) throw new Error("Property ID is required.");
        return this.request('/rate_plans', {
            method: 'POST',
            body: JSON.stringify({
                rate_plan: {
                    property_id: propId,
                    ...ratePlanFields
                }
            })
        }, apiKey, isStaging);
    },

    // --- REVISION ACKNOWLEDGEMENT (TEST 11) ---
    async acknowledgeRevision(revisionId, apiKey, isStaging = undefined) {
        if (!revisionId) throw new Error("Revision ID is required.");
        return this.request(`/booking_revisions/${revisionId}/ack`, {
            method: "POST",
            body: JSON.stringify({})
        }, apiKey, isStaging);
    },

    // --- FULL DATA SYNC (TEST 1: EXACTLY 2 API CALLS FOR 500 DAYS) ---
    async executeFullSync(propId, apiKey, availValues, restrValues, isStaging = undefined) {
        let availabilityTaskId = null;
        let restrictionsTaskId = null;

        // Call 1 of 2: 500 days of Availability (All Rooms)
        if (availValues && availValues.length > 0) {
            const availRes = await this.request("/availability", {
                method: "POST",
                body: JSON.stringify({ values: availValues })
            }, apiKey, isStaging);
            availabilityTaskId = availRes.data?.[0]?.id || availRes.data?.id || null;
        }

        // Call 2 of 2: 500 days of Rates & Restrictions (All Rate Plans)
        if (restrValues && restrValues.length > 0) {
            const restrRes = await this.request("/restrictions", {
                method: "POST",
                body: JSON.stringify({ values: restrValues })
            }, apiKey, isStaging);
            restrictionsTaskId = restrRes.data?.[0]?.id || restrRes.data?.id || null;
        }

        return { availabilityTaskId, restrictionsTaskId };
    }
};

// --------------------------------------------------------------------------
// 2. CONTIGUOUS RANGE COMPRESSION (CHANNEX BEST PRACTICES)
// --------------------------------------------------------------------------

export function compressDateEntries(entries) {
    if (!entries || entries.length === 0) return [];
    const sorted = [...entries].sort((a, b) => a.date.localeCompare(b.date));
    const compressed = [];

    let currentRange = null;

    for (let i = 0; i < sorted.length; i++) {
        const item = sorted[i];
        const { date, ...attributes } = item;
        const attrKey = JSON.stringify(attributes);

        if (!currentRange) {
            currentRange = {
                date_from: date,
                date_to: date,
                attributes,
                attrKey
            };
            continue;
        }

        const prevMs = Date.parse(currentRange.date_to);
        const curMs = Date.parse(date);
        const isContiguous = (curMs - prevMs) === 86400000;
        const isSameAttributes = currentRange.attrKey === attrKey;

        if (isContiguous && isSameAttributes) {
            currentRange.date_to = date;
        } else {
            if (currentRange.date_from === currentRange.date_to) {
                compressed.push({
                    date: currentRange.date_from,
                    ...currentRange.attributes
                });
            } else {
                compressed.push({
                    date_from: currentRange.date_from,
                    date_to: currentRange.date_to,
                    ...currentRange.attributes
                });
            }
            currentRange = {
                date_from: date,
                date_to: date,
                attributes,
                attrKey
            };
        }
    }

    if (currentRange) {
        if (currentRange.date_from === currentRange.date_to) {
            compressed.push({
                date: currentRange.date_from,
                ...currentRange.attributes
            });
        } else {
            compressed.push({
                date_from: currentRange.date_from,
                date_to: currentRange.date_to,
                ...currentRange.attributes
            });
        }
    }

    return compressed;
}

// --------------------------------------------------------------------------
// 3. PMS INVENTORY DEDUCTION (2-STEP BED + UNASSIGNED COUNTER)
// --------------------------------------------------------------------------

function matchesCategoryName(candidate, pmsCat, resolvedCat) {
    const clean = String(candidate || '').trim().toLowerCase();
    if (!clean) return false;
    const rawTarget = String(pmsCat || '').trim().toLowerCase();
    const resTarget = String(resolvedCat || '').trim().toLowerCase();
    if (clean === rawTarget || (!!resTarget && clean === resTarget)) return true;

    const normCand = normalizeCatKey(candidate);
    if (!normCand) return false;
    const normRaw = normalizeCatKey(pmsCat);
    const normRes = normalizeCatKey(resolvedCat);
    return (!!normRaw && normCand === normRaw) || (!!normRes && normCand === normRes);
}

function containsBoundedNorm(haystack, needle) {
    if (!haystack || !needle) return false;
    const escaped = needle.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    return new RegExp(`(?:^|\\s)${escaped}(?:\\s|$|s(?:\\s|$))`).test(haystack)
        || haystack.includes(` ${needle} `);
}

function matchesBookingCategory(bookingCat, pmsCat, resolvedCat) {
    if (!bookingCat) return false;
    const canonBookingCat = resolveRoomCategory(bookingCat);
    if (matchesCategoryName(bookingCat, pmsCat, resolvedCat)
        || (!!canonBookingCat && matchesCategoryName(canonBookingCat, pmsCat, resolvedCat))) {
        return true;
    }
    if (canonBookingCat) return false;
    const normB = normalizeCatKey(bookingCat);
    const normRes = normalizeCatKey(resolvedCat || pmsCat);
    const normRaw = normalizeCatKey(pmsCat);
    return (!!normRes && (containsBoundedNorm(normB, normRes) || containsBoundedNorm(normRes, normB)))
        || (!!normRaw && (containsBoundedNorm(normB, normRaw) || containsBoundedNorm(normRaw, normB)));
}

function getManualAvailOverride(overrides, pmsCat, rawCat) {
    if (!overrides || typeof overrides !== 'object') return undefined;
    const rawVal = overrides[`${pmsCat}_avail`] ?? (rawCat ? overrides[`${rawCat}_avail`] : undefined);
    if (rawVal === undefined || rawVal === null || rawVal === '') return undefined;
    const parsed = parseInt(rawVal, 10);
    return isNaN(parsed) ? undefined : Math.max(0, parsed);
}

export function getPeakCategoryCapacity(pmsCat) {
    const resolvedCat = resolveRoomCategory(pmsCat) || pmsCat;
    const activeBeds = (window.hotelRooms || []).filter(
        r => r && !r.inactive && matchesCategoryName(r.category || r.type, pmsCat, resolvedCat)
    );
    return activeBeds.length > 0 ? activeBeds.length : 1;
}

export function getNetAvailabilityForDate(pmsCat, dStr, peakCap, staffOverride = null) {
    const staffList = Array.isArray(staffOverride) ? staffOverride : (window.staff || window.bookings || []);
    const hotelRooms = (window.hotelRooms || []).filter(r => r && !r.inactive);
    const curProp = toCanonicalPropId(window.currentPropertyId || '');
    const resolvedCat = resolveRoomCategory(pmsCat) || pmsCat;

    // 1. All physical beds/rooms mapped to this category (case/punctuation-insensitive)
    const categoryBedIds = new Set(
        hotelRooms
            .filter(r => matchesCategoryName(r.category || r.type, pmsCat, resolvedCat) && r.id)
            .map(r => String(r.id).trim().toUpperCase())
    );

    const catLabel = String(resolvedCat || pmsCat || '');
    const isDorm = catLabel.toLowerCase().includes('dorm') || catLabel.toLowerCase().includes('bed');
    const pmsCatUpper = catLabel.toUpperCase().trim();
    const occupiedBedIds = new Set();
    let unassignedCount = 0;

    for (let i = 0; i < staffList.length; i++) {
        const s = staffList[i];
        if (!s || s.isMockTest) continue;
        const sProp = s.property ? toCanonicalPropId(s.property) : '';
        if (sProp && curProp && sProp !== curProp) continue;

        const cIn = s.checkIn || s.start;
        const cOut = s.checkOut || s.end;
        if (!cIn || !cOut || dStr < cIn || dStr >= cOut) continue;

        const rawSlots = (Array.isArray(s.rooms) && s.rooms.length) ? s.rooms : (s.room ? [s.room] : ['']);
        const assignedRooms = rawSlots
            .map(r => String(r || '').trim())
            .filter(Boolean);

        if (!isOccupyingBooking(s.status, assignedRooms.length > 0)) continue;

        const bookingCat = String(s.bookedType || s.category || s.roomType || '').trim();

        // Step 1: Match assigned physical rooms via canonical ID, display name, token, alias, or legacyId
        assignedRooms.forEach(rawRid => {
            const hr = resolveHotelRoom(rawRid, hotelRooms);
            if (hr) {
                const hrId = String(hr.id || '').trim().toUpperCase();
                const hrCat = hr.category || hr.type;
                if ((hrId && categoryBedIds.has(hrId)) || matchesCategoryName(hrCat, pmsCat, resolvedCat)) {
                    if (hrId) occupiedBedIds.add(hrId);
                    else unassignedCount += 1;
                }
            } else {
                const up = rawRid.toUpperCase();
                if (categoryBedIds.has(up)) {
                    occupiedBedIds.add(up);
                } else if (matchesBookingCategory(bookingCat, pmsCat, resolvedCat)) {
                    unassignedCount += 1;
                }
            }
        });

        // Step 2: Count any unassigned slots belonging to this category (never match empty bookedType)
        const unassignedSlots = Math.max(0, rawSlots.length - assignedRooms.length);
        if (unassignedSlots > 0 && matchesBookingCategory(bookingCat, pmsCat, resolvedCat)) {
            const bUpper = bookingCat.toUpperCase();
            const perBedCap = (isDorm && /\b(double|queen|king|couple|2\s*pax)\b/i.test(`${pmsCatUpper} ${bUpper}`)) ? 2 : 1;
            if (assignedRooms.length > 0) {
                unassignedCount += unassignedSlots;
            } else {
                const slotUnits = (Array.isArray(s.rooms) && s.rooms.length > 1) ? s.rooms.length : (parseInt(s.unitCount, 10) || 0);
                unassignedCount += slotUnits > 0
                    ? slotUnits
                    : (isDorm ? Math.max(1, Math.ceil((parseInt(s.pax, 10) || 1) / perBedCap)) : 1);
            }
        }
    }

    const totalBeds = categoryBedIds.size > 0 ? categoryBedIds.size : peakCap;
    return Math.max(0, totalBeds - (occupiedBedIds.size + unassignedCount));
}

// --------------------------------------------------------------------------
// 4. GRANULAR DISPATCHERS: ISOLATED RATES, RESTRICTIONS & AVAILABILITY
// --------------------------------------------------------------------------

function formatChannexRate(amount) {
    if (amount === null || amount === undefined || isNaN(amount) || amount <= 0) return null;
    const mult = Number(window.channexConfig?.rateMultiplier) || 1;
    if (mult === 100) {
        return Math.round(Number(amount) * 100);
    }
    return Number(amount).toFixed(2);
}

// --- Direct Restrictions Dispatcher (Tests 2, 3, 4, 5, 6, 7, 8) ---
export async function sendRestrictionsUpdate(valuesList, apiKey, isStaging) {
    if (!valuesList || valuesList.length === 0) return null;
    const propId = window.channexConfig?.propId;
    if (!propId) throw new Error("Distribution Property ID not configured in Setup Step 3.");

    const byPlan = {};
    valuesList.forEach(v => {
        const pid = v.rate_plan_id;
        if (!byPlan[pid]) byPlan[pid] = [];
        byPlan[pid].push({ property_id: propId, ...v });
    });

    const payloadValues = [];
    Object.values(byPlan).forEach(planItems => {
        payloadValues.push(...compressDateEntries(planItems));
    });

    const res = await ChannexClient.request("/restrictions", {
        method: "POST",
        body: JSON.stringify({ values: payloadValues })
    }, apiKey, isStaging);

    const taskId = res.data?.[0]?.id || res.data?.id || null;
    console.log(`[Channex Restrictions Dispatched]: Task ID: ${taskId}`, payloadValues);
    return taskId;
}

// --- Direct Availability Dispatcher (Tests 9, 10) ---
export async function sendAvailabilityUpdate(valuesList, apiKey, isStaging) {
    if (!valuesList || valuesList.length === 0) return null;
    const propId = window.channexConfig?.propId;
    if (!propId) throw new Error("Distribution Property ID not configured in Setup Step 3.");

    const byRoom = {};
    valuesList.forEach(v => {
        const rid = v.room_type_id;
        if (!byRoom[rid]) byRoom[rid] = [];
        byRoom[rid].push({ property_id: propId, ...v });
    });

    const payloadValues = [];
    Object.values(byRoom).forEach(roomItems => {
        payloadValues.push(...compressDateEntries(roomItems));
    });

    const res = await ChannexClient.request("/availability", {
        method: "POST",
        body: JSON.stringify({ values: payloadValues })
    }, apiKey, isStaging);

    const taskId = res.data?.[0]?.id || res.data?.id || null;
    console.log(`[Channex Availability Dispatched]: Task ID: ${taskId}`, payloadValues);
    return taskId;
}

// --------------------------------------------------------------------------
// 5. PMS REAL-TIME RESERVATION SYNC (TEST 9 & 10 HOOK)
// --------------------------------------------------------------------------

export async function triggerAutoSync(checkIn, checkOut, affectedCategories = [], optimisticRecord = null, deletedId = null, options = null) {
    const propId = window.channexConfig?.propId;
    if (!propId || !window.channexMap || window.channexMap.length === 0) {
        console.warn("[AutoSync Skipped]: No Channex property or mapping loaded.");
        return null;
    }

    let staffSnapshot = null;
    const deletedIds = new Set(
        (Array.isArray(deletedId) ? deletedId : (deletedId ? [deletedId] : [])).filter(Boolean)
    );
    const upserts = (Array.isArray(optimisticRecord) ? optimisticRecord : (optimisticRecord ? [optimisticRecord] : [])).filter(Boolean);
    if (deletedIds.size > 0 || upserts.length > 0) {
        const baseList = (window.staff || window.bookings || []).filter(s => s && !deletedIds.has(s.id));
        upserts.forEach(rec => {
            if (rec.id) {
                const idx = baseList.findIndex(s => s && s.id === rec.id);
                if (idx >= 0) baseList[idx] = rec;
                else baseList.push(rec);
            } else {
                baseList.push(rec);
            }
        });
        staffSnapshot = baseList;
    }

    const sU = parseYMD(checkIn);
    const eU = parseYMD(checkOut);
    if (!sU || !eU || isNaN(sU) || isNaN(eU)) return null;
    const todayYmd = getTodayYMD(window.currentPropertyConfig?.timezone);
    const cleanIn = String(checkIn).trim();
    const cleanOut = String(checkOut).trim();
    if (cleanOut < todayYmd || (cleanOut <= todayYmd && cleanIn !== cleanOut)) return null;
    const effectiveStartStr = cleanIn < todayYmd ? todayYmd : cleanIn;
    const effSU = parseYMD(effectiveStartStr);
    const nts = Math.max(1, Math.min(500, Math.round((eU - effSU) / 86400000)));
    const dates = [];
    for (let i = 0; i < nts; i++) {
        const dStr = new Date(effSU + (i * 86400000)).toISOString().split('T')[0];
        if (dStr >= todayYmd) dates.push(dStr);
    }
    if (dates.length === 0) return null;

    const canonAffected = affectedCategories.map(c => resolveRoomCategory(c) || c);

    const targets = window.channexMap.filter(m => {
        if (!m.channexId || !m.pmsCategory) return false;
        if (canonAffected.length === 0) return true;
        const pmsCat = resolveRoomCategory(m.pmsCategory) || m.pmsCategory;
        return canonAffected.includes(pmsCat) || affectedCategories.includes(m.pmsCategory)
            || canonAffected.some(c => matchesCategoryName(c, m.pmsCategory, pmsCat));
    });

    const rawAvail = [];
    targets.forEach(rule => {
        const rawCat = rule.pmsCategory;
        const pmsCat = resolveRoomCategory(rawCat) || rawCat;
        const peakCap = getPeakCategoryCapacity(pmsCat);
        dates.forEach(dStr => {
            const overrides = window.masterPricing?.timeline?.[dStr]?.otaOverrides;
            const otaAvail = getManualAvailOverride(overrides, pmsCat, rawCat);
            const live = getNetAvailabilityForDate(pmsCat, dStr, peakCap, staffSnapshot);
            rawAvail.push({
                room_type_id: rule.channexId,
                date: dStr,
                availability: otaAvail !== undefined ? otaAvail : live
            });
        });
    });

    if (rawAvail.length === 0) return null;

    try {
        const taskId = await sendAvailabilityUpdate(rawAvail);
        if (window.showToast) {
            window.showToast("Channel Availability Updated", `Pushed live availability for ${dates[0]} → ${dates[dates.length - 1]}.`);
        }
        return taskId;
    } catch (err) {
        console.error("[AutoSync Failed]:", err);
        if (options?.rethrow) throw err;
        if (window.showToast) {
            window.showToast("Availability Sync Warning", "Saved locally, but automatic channel sync failed. Please check Channel Manager.", "error");
        }
        return null;
    }
}

// --------------------------------------------------------------------------
// 6. MASTER BULK & FULL SYNC DISPATCHER (TEST 1 & CM DRAWER)
// --------------------------------------------------------------------------

export async function pushToChannexAPI(btnOrMode, modeArg = 'delta') {
    const btn = (btnOrMode && typeof btnOrMode === 'object' && 'innerHTML' in btnOrMode) ? btnOrMode : null;
    const mode = typeof btnOrMode === 'boolean'
        ? (btnOrMode ? 'full' : 'delta')
        : (typeof btnOrMode === 'string' ? btnOrMode : (modeArg || 'delta'));

    const apiKey = window.channexConfig?.apiKey || localStorage.getItem('cm_master_channex_api_key');
    const propId = window.channexConfig?.propId;
    const isStaging = !!(window.channexConfig?.isStaging || window.channexConfig?.env === 'staging');

    if (!apiKey || !propId) {
        return customAlert("Credentials Error", "Distribution credentials not configured. Please enter them in Setup Step 3.");
    }
    if (!window.channexMap || window.channexMap.length === 0) {
        return customAlert("Mapping Error", "No room mappings found. Please map your room types in Step 3 of Setup Wizard.");
    }

    const origHtml = btn ? btn.innerHTML : '';
    if (btn) {
        btn.innerHTML = 'SYNCING...';
        btn.disabled = true;
    }

    try {
        const todayYmd = getLocalYMD(new Date());
        let datesToProcess = [];

        if (mode === 'delta') {
            datesToProcess = Array.from(window.dirtyDates || []).filter(d => d >= todayYmd).sort();
            if (datesToProcess.length === 0) {
                if (btn) { btn.innerHTML = origHtml; btn.disabled = false; }
                return customAlert("All Clear", "No pending changes to push to connected channels.");
            }
        } else {
            // Full Sync (Test 1: Exactly 500 days horizon)
            const sU = parseYMD(todayYmd);
            for (let i = 0; i < 500; i++) {
                datesToProcess.push(getLocalYMD(new Date(sU + (i * 86400000))));
            }
        }

        const hasGranularAvail = window.dirtyAvailKeys instanceof Set && window.dirtyAvailKeys.size > 0;
        const hasGranularPlans = window.dirtyPlanKeys instanceof Set && window.dirtyPlanKeys.size > 0;
        const useGranular = (mode === 'delta') && (hasGranularAvail || hasGranularPlans);

        const shouldPushAvail = (dStr, pmsCat, rawCat) => {
            if (mode === 'full' || !useGranular) return true;
            if (!hasGranularAvail) return false;
            return window.dirtyAvailKeys.has(`${dStr}|*`)
                || window.dirtyAvailKeys.has(`${dStr}|ROOM:${pmsCat}`)
                || (rawCat && window.dirtyAvailKeys.has(`${dStr}|ROOM:${rawCat}`));
        };

        const shouldPushPlan = (dStr, pmsCat, rawCat, ratePlanId) => {
            if (mode === 'full' || !useGranular) return true;
            if (!hasGranularPlans) return false;
            return window.dirtyPlanKeys.has(`${dStr}|*`)
                || window.dirtyPlanKeys.has(`${dStr}|ROOM:${pmsCat}`)
                || (rawCat && window.dirtyPlanKeys.has(`${dStr}|ROOM:${rawCat}`))
                || window.dirtyPlanKeys.has(`${dStr}|PLAN:${ratePlanId}`);
        };

        // 1. Availability Payload
        const rawAvailEntries = [];
        window.channexMap.forEach(rule => {
            if (!rule.channexId || !rule.pmsCategory) return;
            const rawCat = rule.pmsCategory;
            const pmsCat = resolveRoomCategory(rawCat) || rawCat;
            const roomTypeId = rule.channexId;
            const peakCap = getPeakCategoryCapacity(pmsCat);

            datesToProcess.forEach(dStr => {
                if (!shouldPushAvail(dStr, pmsCat, rawCat)) return;
                const overrides = window.masterPricing?.timeline?.[dStr]?.otaOverrides;
                const otaAvail = getManualAvailOverride(overrides, pmsCat, rawCat);
                const live = getNetAvailabilityForDate(pmsCat, dStr, peakCap);
                const availToday = otaAvail !== undefined ? otaAvail : live;

                rawAvailEntries.push({
                    date: dStr,
                    property_id: propId,
                    room_type_id: roomTypeId,
                    availability: availToday
                });
            });
        });

        const availPayload = [];
        const availByRoom = {};
        rawAvailEntries.forEach(entry => {
            if (!availByRoom[entry.room_type_id]) availByRoom[entry.room_type_id] = [];
            availByRoom[entry.room_type_id].push(entry);
        });
        Object.values(availByRoom).forEach(roomEntries => {
            availPayload.push(...compressDateEntries(roomEntries));
        });

        // 2. Restrictions & Rates Payload
        const rawRestrEntries = [];
        const validRatePlans = (window.channexRateMap || []).filter(r => r.ratePlanId && r.pmsCategory);
        const isEventsActive = typeof window.isEventPricingEnabled === 'function' ? window.isEventPricingEnabled() : false;

        validRatePlans.forEach(plan => {
            const rawCat = plan.pmsCategory;
            const pmsCat = resolveRoomCategory(rawCat) || rawCat;
            const ratePlanId = plan.ratePlanId;
            const planIsEvent = isEventRatePlan(plan);
            const isEvtRate = isEventsActive && planIsEvent;

            datesToProcess.forEach(dStr => {
                if (!shouldPushPlan(dStr, pmsCat, rawCat, ratePlanId)) return;
                const dayObj = window.masterPricing?.timeline?.[dStr] || {};
                const roomObj = dayObj[pmsCat] || dayObj[rawCat] || {};
                const globObj = dayObj['GLOBAL'] || {};

                let computedPrice = null;
                const otaPriceOverride = dayObj.otaOverrides?.[ratePlanId];
                if (otaPriceOverride !== undefined && otaPriceOverride !== "") {
                    computedPrice = Number(otaPriceOverride);
                } else if (typeof window.computeDynamicPlanRate === 'function') {
                    computedPrice = window.computeDynamicPlanRate(dStr, pmsCat, plan);
                } else if (roomObj.std !== undefined && roomObj.std !== "") {
                    computedPrice = Number(roomObj.std);
                }

                const item = {
                    date: dStr,
                    property_id: propId,
                    rate_plan_id: ratePlanId
                };

                const fRate = formatChannexRate(computedPrice);
                if (fRate !== null) {
                    item.rate = fRate;
                }

                const hasNonEmpty = v => v !== undefined && v !== null && v !== "";
                const getRestrVal = (field) => {
                    const otaVal = dayObj.otaOverrides?.[`${ratePlanId}_${field}`];
                    if (hasNonEmpty(otaVal)) return otaVal;
                    if (isEvtRate) {
                        if (hasNonEmpty(roomObj[`evt_${field}`])) return roomObj[`evt_${field}`];
                        if (hasNonEmpty(dayObj.evtRestrictions?.[field])) return dayObj.evtRestrictions[field];
                    }
                    if (hasNonEmpty(roomObj[field])) return roomObj[field];
                    if (hasNonEmpty(globObj[field])) return globObj[field];
                    return null;
                };

                const resolveMinPair = () => {
                    const ovrMin = dayObj.otaOverrides?.[`${ratePlanId}_min`];
                    const ovrMinArr = dayObj.otaOverrides?.[`${ratePlanId}_min_arr`];
                    if (hasNonEmpty(ovrMin) || hasNonEmpty(ovrMinArr)) {
                        return { min: ovrMin ?? null, min_arr: ovrMinArr ?? null };
                    }
                    if (isEvtRate) {
                        if (hasNonEmpty(roomObj.evt_min) || hasNonEmpty(roomObj.evt_min_arr)) {
                            return { min: roomObj.evt_min ?? null, min_arr: roomObj.evt_min_arr ?? null };
                        }
                        const evtR = dayObj.evtRestrictions;
                        if (evtR && (hasNonEmpty(evtR.min) || hasNonEmpty(evtR.min_arr))) {
                            return { min: evtR.min ?? null, min_arr: evtR.min_arr ?? null };
                        }
                    }
                    if (hasNonEmpty(roomObj.min) || hasNonEmpty(roomObj.min_arr)) {
                        return { min: roomObj.min ?? null, min_arr: roomObj.min_arr ?? null };
                    }
                    if (hasNonEmpty(globObj.min) || hasNonEmpty(globObj.min_arr)) {
                        return { min: globObj.min ?? null, min_arr: globObj.min_arr ?? null };
                    }
                    return { min: null, min_arr: null };
                };

                // Explicitly send defaults (1 / 0 / false) when cleared so Channex never retains stale restrictions
                const { min: minS, min_arr: minArr } = resolveMinPair();
                item.min_stay_arrival = (minArr !== null && minArr !== "") ? (parseInt(String(minArr), 10) || 1) : 1;
                const baseMinThrough = (minS !== null && minS !== "") ? (parseInt(String(minS), 10) || 1) : 1;
                const losMinFloor = (plan.isLos && parseInt(plan.losMinNights, 10) > 1) ? parseInt(plan.losMinNights, 10) : 1;
                item.min_stay_through = Math.max(baseMinThrough, losMinFloor);

                const maxS = getRestrVal('max');
                item.max_stay = (maxS !== null && maxS !== "") ? (parseInt(String(maxS), 10) || 0) : 0;

                const cta = getRestrVal('cta');
                item.closed_to_arrival = cta !== null ? !!cta : false;

                const ctd = getRestrVal('ctd');
                item.closed_to_departure = ctd !== null ? !!ctd : false;

                // Obey user stop_sell state on priced dates; close unpriced dates so Channex never publishes fallback default_rate
                const stop = getRestrVal('stop') ?? getRestrVal('stopSell');
                item.stop_sell = fRate === null ? true : (stop !== null ? !!stop : false);

                rawRestrEntries.push(item);
            });
        });

        const restrPayload = [];
        const restrByPlan = {};
        rawRestrEntries.forEach(entry => {
            if (!restrByPlan[entry.rate_plan_id]) restrByPlan[entry.rate_plan_id] = [];
            restrByPlan[entry.rate_plan_id].push(entry);
        });
        Object.values(restrByPlan).forEach(planEntries => {
            restrPayload.push(...compressDateEntries(planEntries));
        });

        // 3. Execute Calls
        const recordedTaskIds = [];

        if (mode === 'full') {
            const res = await ChannexClient.executeFullSync(propId, apiKey, availPayload, restrPayload, isStaging);
            if (res.availabilityTaskId) recordedTaskIds.push(res.availabilityTaskId);
            if (res.restrictionsTaskId) recordedTaskIds.push(res.restrictionsTaskId);
        } else {
            const CHUNK_SIZE = 2500;
            if (availPayload.length > 0) {
                for (let i = 0; i < availPayload.length; i += CHUNK_SIZE) {
                    const chunk = availPayload.slice(i, i + CHUNK_SIZE);
                    const res = await ChannexClient.request("/availability", {
                        method: "POST",
                        body: JSON.stringify({ values: chunk })
                    }, apiKey, isStaging);
                    if (res.data?.[0]?.id) recordedTaskIds.push(res.data[0].id);
                }
            }

            if (restrPayload.length > 0) {
                for (let i = 0; i < restrPayload.length; i += CHUNK_SIZE) {
                    const chunk = restrPayload.slice(i, i + CHUNK_SIZE);
                    const res = await ChannexClient.request("/restrictions", {
                        method: "POST",
                        body: JSON.stringify({ values: chunk })
                    }, apiKey, isStaging);
                    if (res.data?.[0]?.id) recordedTaskIds.push(res.data[0].id);
                }
            }
        }

        const taskMsg = recordedTaskIds.length > 0 ? `\nTask IDs: ${recordedTaskIds.slice(0, 3).join(', ')}` : '';
        customAlert("Sync Successful", `Pushed ${availPayload.length} availability ranges and ${restrPayload.length} restriction ranges to connected channels.${taskMsg}`);

        return {
            ok: true,
            syncedDates: datesToProcess,
            availRanges: availPayload.length,
            restrRanges: restrPayload.length,
            taskIds: recordedTaskIds
        };

    } catch (err) {
        console.error("[Channex Sync Failure]:", err);
        customAlert("Sync Failed", err.message);
        return { ok: false, error: err };
    } finally {
        if (btn) {
            btn.innerHTML = origHtml;
            btn.disabled = false;
        }
    }
}

export async function saveAndSync(btn, mode = 'delta') {
    if (btn) btn.disabled = true;
    try {
        if (typeof window.savePricingToCloud === 'function') {
            await window.savePricingToCloud(true);
        }
        const result = await pushToChannexAPI(btn, mode);
        if (result?.ok && typeof window.onChannexSyncComplete === 'function') {
            window.onChannexSyncComplete(result.syncedDates);
        }
        return result;
    } catch (err) {
        console.error("[Save & Sync Failure]:", err);
        customAlert("Error", err.message);
        return { ok: false, error: err };
    } finally {
        if (btn) btn.disabled = false;
    }
}

// --------------------------------------------------------------------------
// 7. GLOBAL WINDOW EXPORTS
// --------------------------------------------------------------------------

if (typeof window !== 'undefined') {
    window.ChannexClient = ChannexClient;
    window.sendRestrictionsUpdate = sendRestrictionsUpdate;
    window.sendAvailabilityUpdate = sendAvailabilityUpdate;
    window.triggerAutoSync = triggerAutoSync;
    window.compressDateEntries = compressDateEntries;
    window.pushToChannexAPI = pushToChannexAPI;
    window.saveAndSync = saveAndSync;
}

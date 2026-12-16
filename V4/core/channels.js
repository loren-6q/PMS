// ==========================================================================
// core/channels.js - Canonical OTA Registry & 3-Letter Channel Contract
// Wild & Wandering Property Management System
// ==========================================================================

export const CHANNELS = {
    // Internal Base & Direct Operational Channels (Strict 3-Letter)
    DEF: { code: "DEF", name: "DEFAULT", label: "DEFAULT", sub: "Default Rate", isBase: true },
    WEB: { code: "WEB", name: "Direct Website", label: "Direct (Website)", sub: "Direct Engine", isBase: true },
    WLK: { code: "WLK", name: "Walk-In", label: "Front Desk Walk-In", sub: "On-Site Direct", isBase: true },
    MSG: { code: "MSG", name: "Direct Message", label: "WhatsApp / Direct MSG", sub: "Social / Messaging", isBase: true },
    PHN: { code: "PHN", name: "Phone", label: "Phone Reservation", sub: "Direct Phone", isBase: true },

    // 1. Global & Major Consumer OTAs (13 channels)
    BDC: { code: "BDC", name: "Booking.com", label: "Booking.com", sub: "Global OTA", isBase: false },
    ABB: { code: "ABB", name: "Airbnb", label: "Airbnb", sub: "Global OTA", isBase: false },
    EXP: { code: "EXP", name: "Expedia", label: "Expedia", sub: "Global OTA", isBase: false },
    VRB: { code: "VRB", name: "Vrbo", label: "Vrbo / HomeAway", sub: "Global OTA", isBase: false },
    AGO: { code: "AGO", name: "Agoda", label: "Agoda", sub: "Global OTA", isBase: false },
    TRP: { code: "TRP", name: "Trip.com", label: "Trip.com / Ctrip", sub: "Global OTA", isBase: false },
    GGL: { code: "GGL", name: "Google Hotel Ads", label: "Google Hotels", sub: "Global OTA", isBase: false },
    HWL: { code: "HWL", name: "Hostelworld", label: "Hostelworld", sub: "Global OTA", isBase: false },
    HPR: { code: "HPR", name: "Hopper", label: "Hopper / Hopper Homes", sub: "Global OTA", isBase: false },
    HTN: { code: "HTN", name: "HotelTonight", label: "HotelTonight", sub: "Global OTA", isBase: false },
    EDR: { code: "EDR", name: "eDreams", label: "eDreams / ODIGEO", sub: "Global OTA", isBase: false },
    PPL: { code: "PPL", name: "Priceline", label: "Priceline", sub: "Global OTA", isBase: false },
    HCL: { code: "HCL", name: "HotelsCombined", label: "HotelsCombined", sub: "Global OTA", isBase: false },

    // 2. B2B Bedbanks, Wholesalers & GDS (19 channels)
    HBD: { code: "HBD", name: "Hotelbeds", label: "Hotelbeds", sub: "B2B Bedbank", isBase: false },
    WBD: { code: "WBD", name: "WebBeds", label: "WebBeds / DOTW", sub: "B2B Bedbank", isBase: false },
    DDT: { code: "DDT", name: "DidaTravel", label: "DidaTravel", sub: "B2B Wholesaler", isBase: false },
    HYR: { code: "HYR", name: "HyperGuest", label: "HyperGuest Direct", sub: "B2B Channel", isBase: false },
    TGX: { code: "TGX", name: "TravelgateX", label: "TravelgateX", sub: "B2B Network", isBase: false },
    TBO: { code: "TBO", name: "TBO Holidays", label: "TBO Holidays", sub: "B2B Wholesaler", isBase: false },
    RCL: { code: "RCL", name: "Reconline", label: "Reconline", sub: "B2B Distributor", isBase: false },
    RBS: { code: "RBS", name: "Roibos", label: "Roibos", sub: "B2B Marketplace", isBase: false },
    ETG: { code: "ETG", name: "Emerging Travel Group", label: "Emerging Travel Group / RateHawk", sub: "B2B Wholesaler", isBase: false },
    OVK: { code: "OVK", name: "Ostrovok", label: "Ostrovok", sub: "B2B / OTA Channel", isBase: false },
    SBR: { code: "SBR", name: "Sabre", label: "Sabre SynXis", sub: "GDS Channel", isBase: false },
    AMB: { code: "AMB", name: "Amadeus", label: "Amadeus GDS", sub: "GDS Channel", isBase: false },
    TPO: { code: "TPO", name: "Travelport", label: "Travelport / Galileo", sub: "GDS Channel", isBase: false },
    GTR: { code: "GTR", name: "G2 Travel", label: "G2 Travel", sub: "B2B Wholesaler", isBase: false },
    MKT: { code: "MKT", name: "Miki Travel", label: "Miki Travel", sub: "B2B Wholesaler", isBase: false },
    DHC: { code: "DHC", name: "DerbySoft", label: "DerbySoft", sub: "B2B Connectivity", isBase: false },
    W2M: { code: "W2M", name: "World2Meet", label: "World2Meet", sub: "B2B Bedbank", isBase: false },
    SGT: { code: "SGT", name: "Tourico Holidays", label: "Tourico Holidays", sub: "B2B Wholesaler", isBase: false },
    RVE: { code: "RVE", name: "Roiback", label: "Roiback Direct", sub: "Direct / B2B Engine", isBase: false },

    // 3. European & Latin American Regional OTAs (22 channels)
    C24: { code: "C24", name: "Check24", label: "Check24", sub: "Europe OTA", isBase: false },
    DDC: { code: "DDC", name: "Despegar", label: "Despegar / Decolar", sub: "LATAM OTA", isBase: false },
    SZP: { code: "SZP", name: "Szallas", label: "Szallas.hu", sub: "CEE OTA", isBase: false },
    FER: { code: "FER", name: "Feratel", label: "Feratel DeskLine", sub: "Alpine Channel", isBase: false },
    TVM: { code: "TVM", name: "Travelminit", label: "Travelminit", sub: "CEE OTA", isBase: false },
    NCW: { code: "NCW", name: "Nocowanie.pl", label: "Nocowanie.pl", sub: "Poland OTA", isBase: false },
    HTC: { code: "HTC", name: "Hotely.cz", label: "Hotely.cz", sub: "Czech OTA", isBase: false },
    PTV: { code: "PTV", name: "PriceTravel", label: "PriceTravel", sub: "LATAM OTA", isBase: false },
    CTZ: { code: "CTZ", name: "CultBooking", label: "CultBooking", sub: "Europe Channel", isBase: false },
    ATV: { code: "ATV", name: "Atraveo", label: "Atraveo / e-domizil", sub: "Europe Vacation", isBase: false },
    TRA: { code: "TRA", name: "Traum-Ferienwohnungen", label: "Traum-Ferienwohnungen", sub: "Europe Vacation", isBase: false },
    HRS: { code: "HRS", name: "HRS", label: "HRS Corporate", sub: "Europe Corporate", isBase: false },
    HDE: { code: "HDE", name: "Hotel.de", label: "Hotel.de / Hotel.info", sub: "Europe OTA", isBase: false },
    EHG: { code: "EHG", name: "ehotel", label: "ehotel", sub: "Europe Corporate", isBase: false },
    KZH: { code: "KZH", name: "Kurzurlaub.de", label: "Kurzurlaub.de", sub: "DACH OTA", isBase: false },
    BKM: { code: "BKM", name: "Bookassist", label: "Bookassist", sub: "Europe Direct", isBase: false },
    HLM: { code: "HLM", name: "Holidu", label: "Holidu", sub: "Europe Vacation", isBase: false },
    CVR: { code: "CVR", name: "CheckVienna", label: "CheckVienna", sub: "Europe Regional", isBase: false },
    ALM: { code: "ALM", name: "Almundo", label: "Almundo", sub: "LATAM OTA", isBase: false },
    BST: { code: "BST", name: "BestDay", label: "BestDay", sub: "LATAM OTA", isBase: false },
    TRV: { code: "TRV", name: "Trivago", label: "Trivago Express", sub: "Europe Meta", isBase: false },
    WKN: { code: "WKN", name: "Weekendesk", label: "Weekendesk", sub: "Europe Packages", isBase: false },

    // 4. Asia-Pacific & Middle East OTAs (15 channels)
    TVL: { code: "TVL", name: "Traveloka", label: "Traveloka", sub: "APAC OTA", isBase: false },
    MKP: { code: "MKP", name: "MakeMyTrip", label: "MakeMyTrip / Goibibo", sub: "India OTA", isBase: false },
    KLK: { code: "KLK", name: "Klook", label: "Klook", sub: "APAC OTA", isBase: false },
    TKT: { code: "TKT", name: "Tiket.com", label: "Tiket.com", sub: "Indonesia OTA", isBase: false },
    YTR: { code: "YTR", name: "Yatra", label: "Yatra", sub: "India OTA", isBase: false },
    HTR: { code: "HTR", name: "Hoterip", label: "Hoterip", sub: "APAC OTA", isBase: false },
    ASC: { code: "ASC", name: "Ascend Travel", label: "Ascend Travel", sub: "APAC OTA", isBase: false },
    BKG: { code: "BKG", name: "Bookeasy", label: "Bookeasy", sub: "Australia Channel", isBase: false },
    KZN: { code: "KZN", name: "Kizan Tourism", label: "Kizan Tourism", sub: "Middle East OTA", isBase: false },
    RAK: { code: "RAK", name: "Rakuten", label: "Rakuten Travel", sub: "Japan OTA", isBase: false },
    FLI: { code: "FLI", name: "Fliggy", label: "Fliggy / Alibaba", sub: "China OTA", isBase: false },
    PGI: { code: "PGI", name: "PegiPegi", label: "PegiPegi", sub: "Indonesia OTA", isBase: false },
    CTK: { code: "CTK", name: "Cleartrip", label: "Cleartrip", sub: "India / MENA OTA", isBase: false },
    EZY: { code: "EZY", name: "EaseMyTrip", label: "EaseMyTrip", sub: "India OTA", isBase: false },
    JLN: { code: "JLN", name: "Jalan", label: "Jalan / Recruit", sub: "Japan OTA", isBase: false },

    // 5. Outdoor, Camping & Niche Stays (10 channels)
    HIP: { code: "HIP", name: "Hipcamp", label: "Hipcamp", sub: "Outdoor / Camping", isBase: false },
    PCH: { code: "PCH", name: "Pitchup", label: "Pitchup", sub: "Outdoor / Camping", isBase: false },
    GLH: { code: "GLH", name: "Glamping Hub", label: "Glamping Hub", sub: "Niche / Glamping", isBase: false },
    CTV: { code: "CTV", name: "Ctoutvert", label: "Ctoutvert / Secureholiday", sub: "Camping Channel", isBase: false },
    VCS: { code: "VCS", name: "VacanceSelect", label: "VacanceSelect", sub: "Outdoor / Holiday", isBase: false },
    S2N: { code: "S2N", name: "Spot2Nite", label: "Spot2Nite", sub: "RV / Camping", isBase: false },
    MMS: { code: "MMS", name: "Mr & Mrs Smith", label: "Mr & Mrs Smith", sub: "Boutique / Luxury", isBase: false },
    TBL: { code: "TBL", name: "Tablet Hotels", label: "Tablet Hotels / Michelin", sub: "Boutique / Luxury", isBase: false },
    HMP: { code: "HMP", name: "Homes & Villas", label: "Homes & Villas by Marriott", sub: "Niche Stays", isBase: false },
    PLS: { code: "PLS", name: "Plum Guide", label: "Plum Guide", sub: "Curated Stays", isBase: false }
};

export const CANONICAL_OTA_LIST = Object.values(CHANNELS).filter(ch => !ch.isBase);

export function registerDynamicChannels(channelList = []) {
    if (!Array.isArray(channelList) || channelList.length === 0) return;
    const dynamicMap = {};
    channelList.forEach(item => {
        const attr = item?.attributes || item || {};
        const rawCode = String(attr.code || attr.id || item?.id || '').trim();
        const title = String(attr.title || attr.name || rawCode).trim();
        if (!rawCode && !title) return;
        const resolved = resolveChannelCode(rawCode || title);
        const code = (resolved && resolved !== 'DEF' && resolved !== 'WEB')
            ? resolved
            : (rawCode.replace(/[^A-Za-z0-9]/g, '').slice(0, 3).toUpperCase() || '');
        if (!code || code === 'DEF' || code === 'WEB') return;
        dynamicMap[code] = title;
        if (!CHANNELS[code]) {
            const entry = { code, name: title, label: title, sub: 'Connected Channel', isBase: false };
            CHANNELS[code] = entry;
            CANONICAL_OTA_LIST.push(entry);
        }
    });
    try {
        if (typeof localStorage !== 'undefined' && Object.keys(dynamicMap).length > 0) {
            const prev = JSON.parse(localStorage.getItem('channex_dynamic_channels') || '{}');
            localStorage.setItem('channex_dynamic_channels', JSON.stringify({ ...prev, ...dynamicMap }));
        }
    } catch (e) {}
}

export function resolveChannelCode(rawString) {
    if (!rawString) return "WEB";
    const str = String(rawString).trim();
    const clean = str.toUpperCase();

    if (CHANNELS[clean]) return clean;
    if (clean === "DIR" || clean === "DIRECT") return "WEB";

    try {
        const cached = typeof localStorage !== 'undefined'
            ? JSON.parse(localStorage.getItem('channex_dynamic_channels') || '{}')
            : {};
        if (cached[clean]) return clean;
    } catch (e) {}

    // PRECEDENCE 1: Bracketed 3-letter code: "[BDC] Non-Refundable" -> "BDC"
    const bracketMatch = str.match(/^\[([A-Za-z0-9]{3})\]/);
    if (bracketMatch) {
        const code = bracketMatch[1].toUpperCase();
        if (CHANNELS[code]) return code;
    }

    // PRECEDENCE 2: Title starts with 3-letter code followed by space or delimiter: "BDC Non-Refundable" -> "BDC"
    const startMatch = str.match(/^([A-Za-z0-9]{3})(?:\b|[\s\-_]|$)/);
    if (startMatch) {
        const code = startMatch[1].toUpperCase();
        if (CHANNELS[code]) return code;
    }

    // PRECEDENCE 3: Known brand rules and Channex adapter identifiers (including BookingCom)
    const BRAND_RULES = [
        [/\b(BDC|BOOKING(COM|\.COM)?)\b/i, "BDC"],
        [/\b(HWL|HOSTELWORLD)\b/i, "HWL"],
        [/\b(AGO|AGODA|YCS)\b/i, "AGO"],
        [/\b(EXP|EXPEDIA|EPC)\b/i, "EXP"],
        [/\b(ABB|AIRBNB|ABNB)\b/i, "ABB"],
        [/\b(TRP|TRIP(COM|\.COM)?|CTRIP)\b/i, "TRP"],
        [/\b(VRB|VRBO|HOMEAWAY)\b/i, "VRB"],
        [/\b(GGL|GOOGLE)\b/i, "GGL"],
        [/\b(HOPPER)\b/i, "HPR"],
        [/\b(HOTEL\s*TONIGHT|HOTELTONIGHT)\b/i, "HTN"],
        [/\b(EDREAMS|ODIGEO)\b/i, "EDR"],
        [/\b(PRICELINE)\b/i, "PPL"],
        [/\b(HOTELS\s*COMBINED|HOTELSCOMBINED)\b/i, "HCL"],
        [/\b(HOTELBEDS)\b/i, "HBD"],
        [/\b(WEBBEDS|DOTW)\b/i, "WBD"],
        [/\b(DIDATRAVEL|DIDA\s*TRAVEL)\b/i, "DDT"],
        [/\b(HYPERGUEST)\b/i, "HYR"],
        [/\b(TRAVELGATEX)\b/i, "TGX"],
        [/\b(TBO|TBO\s*HOLIDAYS)\b/i, "TBO"],
        [/\b(RECONLINE)\b/i, "RCL"],
        [/\b(ROIBOS)\b/i, "RBS"],
        [/\b(EMERGING\s*TRAVEL|RATEHAWK)\b/i, "ETG"],
        [/\b(OSTROVOK)\b/i, "OVK"],
        [/\b(WORLD2MEET|W2M)\b/i, "W2M"],
        [/\b(CHECK24)\b/i, "C24"],
        [/\b(DESPEGAR|DECOLAR)\b/i, "DDC"],
        [/\b(SZALLAS)\b/i, "SZP"],
        [/\b(FERATEL)\b/i, "FER"],
        [/\b(TRAVELMINIT)\b/i, "TVM"],
        [/\b(NOCOWANIE)\b/i, "NCW"],
        [/\b(HOTELY\.CZ)\b/i, "HTC"],
        [/\b(PRICETRAVEL)\b/i, "PTV"],
        [/\b(TKT|TIKET(COM|\.COM)?)\b/i, "TKT"],
        [/\b(TVL|TRAVELOKA)\b/i, "TVL"],
        [/\b(KLOOK)\b/i, "KLK"],
        [/\b(MAKEMYTRIP|GOIBIBO)\b/i, "MKP"],
        [/\b(YATRA)\b/i, "YTR"],
        [/\b(HOTERIP)\b/i, "HTR"],
        [/\b(ASCEND\s*TRAVEL)\b/i, "ASC"],
        [/\b(BOOKEASY)\b/i, "BKG"],
        [/\b(KIZAN)\b/i, "KZN"],
        [/\b(HIPCAMP)\b/i, "HIP"],
        [/\b(PITCHUP)\b/i, "PCH"],
        [/\b(GLAMPING\s*HUB)\b/i, "GLH"],
        [/\b(CTOUTVERT|SECUREHOLIDAY)\b/i, "CTV"],
        [/\b(VACANCESELECT)\b/i, "VCS"],
        [/\b(SPOT2NITE)\b/i, "S2N"],
        [/\b(MR\s*(&|AND)\s*MRS\s*SMITH)\b/i, "MMS"],
        [/\b(TABLET\s*HOTELS?|TABLET\s*MICHELIN)\b/i, "TBL"],
        [/\b(WEB|DIRECT|WEBSITE|WALKIN|WALK-IN)\b/i, "WEB"],
        [/\b(DEF|DEFAULT)\b/i, "DEF"]
    ];

    for (const [pattern, code] of BRAND_RULES) {
        if (pattern.test(str)) {
            return code;
        }
    }

    for (const ch of Object.values(CHANNELS)) {
        if (ch.name.toUpperCase() === clean || (ch.label && ch.label.toUpperCase() === clean)) {
            return ch.code;
        }
    }

    for (const code of Object.keys(CHANNELS)) {
        const re = new RegExp(`\\b${code}\\b`, 'i');
        if (re.test(str)) {
            return code;
        }
    }

    return clean.length === 3 ? clean : "DEF";
}

export function getChannelByCode(code) {
    const canonical = resolveChannelCode(code);
    if (CHANNELS[canonical]) {
        return CHANNELS[canonical];
    }
    return {
        code: canonical,
        name: canonical,
        label: canonical,
        sub: "Custom Channel",
        isBase: false
    };
}

export function getOtaPaymentPair(channelCode, isActive = true) {
    const channel = getChannelByCode(channelCode);
    const codeLower = channel.code.toLowerCase();
    return [
        {
            key: `${codeLower}-pay`,
            label: `${channel.name} Payout / Collect`,
            type: "revenue",
            channel: channel.code,
            channelName: channel.name,
            active: isActive
        },
        {
            key: `${codeLower}-kp`,
            label: `${channel.name} Commission (Withheld)`,
            type: "commission",
            channel: channel.code,
            channelName: channel.name,
            active: isActive
        }
    ];
}

export function normalizeChannelRules(rawRules = []) {
    const defaultRules = [
        { code: "DEF", name: "DEFAULT", sub: "Default Rate", op: "sync", val: 0, locked: true },
        { code: "WEB", name: "DIRECT", sub: "Direct Engine", op: "sync", val: 0, locked: true }
    ];

    if (!Array.isArray(rawRules) || rawRules.length === 0) {
        return defaultRules;
    }

    const seen = new Set();
    const result = [];

    const rawDef = rawRules.find(r => resolveChannelCode(r.code || r.name || r.channel) === "DEF");
    const rawWeb = rawRules.find(r => {
        const c = resolveChannelCode(r.code || r.name || r.channel);
        return c === "WEB" || c === "DIR";
    });

    result.push({
        code: "DEF",
        name: "DEFAULT",
        sub: "Default Rate",
        op: rawDef?.op || "sync",
        val: rawDef?.val ?? 0,
        locked: true
    });
    seen.add("DEF");

    result.push({
        code: "WEB",
        name: "DIRECT",
        sub: "Direct Engine",
        op: rawWeb?.op || "sync",
        val: rawWeb?.val ?? 0,
        locked: true
    });
    seen.add("WEB");

    rawRules.forEach(rule => {
        const rawIdentifier = rule.code || rule.name || rule.channel;
        const code = resolveChannelCode(rawIdentifier);
        if (seen.has(code)) return;
        seen.add(code);

        const meta = getChannelByCode(code);
        const rawOp = rule.op || "+%";
        const cleanOp = rawOp === "+$" ? "+" : (rawOp === "-$" ? "-" : rawOp);
        result.push({
            code: meta.code,
            name: meta.name,
            sub: meta.sub || "Custom Channel",
            op: cleanOp,
            val: rule.val ?? (rule.markupPct || 0),
            locked: false
        });
    });

    return result;
}

export function isEventRatePlan(rp) {
    if (!rp || typeof rp !== 'object') return false;
    const pol = String(rp.policy || rp.rateType || '').toLowerCase();
    if (pol === 'ignore') return false;
    if (pol.startsWith('event') || rp.product === 'evt' || rp.rateSource === 'evt') return true;
    if (rp.isEvent === true) return true;
    if ((pol === 'non-ref' || pol === 'ref') && rp.isEvent === false) return false;
    const title = String(rp.ratePlanTitle || rp.title || '');
    return /\b(evt|fmp|event|pkg|package|full[-_\s]?moon|peak|nye)\b/i.test(title);
}


// ==========================================================================
// setup/setup-profile.js - Property Profile, Branding, Payments & Add-ons
// Wild & Wandering Property Management System
// ==========================================================================

import { customAlert } from '../core/ui-dialogs.js';
import { CANONICAL_OTA_LIST, getChannelByCode, getOtaPaymentPair, resolveChannelCode } from '../core/channels.js';
import { functions } from '../core/config.js';
import { getActivePropertyId } from '../core/properties.js';
import { httpsCallable } from 'https://www.gstatic.com/firebasejs/11.6.1/firebase-functions.js';

const DEFAULT_SETUP_ICON = '../gfx/WWicon.png';

export const BASE_DIRECT_PAYMENTS = [
    { key: "cash", label: "Cash", type: "revenue", isBase: true, active: true },
    { key: "scan", label: "PromptPay / QR Scan", type: "revenue", isBase: true, active: true },
    { key: "transfer", label: "Bank Transfer", type: "revenue", isBase: true, active: true },
    { key: "card", label: "Credit Card (POS)", type: "revenue", isBase: true, active: true },
    { key: "card-kp", label: "Credit Card Fee / Commission", type: "commission", isBase: true, channel: "card", channelName: "Credit Card", active: true }
];

export function buildDefaultPaymentMethods() {
    const list = [...BASE_DIRECT_PAYMENTS];
    list.push(...getOtaPaymentPair("BDC", true));
    list.push(...getOtaPaymentPair("HWL", true));
    return list;
}

export const DEFAULT_PAYMENT_METHODS = buildDefaultPaymentMethods();

export const DEFAULT_ADDONS = [
    { id: "towel", name: "Towel Rental", price: 50, category: "Amenity" },
    { id: "late-checkout", name: "Late Checkout (2 PM)", price: 200, category: "Service" },
    { id: "ferry-ticket", name: "Ferry Ticket Transfer", price: 450, category: "Travel" },
    { id: "laundry", name: "Laundry Bag (1kg)", price: 60, category: "Service" },
    { id: "scooter", name: "Scooter Rental (24h)", price: 250, category: "Rental" }
];

const BASE_SORT_ORDER = ['cash', 'scan', 'transfer', 'card', 'card-kp'];

export function sortPaymentMethods(list = []) {
    return [...list].sort((a, b) => {
        const aBaseIdx = BASE_SORT_ORDER.indexOf(a.key);
        const bBaseIdx = BASE_SORT_ORDER.indexOf(b.key);

        if (aBaseIdx !== -1 && bBaseIdx !== -1) return aBaseIdx - bBaseIdx;
        if (aBaseIdx !== -1) return -1;
        if (bBaseIdx !== -1) return 1;

        const aChan = a.channel || a.key.replace(/-(pay|kp)$/, '');
        const bChan = b.channel || b.key.replace(/-(pay|kp)$/, '');

        if (aChan !== bChan) {
            return aChan.localeCompare(bChan);
        }

        const aIsKp = a.key.endsWith('-kp') ? 1 : 0;
        const bIsKp = b.key.endsWith('-kp') ? 1 : 0;
        return aIsKp - bIsKp;
    });
}

export function normalizePaymentMethods(methods = []) {
    if (!Array.isArray(methods) || methods.length === 0) {
        return [...DEFAULT_PAYMENT_METHODS];
    }

    const normalized = [];
    const seenKeys = new Set();

    methods.forEach(item => {
        if (!item) return;
        const obj = typeof item === 'string'
            ? { key: item.trim().toLowerCase(), label: item, type: item.endsWith('-kp') ? 'commission' : 'revenue', active: true }
            : { ...item };

        if (!obj.key) return;
        obj.key = String(obj.key).trim().toLowerCase().replace(/[\s_]+/g, '-');

        if (obj.key === 'qr') {
            obj.key = 'scan';
            obj.label = 'PromptPay / QR Scan';
        }
        if (obj.key === 'cc-fee') {
            obj.key = 'card-kp';
        }

        const baseDirect = BASE_DIRECT_PAYMENTS.find(b => b.key === obj.key);
        if (baseDirect) {
            obj.label = obj.label || baseDirect.label;
            obj.type = baseDirect.type;
            obj.isBase = true;
            if (baseDirect.channel) obj.channel = baseDirect.channel;
            if (baseDirect.channelName) obj.channelName = baseDirect.channelName;
        } else if (obj.key.endsWith('-pay') || obj.key.endsWith('-kp')) {
            const suffix = obj.key.endsWith('-pay') ? '-pay' : '-kp';
            const rawPrefix = obj.key.slice(0, -suffix.length);
            const canonCode = resolveChannelCode(rawPrefix);
            obj.key = `${canonCode.toLowerCase()}${suffix}`;
            obj.channel = canonCode;
            const meta = getChannelByCode(canonCode);
            obj.channelName = meta.name;
            obj.type = suffix === '-kp' ? 'commission' : 'revenue';
        }

        if (!seenKeys.has(obj.key)) {
            seenKeys.add(obj.key);
            normalized.push(obj);
        }
    });

    BASE_DIRECT_PAYMENTS.forEach(baseItem => {
        if (!seenKeys.has(baseItem.key)) {
            seenKeys.add(baseItem.key);
            normalized.push({ ...baseItem });
        }
    });

    const toAdd = [];
    normalized.forEach(m => {
        if (m.key.endsWith('-kp') && m.key !== 'card-kp') {
            const chanCode = m.channel || resolveChannelCode(m.key.slice(0, -3));
            const payKey = `${chanCode.toLowerCase()}-pay`;
            if (!seenKeys.has(payKey)) {
                seenKeys.add(payKey);
                const meta = getChannelByCode(chanCode);
                toAdd.push({
                    key: payKey,
                    label: `${meta.name} Payout / Collect`,
                    type: "revenue",
                    channel: meta.code,
                    channelName: meta.name,
                    active: m.active !== false
                });
            }
        } else if (m.key.endsWith('-pay')) {
            const chanCode = m.channel || resolveChannelCode(m.key.slice(0, -4));
            const kpKey = `${chanCode.toLowerCase()}-kp`;
            if (!seenKeys.has(kpKey)) {
                seenKeys.add(kpKey);
                const meta = getChannelByCode(chanCode);
                toAdd.push({
                    key: kpKey,
                    label: `${meta.name} Commission (Withheld)`,
                    type: "commission",
                    channel: meta.code,
                    channelName: meta.name,
                    active: m.active !== false
                });
            }
        }
    });

    normalized.push(...toAdd);
    return sortPaymentMethods(normalized);
}

export function toggleCardSection(contentId, chevronId) {
    const el = document.getElementById(contentId);
    const ch = document.getElementById(chevronId);
    if (!el) return;
    const isHidden = el.classList.contains('hidden') || el.style.display === 'none';
    if (isHidden) {
        el.classList.remove('hidden');
        el.style.display = '';
        if (ch) ch.style.transform = 'rotate(0deg)';
    } else {
        el.classList.add('hidden');
        el.style.display = 'none';
        if (ch) ch.style.transform = 'rotate(-90deg)';
    }
}

export function updateLogoPreview(type, url) {
    const previewEl = document.getElementById(`preview-logo-${type}`) ||
                      document.getElementById(`logo-preview-${type}`) ||
                      document.getElementById(`preview-${type}`);
    if (!previewEl) return;

    const inputEl = document.getElementById(`prop-${type}-url`) ||
                    document.getElementById(`prop-logo-${type}`) ||
                    (type === 'primary' ? document.getElementById('prop-logo-url') : null);

    const propCfg = window.currentPropertyConfig || {};
    const fieldMap = { primary: 'logoUrl', banner: 'bannerUrl', icon: 'iconUrl' };
    const propSavedAsset = propCfg[fieldMap[type]] || propCfg[type] || '';

    const candidateUrl = (url && String(url).trim()) || (inputEl?.value && String(inputEl.value).trim()) || propSavedAsset;

    const isValidImg = candidateUrl && (
        String(candidateUrl).startsWith('http://') ||
        String(candidateUrl).startsWith('https://') ||
        String(candidateUrl).startsWith('data:image/') ||
        String(candidateUrl).startsWith('blob:')
    );

    if (isValidImg) {
        previewEl.src = candidateUrl;
        previewEl.classList.remove('hidden');
        previewEl.style.display = '';
        previewEl.title = "Click to view full image in a new tab";
        previewEl.style.cursor = "pointer";
        previewEl.onclick = () => {
            const win = window.open();
            if (win) {
                win.document.write(`<title>Asset Preview - ${type}</title><body style="margin:0;background:#0f172a;display:flex;align-items:center;justify-content:center;height:100vh;"><img src="${candidateUrl}" style="max-width:90%;max-height:90%;border-radius:8px;box-shadow:0 10px 25px rgba(0,0,0,0.5);" /></body>`);
            }
        };
    } else {
        previewEl.src = DEFAULT_SETUP_ICON;
        previewEl.classList.remove('hidden');
        previewEl.style.display = '';
        previewEl.onclick = null;
        previewEl.style.cursor = "default";
    }
}

export function resetLogosToDefault() {
    const propCfg = window.currentPropertyConfig || {};
    const setVal = (id, v) => { const el = document.getElementById(id); if (el) el.value = v; };

    const logo = propCfg.logoUrl || DEFAULT_SETUP_ICON;
    const banner = propCfg.bannerUrl || DEFAULT_SETUP_ICON;
    const icon = propCfg.iconUrl || DEFAULT_SETUP_ICON;

    setVal('prop-logo-url', logo);
    setVal('prop-banner-url', banner);
    setVal('prop-icon-url', icon);

    updateLogoPreview('primary', logo);
    updateLogoPreview('banner', banner);
    updateLogoPreview('icon', icon);

    customAlert("Logos Reset", "Restored active property brand assets.");
}

export function handleLogoFileUpload(event, type) {
    const file = event.target?.files?.[0];
    if (!file) return;
    event.target.value = '';

    const maxDim = type === 'icon' ? 192 : 512;
    const reader = new FileReader();

    reader.onload = (e) => {
        const img = new Image();
        img.onload = () => {
            let { width, height } = img;
            if (width > maxDim || height > maxDim) {
                if (width > height) {
                    height = Math.round((height * maxDim) / width);
                    width = maxDim;
                } else {
                    width = Math.round((width * maxDim) / height);
                    height = maxDim;
                }
            }

            const canvas = document.createElement('canvas');
            canvas.width = width;
            canvas.height = height;
            canvas.getContext('2d').drawImage(img, 0, 0, width, height);

            let dataUrl = canvas.toDataURL('image/png');
            if (dataUrl.length > 140000) {
                dataUrl = canvas.toDataURL('image/webp', 0.85);
            }

            const inputMap = { primary: 'prop-logo-url', banner: 'prop-banner-url', icon: 'prop-icon-url' };
            const targetInput = document.getElementById(inputMap[type]);
            if (targetInput) targetInput.value = dataUrl;

            updateLogoPreview(type, dataUrl);
            customAlert("Asset Ready", "Image optimized and linked. Click SAVE to apply.");
        };
        img.onerror = () => customAlert("Upload Failed", "Could not read image file.");
        img.src = e.target.result;
    };

    reader.onerror = () => customAlert("Upload Failed", "Could not load file.");
    reader.readAsDataURL(file);
}

export function renderPaymentMethodsTable(payments = null) {
    const tbody = document.getElementById('payment-methods-table-body');
    const togglesContainer = document.getElementById('ota-channel-toggles-container');
    if (!tbody) return;
    tbody.innerHTML = '';

    window.paymentMethods = normalizePaymentMethods(payments || window.paymentMethods || [...DEFAULT_PAYMENT_METHODS]);

    if (togglesContainer) {
        const configuredCodes = Array.from(new Set(
            window.paymentMethods
                .filter(m => m.channel && m.channel !== 'card')
                .map(m => resolveChannelCode(m.channel))
        ));

        const coreCodes = ['BDC', 'HWL', 'AGO', 'EXP', 'ABB', 'TRP'];
        const displayCodes = Array.from(new Set([...coreCodes, ...configuredCodes]));

        const activeChannels = new Set(
            window.paymentMethods
                .filter(m => m.channel && m.channel !== 'card' && m.active !== false)
                .map(m => resolveChannelCode(m.channel))
        );

        togglesContainer.innerHTML = displayCodes.map(code => {
            const meta = getChannelByCode(code);
            const isToggled = activeChannels.has(code);
            return `
                <button type="button" onclick="window.toggleOtaChannel('${code}', '${meta.name}')" class="px-2 py-0.5 rounded font-black text-[9px] uppercase border cursor-pointer transition-colors ${
                    isToggled ? 'bg-emerald-600 text-white border-emerald-700 shadow-2xs' : 'bg-slate-100 text-slate-600 border-slate-300 hover:bg-slate-200'
                }">
                    ${isToggled ? '✓ ' : ''}${meta.name}
                </button>
            `;
        }).join('');
    }

    const activeMethods = window.paymentMethods.filter(m => m.active !== false);
    const archivedMethods = window.paymentMethods.filter(m => m.active === false);

    activeMethods.forEach((m) => {
        const actualIdx = window.paymentMethods.findIndex(x => x.key === m.key);
        const tr = document.createElement('tr');
        tr.className = "border-b border-slate-100 hover:bg-slate-50 transition-colors";
        tr.innerHTML = `
            <td class="font-mono text-xs font-bold text-slate-500 py-1 px-2">
                <span class="px-1 py-0.2 rounded bg-slate-100 border border-slate-200">${m.key}</span>
            </td>
            <td class="py-1 px-2">
                <input type="text" value="${m.label || ''}" class="table-input font-bold" onchange="window.paymentMethods[${actualIdx}].label = this.value">
            </td>
            <td class="py-1 px-2">
                <select class="table-input font-bold" onchange="window.paymentMethods[${actualIdx}].type = this.value">
                    <option value="revenue" ${m.type === 'revenue' ? 'selected' : ''}>Collected Revenue</option>
                    <option value="commission" ${m.type === 'commission' ? 'selected' : ''}>OTA Withheld (Commission)</option>
                </select>
            </td>
            <td class="text-center py-1 px-2">
                ${m.isBase
                    ? `<span class="text-[9px] text-slate-300 font-bold uppercase select-none">CORE</span>`
                    : `<button type="button" onclick="window.archivePaymentMethodRow('${m.key}')" class="text-slate-400 hover:text-amber-600 cursor-pointer text-[10px] font-bold" title="Deactivate / Archive Channel">
                            Archive
                       </button>`
                }
            </td>
        `;
        tbody.appendChild(tr);
    });

    if (archivedMethods.length > 0) {
        const archHeader = document.createElement('tr');
        archHeader.className = "bg-slate-100 border-y border-slate-300 text-slate-600 cursor-pointer select-none";
        archHeader.onclick = () => window.toggleArchivedPaymentRows();
        archHeader.innerHTML = `
            <td colspan="4" class="p-1.5 px-2 text-[9.5px] font-black uppercase tracking-wider">
                <div class="flex items-center justify-between">
                    <span class="text-amber-800 flex items-center gap-1.5">
                        <i data-lucide="archive" size="12"></i> Archived / Disconnected Channels (${archivedMethods.length / 2} OTAs)
                        <span class="text-slate-500 normal-case font-normal">(Preserved for historical booking balance &amp; commission reporting)</span>
                    </span>
                    <i data-lucide="chevron-down" id="archived-pay-chevron" size="12" class="transition-transform duration-200 rotate-[-90deg]"></i>
                </div>
            </td>
        `;
        tbody.appendChild(archHeader);

        archivedMethods.forEach((m) => {
            const tr = document.createElement('tr');
            tr.className = "archived-pay-row hidden bg-slate-50 border-b border-slate-200 text-slate-400";
            tr.innerHTML = `
                <td class="font-mono text-[10px] py-1 px-2 line-through">${m.key}</td>
                <td class="py-1 px-2 text-[10px] font-semibold">${m.label}</td>
                <td class="py-1 px-2 text-[10px] uppercase">${m.type}</td>
                <td class="text-center py-1 px-2">
                    <button type="button" onclick="window.reactivatePaymentMethodRow('${m.key}')" class="px-1.5 py-0.2 bg-emerald-600 hover:bg-emerald-700 text-white font-black text-[8.5px] uppercase rounded cursor-pointer shadow-2xs">
                        Restore
                    </button>
                </td>
            `;
            tbody.appendChild(tr);
        });
    }

    if (window.lucide && typeof window.lucide.createIcons === 'function') {
        window.lucide.createIcons();
    }
}

export function toggleOtaChannel(code) {
    window.paymentMethods = normalizePaymentMethods(window.paymentMethods || []);
    const canonCode = resolveChannelCode(code);
    const payKey = `${canonCode.toLowerCase()}-pay`;
    const kpKey = `${canonCode.toLowerCase()}-kp`;

    const payEntry = window.paymentMethods.find(m => m.key === payKey);
    const kpEntry = window.paymentMethods.find(m => m.key === kpKey);

    if (payEntry && kpEntry) {
        const nextState = !(payEntry.active !== false && kpEntry.active !== false);
        payEntry.active = nextState;
        kpEntry.active = nextState;
    } else {
        const pair = getOtaPaymentPair(canonCode, true);
        pair.forEach(item => {
            const existing = window.paymentMethods.find(m => m.key === item.key);
            if (existing) existing.active = true;
            else window.paymentMethods.push(item);
        });
    }

    renderPaymentMethodsTable();
}

export function archivePaymentMethodRow(key) {
    const item = window.paymentMethods.find(m => m.key === key);
    if (!item) return;

    if (item.channel && item.channel !== 'card') {
        window.paymentMethods.forEach(m => {
            if (m.channel === item.channel) m.active = false;
        });
    } else {
        item.active = false;
    }
    renderPaymentMethodsTable();
}

export function reactivatePaymentMethodRow(key) {
    const item = window.paymentMethods.find(m => m.key === key);
    if (!item) return;

    if (item.channel && item.channel !== 'card') {
        window.paymentMethods.forEach(m => {
            if (m.channel === item.channel) m.active = true;
        });
    } else {
        item.active = true;
    }
    renderPaymentMethodsTable();
}

export function toggleArchivedPaymentRows() {
    const rows = document.querySelectorAll('.archived-pay-row');
    const ch = document.getElementById('archived-pay-chevron');
    if (!rows.length) return;
    const isHidden = rows[0].classList.contains('hidden');
    rows.forEach(r => r.classList.toggle('hidden', !isHidden));
    if (ch) ch.style.transform = isHidden ? 'rotate(0deg)' : 'rotate(-90deg)';
}

export function openAddOtaPaymentModal() {
    const modal = document.getElementById('add-ota-payment-modal');
    const select = document.getElementById('add-ota-payment-select');
    if (!modal || !select) return;

    window.paymentMethods = normalizePaymentMethods(window.paymentMethods || []);
    const existingChannels = new Set(
        window.paymentMethods
            .filter(m => m.channel && m.channel !== 'card')
            .map(m => resolveChannelCode(m.channel))
    );

    const available = CANONICAL_OTA_LIST.filter(ch => !existingChannels.has(ch.code));

    if (available.length === 0) {
        return customAlert("All Channels Added", "All supported OTA channels are already configured.");
    }

    select.innerHTML = '<option value="">-- Choose Channel --</option>' +
        available.map(ch => `<option value="${ch.code}">${ch.code} - ${ch.name}</option>`).join('');

    modal.classList.remove('hidden');
    modal.style.display = 'flex';
}

export function closeAddOtaPaymentModal() {
    const modal = document.getElementById('add-ota-payment-modal');
    if (modal) {
        modal.classList.add('hidden');
        modal.style.display = 'none';
    }
}

export function confirmAddOtaPayment() {
    const select = document.getElementById('add-ota-payment-select');
    const code = select?.value;
    if (!code) return customAlert("Selection Required", "Please select a channel to add.");

    const pair = getOtaPaymentPair(code, true);
    window.paymentMethods = window.paymentMethods || [];

    pair.forEach(item => {
        const exist = window.paymentMethods.find(m => m.key === item.key);
        if (exist) exist.active = true;
        else window.paymentMethods.push(item);
    });

    closeAddOtaPaymentModal();
    renderPaymentMethodsTable();
}

export function restoreDefaultAddonsAndPayments() {
    window.paymentMethods = buildDefaultPaymentMethods();
    window.addonsList = [...DEFAULT_ADDONS];
    renderPaymentMethodsTable();
    renderAddonsTable();
    customAlert("Restored", "Default direct payments, OTA pairs, and add-on services restored.");
}

export function renderAddonsTable(addons = null) {
    const tbody = document.getElementById('addon-list-body');
    if (!tbody) return;
    tbody.innerHTML = '';

    window.addonsList = addons || window.addonsList || [...DEFAULT_ADDONS];

    window.addonsList.forEach((a, idx) => {
        const tr = document.createElement('tr');
        tr.className = "border-b border-slate-100 hover:bg-slate-50 transition-colors";
        tr.innerHTML = `
            <td class="text-center py-1 px-1.5">
                <div class="order-btn-col">
                    <button type="button" onclick="window.moveAddonRow(${idx}, -1)" class="order-arrow-btn text-slate-400 hover:text-slate-800 ${idx === 0 ? 'opacity-30' : ''}">▲</button>
                    <button type="button" onclick="window.moveAddonRow(${idx}, 1)" class="order-arrow-btn text-slate-400 hover:text-slate-800 ${idx === window.addonsList.length - 1 ? 'opacity-30' : ''}">▼</button>
                </div>
            </td>
            <td class="py-1 px-1.5"><input type="text" value="${a.name || ''}" class="table-input font-bold" onchange="window.addonsList[${idx}].name = this.value"></td>
            <td class="py-1 px-1.5"><input type="text" value="${a.category || 'General'}" class="table-input font-bold" onchange="window.addonsList[${idx}].category = this.value"></td>
            <td class="text-center py-1 px-1.5"><input type="number" value="${a.price || 0}" class="table-input text-center font-black" onchange="window.addonsList[${idx}].price = parseFloat(this.value) || 0"></td>
            <td class="text-center py-1 px-1.5">
                <button type="button" onclick="window.deleteAddonRow(${idx})" class="text-slate-400 hover:text-rose-600 cursor-pointer">
                    <i data-lucide="trash-2" size="13"></i>
                </button>
            </td>
        `;
        tbody.appendChild(tr);
    });

    if (window.lucide && typeof window.lucide.createIcons === 'function') {
        window.lucide.createIcons();
    }
}

export function moveAddonRow(idx, dir) {
    const targetIdx = idx + dir;
    if (targetIdx < 0 || targetIdx >= window.addonsList.length) return;
    const temp = window.addonsList[idx];
    window.addonsList[idx] = window.addonsList[targetIdx];
    window.addonsList[targetIdx] = temp;
    renderAddonsTable(window.addonsList);
}

export function addBlankAddonRow() {
    window.addonsList = window.addonsList || [];
    window.addonsList.push({
        id: 'addon_' + Date.now(),
        name: 'New Service',
        price: 100,
        category: 'Service'
    });
    renderAddonsTable(window.addonsList);
}

export function deleteAddonRow(idx) {
    window.addonsList.splice(idx, 1);
    renderAddonsTable(window.addonsList);
}

// --------------------------------------------------------------------------
// 4. GUEST EMAIL TEMPLATES & GMAIL SMTP CONFIGURATION (SETUP STEP 1)
// --------------------------------------------------------------------------

const EMAIL_TEMPLATE_VARIABLES = [
    'firstName', 'lastName', 'propertyName', 'bookId', 'source',
    'checkIn', 'checkOut', 'nights', 'pax', 'room',
    'totalPrice', 'paid', 'balanceDue', 'policy',
    'checkInTime', 'checkOutTime', 'phone', 'senderEmail', 'guaranteeLink'
];

let activeEmailTemplateIdx = 0;
let lastFocusedTplFieldId = 'tpl-edit-body';

const escSetupHtml = str => String(str === null || str === undefined ? '' : str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');

export function updateEmailFromPreview() {
    const previewEl = document.getElementById('smtp-from-preview');
    if (!previewEl) return;
    const override = document.getElementById('prop-confirmation-email')?.value.trim().toLowerCase() || '';
    if (override && override.includes('@')) {
        previewEl.textContent = override;
        return;
    }
    const shortRaw = document.getElementById('prop-short')?.value.trim() || window.currentPropertyId || 'prop';
    const shortTag = shortRaw.toLowerCase().replace(/[^a-z0-9_-]/g, '');
    const smtpLogin = document.getElementById('prop-smtp-user')?.value.trim().toLowerCase() || '';
    const propContact = document.getElementById('prop-email')?.value.trim().toLowerCase() || '';
    const emailSrc = smtpLogin.includes('@') ? smtpLogin : propContact;
    const domain = emailSrc.includes('@') ? emailSrc.split('@')[1] : '';
    const localPrefix = domain && domain.endsWith('gmail.com') && smtpLogin.includes('@')
        ? smtpLogin.split('@')[0].split('+')[0]
        : 'info';
    if (domain && shortTag) {
        previewEl.textContent = `${localPrefix}+${shortTag}@${domain}`;
    } else if (emailSrc) {
        previewEl.textContent = emailSrc;
    } else {
        previewEl.textContent = 'Enter Gmail login above';
    }
}

export function updateSmtpSavedBadge(isSaved, smtpUserEmail = '') {
    const badge = document.getElementById('smtp-saved-badge');
    if (!badge) return;
    if (isSaved && smtpUserEmail) {
        badge.textContent = `Gmail Saved: ${smtpUserEmail}`;
        badge.className = 'px-2 py-0.5 rounded-full text-[9.5px] font-black uppercase border bg-emerald-100 text-emerald-800 border-emerald-300';
    } else {
        badge.textContent = 'Gmail: Not Set';
        badge.className = 'px-2 py-0.5 rounded-full text-[9.5px] font-black uppercase border bg-slate-100 text-slate-600 border-slate-300';
    }
}

export async function saveGmailConfigFromInputs(requireExplicitInput = false) {
    const propId = getActivePropertyId();
    const smtpUser = document.getElementById('prop-smtp-user')?.value.trim().toLowerCase() || '';
    const smtpAppPass = document.getElementById('prop-smtp-pass')?.value.trim() || '';
    const confirmationEmail = document.getElementById('prop-confirmation-email')?.value.trim().toLowerCase() || '';

    if (!smtpUser && !smtpAppPass) {
        if (requireExplicitInput) {
            throw new Error('Enter your Gmail / Workspace address and 16-character App Password first.');
        }
        return null;
    }

    const saveFn = httpsCallable(functions, 'savePropertyEmailConfig');
    const res = await saveFn({
        propertyId: propId,
        smtpUser,
        smtpAppPass,
        confirmationEmail
    });
    if (res.data?.ok) {
        const passEl = document.getElementById('prop-smtp-pass');
        if (passEl) passEl.value = '';
        updateSmtpSavedBadge(true, res.data.smtpUserDisplay || smtpUser);
        updateEmailFromPreview();
    }
    return res.data;
}

export async function saveAndTestPropertyEmail() {
    const btn = document.getElementById('btn-test-smtp-email');
    const resBox = document.getElementById('smtp-test-result');
    const propId = getActivePropertyId();
    const smtpUser = document.getElementById('prop-smtp-user')?.value.trim().toLowerCase() || '';
    const smtpAppPass = document.getElementById('prop-smtp-pass')?.value.trim() || '';
    const confirmationEmail = document.getElementById('prop-confirmation-email')?.value.trim().toLowerCase() || '';
    const testToEmail = document.getElementById('prop-smtp-test-to')?.value.trim().toLowerCase() || smtpUser;

    if (resBox) resBox.classList.add('hidden');
    if (btn) {
        btn.disabled = true;
        btn.innerHTML = '<span>Testing...</span>';
    }

    try {
        await saveGmailConfigFromInputs(true);
        const testFn = httpsCallable(functions, 'testPropertyEmailConfig');
        const res = await testFn({
            propertyId: propId,
            testToEmail,
            smtpUserOverride: smtpUser,
            smtpAppPassOverride: smtpAppPass,
            confirmationEmailOverride: confirmationEmail
        });
        const d = res.data || {};
        if (resBox) {
            resBox.textContent = `Sent test email to ${d.sentTo} (From: ${d.sentFrom})`;
            resBox.className = 'text-[10.5px] font-bold px-2.5 py-1 rounded border bg-emerald-50 text-emerald-800 border-emerald-300';
            resBox.classList.remove('hidden');
        }
    } catch (err) {
        if (resBox) {
            resBox.textContent = err?.message || 'Could not send test email.';
            resBox.className = 'text-[10.5px] font-bold px-2.5 py-1 rounded border bg-rose-50 text-rose-700 border-rose-300';
            resBox.classList.remove('hidden');
        }
    } finally {
        if (btn) {
            btn.disabled = false;
            btn.innerHTML = '<i data-lucide="send" size="11"></i> Save Gmail &amp; Send Test';
            if (window.lucide && typeof window.lucide.createIcons === 'function') window.lucide.createIcons();
        }
    }
}

export async function clearSavedSmtpCredentials() {
    const propId = getActivePropertyId();
    if (!propId) return;
    customAlert(
        'Clear Saved Gmail Credentials',
        'Remove the saved Gmail email and App Password for this property?',
        true,
        async () => {
            try {
                const saveFn = httpsCallable(functions, 'savePropertyEmailConfig');
                await saveFn({ propertyId: propId, action: 'clear' });
                const userEl = document.getElementById('prop-smtp-user');
                const passEl = document.getElementById('prop-smtp-pass');
                if (userEl) userEl.value = '';
                if (passEl) passEl.value = '';
                updateSmtpSavedBadge(false, '');
                updateEmailFromPreview();
                const resBox = document.getElementById('smtp-test-result');
                if (resBox) resBox.classList.add('hidden');
            } catch (err) {
                customAlert('Error', err?.message || 'Could not clear Gmail credentials.');
            }
        }
    );
}

export function syncAutoTemplateDropdowns() {
    const list = Array.isArray(window.emailTemplates) ? window.emailTemplates : [];
    const curStd = document.getElementById('prop-auto-tpl-std')?.dataset.savedVal ?? document.getElementById('prop-auto-tpl-std')?.value ?? window.currentPropertyConfig?.autoEmailTemplateId ?? '';
    const curEvt = document.getElementById('prop-auto-tpl-evt')?.dataset.savedVal ?? document.getElementById('prop-auto-tpl-evt')?.value ?? window.currentPropertyConfig?.autoEmailEventTemplateId ?? '';
    const curOta = document.getElementById('prop-auto-tpl-ota')?.dataset.savedVal ?? document.getElementById('prop-auto-tpl-ota')?.value ?? window.currentPropertyConfig?.autoEmailOtaTemplateId ?? '__SKIP__';

    const fillSelect = (id, extraOptions, currentVal) => {
        const sel = document.getElementById(id);
        if (!sel) return;
        sel.innerHTML = '';
        extraOptions.forEach(opt => {
            const o = document.createElement('option');
            o.value = opt.value;
            o.textContent = opt.label;
            sel.appendChild(o);
        });
        list.forEach(t => {
            const o = document.createElement('option');
            o.value = t.id;
            o.textContent = t.name || t.id;
            sel.appendChild(o);
        });
        sel.value = Array.from(sel.options).some(o => o.value === currentVal) ? currentVal : (extraOptions[0]?.value || '');
        delete sel.dataset.savedVal;
    };

    fillSelect('prop-auto-tpl-std', [{ value: '', label: 'Built-in Standard Confirmation' }], curStd);
    fillSelect('prop-auto-tpl-evt', [{ value: '', label: 'Same as Standard Dates' }], curEvt);
    fillSelect('prop-auto-tpl-ota', [
        { value: '__SKIP__', label: 'Do NOT auto-send to OTA proxies' },
        { value: '', label: 'Auto-convert Standard template (Plain Text)' }
    ], curOta);
}

export function selectEmailTemplate(idx) {
    const list = Array.isArray(window.emailTemplates) ? window.emailTemplates : [];
    if (list.length === 0) {
        activeEmailTemplateIdx = 0;
    } else {
        activeEmailTemplateIdx = Math.max(0, Math.min(list.length - 1, idx));
    }
    renderEmailTemplatesSection();
}

export function insertTemplateVariable(varName) {
    const target = document.getElementById(lastFocusedTplFieldId) || document.getElementById('tpl-edit-body');
    const list = Array.isArray(window.emailTemplates) ? window.emailTemplates : [];
    const tpl = list[activeEmailTemplateIdx];
    if (!target || !tpl) return;

    const token = `{{${varName}}}`;
    const start = target.selectionStart ?? target.value.length;
    const end = target.selectionEnd ?? target.value.length;
    target.value = target.value.slice(0, start) + token + target.value.slice(end);
    const nextPos = start + token.length;
    target.focus();
    try { target.setSelectionRange(nextPos, nextPos); } catch (_) {}

    if (target.id === 'tpl-edit-subject') tpl.subject = target.value;
    else if (target.id === 'tpl-edit-ota-body') tpl.otaPlainBody = target.value;
    else tpl.body = target.value;
}

export function addEmailTemplate() {
    window.emailTemplates = Array.isArray(window.emailTemplates) ? window.emailTemplates : [];
    const id = 'tpl_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 5);
    window.emailTemplates.push({
        id,
        name: `Custom Message ${window.emailTemplates.length + 1}`,
        badgeTarget: 'auto',
        subject: '{{propertyName}} - Booking #{{bookId}} ({{checkInShort}})',
        body: 'Hi {{firstName}},\n\nThank you for booking with {{propertyName}}!\n\nCheck-in: {{checkIn}} (from {{checkInTime}})\nCheck-out: {{checkOut}} (before {{checkOutTime}})\nBalance due: {{balanceDue}}\n\nBest regards,\n{{propertyName}}',
        otaPlainBody: '',
        stripLinksForProxy: true,
        includeSummaryBox: true,
        includeGuaranteeLink: false
    });
    activeEmailTemplateIdx = window.emailTemplates.length - 1;
    renderEmailTemplatesSection();
}

export function duplicateEmailTemplate(idx) {
    const list = Array.isArray(window.emailTemplates) ? window.emailTemplates : [];
    const src = list[idx];
    if (!src) return;
    const id = 'tpl_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 5);
    list.push({
        ...src,
        id,
        name: `${src.name || 'Template'} (Copy)`
    });
    activeEmailTemplateIdx = list.length - 1;
    renderEmailTemplatesSection();
}

export function deleteEmailTemplate(idx) {
    const list = Array.isArray(window.emailTemplates) ? window.emailTemplates : [];
    if (!list[idx]) return;
    list.splice(idx, 1);
    activeEmailTemplateIdx = Math.max(0, Math.min(idx, list.length - 1));
    renderEmailTemplatesSection();
}

export function loadStarterEmailTemplates() {
    const starters = [
        {
            id: 'tpl_std_confirm',
            name: 'Confirmation (Standard Dates)',
            badgeTarget: 'confirm_std',
            subject: 'Booking Confirmation - {{propertyName}} (#{{bookId}})',
            body: 'Hi {{firstName}},\n\nThank you for booking with {{propertyName}}! Your reservation is confirmed.\n\nRoom / Bed: {{room}} ({{nights}} night(s), {{pax}} guest(s))\nCheck-in: {{checkIn}} (from {{checkInTime}})\nCheck-out: {{checkOut}} (before {{checkOutTime}})\nBalance due on arrival: {{balanceDue}}\n\nReply directly to this email if you need arrival tips or have special requests.\n\nSee you soon,\n{{propertyName}}',
            otaPlainBody: 'Hi {{firstName}}, thank you for booking with {{propertyName}}! Ref #{{bookId}} is confirmed for {{checkInShort}} to {{checkOutShort}} ({{room}}). Check-in is from {{checkInTime}} and balance due is {{balanceDue}}. Let us know your arrival time!',
            stripLinksForProxy: true,
            includeSummaryBox: true,
            includeGuaranteeLink: false
        },
        {
            id: 'tpl_evt_confirm',
            name: 'Confirmation (Event / Peak Dates)',
            badgeTarget: 'confirm_peak',
            subject: 'Important Event Stay Confirmation - {{propertyName}} (#{{bookId}})',
            body: 'Hi {{firstName}},\n\nYour peak event dates at {{propertyName}} are confirmed!\n\nBecause your stay overlaps peak event dates, please review our check-in time (from {{checkInTime}}), deposit/payment terms ({{policy}}), and remaining balance ({{balanceDue}}).\n\nIf you plan to arrive late, please reply to let our front desk know so we keep your bed/room ready.\n\nWarm regards,\n{{propertyName}}',
            otaPlainBody: 'Hi {{firstName}}, your peak event stay at {{propertyName}} (#{{bookId}}) is confirmed for {{checkInShort}} to {{checkOutShort}}. Policy: {{policy}}. Balance: {{balanceDue}}. Please message us your expected arrival time.',
            stripLinksForProxy: true,
            includeSummaryBox: true,
            includeGuaranteeLink: false
        },
        {
            id: 'tpl_ota_proxy_plain',
            name: 'Booking.com / OTA Alias (Plain Text Only)',
            badgeTarget: 'auto',
            subject: 'Reservation Confirmed - {{propertyName}} (#{{bookId}})',
            body: 'Hi {{firstName}},\n\nThank you for reserving {{room}} at {{propertyName}} via {{source}}.\n\nCheck-in: {{checkInShort}} (from {{checkInTime}})\nCheck-out: {{checkOutShort}} (before {{checkOutTime}})\nTotal: {{totalPrice}} | Balance Due: {{balanceDue}}\n\nFeel free to message us your estimated arrival time.',
            otaPlainBody: 'Hi {{firstName}},\n\nThank you for reserving {{room}} at {{propertyName}} via {{source}}.\n\nCheck-in: {{checkInShort}} (from {{checkInTime}})\nCheck-out: {{checkOutShort}} (before {{checkOutTime}})\nTotal: {{totalPrice}} | Balance Due: {{balanceDue}}\n\nFeel free to message us your estimated arrival time.',
            stripLinksForProxy: true,
            includeSummaryBox: false,
            includeGuaranteeLink: false
        },
        {
            id: 'tpl_wrong_dates',
            name: 'Wrong Dates Check / Follow-up',
            badgeTarget: 'special',
            subject: 'Please Double-Check Your Dates - {{propertyName}} (#{{bookId}})',
            body: 'Hi {{firstName}},\n\nWe noticed your reservation #{{bookId}} is currently booked for {{checkInShort}} to {{checkOutShort}} ({{nights}} night(s)).\n\nJust wanted to double-check that these exact dates match your travel plans! If you intended different dates or need an extra night before/after, please reply to this message as soon as possible.\n\nBest regards,\n{{propertyName}}',
            otaPlainBody: 'Hi {{firstName}}, quick check on reservation #{{bookId}} at {{propertyName}}: you are currently booked for {{checkInShort}} to {{checkOutShort}} ({{nights}} nights). Please reply here if those dates need any adjustment.',
            stripLinksForProxy: true,
            includeSummaryBox: true,
            includeGuaranteeLink: false
        },
        {
            id: 'tpl_nonref_cancel',
            name: 'Non-Refundable Cancellation Policy Notice',
            badgeTarget: 'none',
            subject: 'Cancellation Notice (#{{bookId}}) - {{propertyName}}',
            body: 'Hi {{firstName}},\n\nWe received a cancellation update for reservation #{{bookId}} ({{checkInShort}} - {{checkOutShort}}).\n\nPlease note this reservation was booked under a {{policy}} rate ({{totalPrice}}). If you cancelled by mistake or want to discuss rebooking options, please reply to us directly.\n\nRegards,\n{{propertyName}}',
            otaPlainBody: 'Hi {{firstName}}, we received a cancellation notice for #{{bookId}} ({{checkInShort}} - {{checkOutShort}}). As this booking was under a {{policy}} rate ({{totalPrice}}), please message us here if you cancelled by mistake or wish to discuss options.',
            stripLinksForProxy: true,
            includeSummaryBox: false,
            includeGuaranteeLink: false
        }
    ];

    window.emailTemplates = Array.isArray(window.emailTemplates) ? window.emailTemplates : [];
    const existingIds = new Set(window.emailTemplates.map(t => t.id));
    let added = 0;
    starters.forEach(s => {
        if (!existingIds.has(s.id)) {
            window.emailTemplates.push({ ...s });
            added++;
        }
    });
    if (added === 0 && window.emailTemplates.length > 0) {
        customAlert('Already Loaded', 'All example templates are already in your template list.');
        return;
    }
    renderEmailTemplatesSection();
}

export function renderEmailTemplatesSection() {
    window.emailTemplates = Array.isArray(window.emailTemplates) ? window.emailTemplates : [];
    const list = window.emailTemplates;
    const listEl = document.getElementById('email-templates-list');
    const editorEl = document.getElementById('email-template-editor');
    if (!listEl || !editorEl) return;

    syncAutoTemplateDropdowns();
    updateEmailFromPreview();

    if (list.length === 0) {
        listEl.innerHTML = `<div class="p-4 text-center text-slate-400 text-[11px] font-semibold">No templates yet. Click <strong>Load Example Templates</strong> or <strong>+ New Template</strong>.</div>`;
        editorEl.innerHTML = `
            <div class="h-full flex flex-col items-center justify-center text-center p-6 text-slate-400 space-y-2">
                <i data-lucide="file-text" size="28" class="text-slate-300"></i>
                <div class="text-xs font-bold text-slate-600">Create reusable messages for your team</div>
                <p class="text-[11px] max-w-sm">Build templates for Peak Events, Standard Dates, Booking.com plain-text aliases, Wrong Dates checks, or Non-Refundable cancellations.</p>
                <button type="button" onclick="window.loadStarterEmailTemplates()" class="btn-setup-continue !text-[10.5px] !py-1.5 !px-3 mt-1">
                    Load 5 Example Templates
                </button>
            </div>`;
        if (window.lucide && typeof window.lucide.createIcons === 'function') window.lucide.createIcons();
        return;
    }

    if (activeEmailTemplateIdx >= list.length) activeEmailTemplateIdx = 0;
    listEl.innerHTML = list.map((tpl, idx) => {
        const active = idx === activeEmailTemplateIdx;
        return `
            <button type="button" onclick="window.selectEmailTemplate(${idx})"
                class="w-full text-left px-2.5 py-2 rounded-md border transition-colors cursor-pointer ${active ? 'bg-indigo-600 text-white border-indigo-700 shadow-xs' : 'bg-white text-slate-700 border-slate-200 hover:bg-indigo-50'}">
                <div class="font-black text-[11px] truncate">${escSetupHtml(tpl.name || 'Untitled Template')}</div>
                <div class="text-[9.5px] truncate mt-0.5 ${active ? 'text-indigo-100' : 'text-slate-400'}">${escSetupHtml(tpl.subject || '')}</div>
            </button>`;
    }).join('');

    const tpl = list[activeEmailTemplateIdx];
    const chipHtml = EMAIL_TEMPLATE_VARIABLES.map(v =>
        `<button type="button" onclick="window.insertTemplateVariable('${v}')" class="px-1.5 py-0.5 rounded bg-slate-100 hover:bg-indigo-100 text-slate-700 hover:text-indigo-800 border border-slate-300 font-mono text-[9.5px] font-bold cursor-pointer">+ {{${v}}}</button>`
    ).join('');

    editorEl.innerHTML = `
        <div class="flex flex-wrap items-center justify-between gap-2 pb-2 border-b border-slate-200">
            <span class="text-[10.5px] font-black uppercase text-indigo-900">Editing Template</span>
            <div class="flex items-center gap-1.5">
                <button type="button" onclick="window.duplicateEmailTemplate(${activeEmailTemplateIdx})" class="px-2 py-0.5 rounded border border-slate-300 text-slate-600 hover:bg-slate-100 text-[9.5px] font-black uppercase cursor-pointer">Duplicate</button>
                <button type="button" onclick="window.deleteEmailTemplate(${activeEmailTemplateIdx})" class="px-2 py-0.5 rounded border border-rose-300 text-rose-600 hover:bg-rose-50 text-[9.5px] font-black uppercase cursor-pointer">Delete</button>
            </div>
        </div>
        <div class="grid grid-cols-1 sm:grid-cols-2 gap-2">
            <div>
                <label class="label-base">Template Name</label>
                <input type="text" id="tpl-edit-name" value="${escSetupHtml(tpl.name)}" class="table-input font-bold">
            </div>
            <div>
                <label class="label-base">PMS Calendar Badge Updated On Send</label>
                <select id="tpl-edit-badge" class="table-input font-bold">
                    <option value="auto" ${(tpl.badgeTarget || 'auto') === 'auto' ? 'selected' : ''}>Auto Confirm (Event vs Standard)</option>
                    <option value="confirm_std" ${tpl.badgeTarget === 'confirm_std' ? 'selected' : ''}>Confirm: Standard (Not Event)</option>
                    <option value="confirm_peak" ${tpl.badgeTarget === 'confirm_peak' ? 'selected' : ''}>Confirm: Event / Peak</option>
                    <option value="prepost" ${tpl.badgeTarget === 'prepost' ? 'selected' : ''}>Pre / Post Sent</option>
                    <option value="special" ${tpl.badgeTarget === 'special' ? 'selected' : ''}>Special Sent</option>
                    <option value="none" ${tpl.badgeTarget === 'none' ? 'selected' : ''}>Do Not Change Badge</option>
                </select>
            </div>
        </div>
        <div>
            <label class="label-base">Email Subject</label>
            <input type="text" id="tpl-edit-subject" value="${escSetupHtml(tpl.subject)}" class="table-input font-bold">
        </div>
        <div>
            <span class="label-base block mb-1">Click to Insert Booking Variables</span>
            <div class="flex flex-wrap gap-1">${chipHtml}</div>
        </div>
        <div>
            <label class="label-base">Main Email Message (HTML Card Format for Regular Emails)</label>
            <textarea id="tpl-edit-body" rows="6" class="table-input font-medium text-[11px] leading-relaxed resize-y">${escSetupHtml(tpl.body)}</textarea>
        </div>
        <div class="flex flex-wrap gap-4 py-1">
            <label class="flex items-center gap-1.5 text-[10.5px] font-bold text-slate-700 cursor-pointer select-none">
                <input type="checkbox" id="tpl-edit-summary" ${tpl.includeSummaryBox !== false ? 'checked' : ''} class="rounded border-slate-300 text-indigo-600">
                <span>Include Reservation Summary Box</span>
            </label>
            <label class="flex items-center gap-1.5 text-[10.5px] font-bold text-slate-700 cursor-pointer select-none">
                <input type="checkbox" id="tpl-edit-card-link" ${tpl.includeGuaranteeLink ? 'checked' : ''} class="rounded border-slate-300 text-indigo-600">
                <span>Include Stripe Card Guarantee Link (regular emails only)</span>
            </label>
        </div>
        <div class="border border-amber-200 bg-amber-50/70 rounded-md p-2.5 space-y-2">
            <label class="flex items-center gap-1.5 text-[10.5px] font-black text-amber-950 cursor-pointer select-none">
                <input type="checkbox" id="tpl-edit-strip-links" ${tpl.stripLinksForProxy !== false ? 'checked' : ''} class="rounded border-amber-400 text-amber-600">
                <span>Booking.com / OTA Alias Mode: Send Pure Plain Text &amp; Strip All HTML/Links</span>
            </label>
            <div>
                <label class="label-base text-amber-900">Optional Separate Message for OTA Alias Emails (leave blank to auto-convert main message)</label>
                <textarea id="tpl-edit-ota-body" rows="3" placeholder="Plain-text message with no links for @guest.booking.com / Agoda aliases..." class="table-input font-medium text-[11px] bg-white resize-y">${escSetupHtml(tpl.otaPlainBody || '')}</textarea>
            </div>
        </div>
    `;

    const bindTrack = (id, handler) => {
        const el = document.getElementById(id);
        if (!el) return;
        el.addEventListener('focus', () => { lastFocusedTplFieldId = id; });
        el.addEventListener('input', handler);
        el.addEventListener('change', handler);
    };

    bindTrack('tpl-edit-name', e => {
        tpl.name = e.target.value;
        const activeBtnTitle = listEl.children[activeEmailTemplateIdx]?.querySelector('div:first-child');
        if (activeBtnTitle) activeBtnTitle.textContent = tpl.name || 'Untitled Template';
        syncAutoTemplateDropdowns();
    });
    bindTrack('tpl-edit-badge', e => { tpl.badgeTarget = e.target.value; });
    bindTrack('tpl-edit-subject', e => {
        tpl.subject = e.target.value;
        const activeBtnSub = listEl.children[activeEmailTemplateIdx]?.querySelector('div:nth-child(2)');
        if (activeBtnSub) activeBtnSub.textContent = tpl.subject || '';
    });
    bindTrack('tpl-edit-body', e => { tpl.body = e.target.value; });
    bindTrack('tpl-edit-summary', e => { tpl.includeSummaryBox = e.target.checked; });
    bindTrack('tpl-edit-card-link', e => { tpl.includeGuaranteeLink = e.target.checked; });
    bindTrack('tpl-edit-strip-links', e => { tpl.stripLinksForProxy = e.target.checked; });
    bindTrack('tpl-edit-ota-body', e => { tpl.otaPlainBody = e.target.value; });

    if (window.lucide && typeof window.lucide.createIcons === 'function') window.lucide.createIcons();
}

if (typeof window !== 'undefined') {
    window.normalizePaymentMethods = normalizePaymentMethods;
    window.sortPaymentMethods = sortPaymentMethods;
    window.toggleCardSection = toggleCardSection;
    window.updateLogoPreview = updateLogoPreview;
    window.resetLogosToDefault = resetLogosToDefault;
    window.handleLogoFileUpload = handleLogoFileUpload;
    window.renderPaymentMethodsTable = renderPaymentMethodsTable;
    window.toggleOtaChannel = toggleOtaChannel;
    window.archivePaymentMethodRow = archivePaymentMethodRow;
    window.reactivatePaymentMethodRow = reactivatePaymentMethodRow;
    window.toggleArchivedPaymentRows = toggleArchivedPaymentRows;
    window.openAddOtaPaymentModal = openAddOtaPaymentModal;
    window.closeAddOtaPaymentModal = closeAddOtaPaymentModal;
    window.confirmAddOtaPayment = confirmAddOtaPayment;
    window.addCustomOtaChannelPair = openAddOtaPaymentModal;
    window.restoreDefaultAddonsAndPayments = restoreDefaultAddonsAndPayments;
    window.renderAddonsTable = renderAddonsTable;
    window.moveAddonRow = moveAddonRow;
    window.addBlankAddonRow = addBlankAddonRow;
    window.deleteAddonRow = deleteAddonRow;
    window.updateEmailFromPreview = updateEmailFromPreview;
    window.updateSmtpSavedBadge = updateSmtpSavedBadge;
    window.saveGmailConfigFromInputs = saveGmailConfigFromInputs;
    window.saveAndTestPropertyEmail = saveAndTestPropertyEmail;
    window.clearSavedSmtpCredentials = clearSavedSmtpCredentials;
    window.syncAutoTemplateDropdowns = syncAutoTemplateDropdowns;
    window.selectEmailTemplate = selectEmailTemplate;
    window.insertTemplateVariable = insertTemplateVariable;
    window.addEmailTemplate = addEmailTemplate;
    window.duplicateEmailTemplate = duplicateEmailTemplate;
    window.deleteEmailTemplate = deleteEmailTemplate;
    window.loadStarterEmailTemplates = loadStarterEmailTemplates;
    window.renderEmailTemplatesSection = renderEmailTemplatesSection;
}

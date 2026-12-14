// ==========================================================================
// core/nav.js - Self-Mounting Universal Header, Admin Lock & Split Screen
// Wild & Wandering Property Management System
// ==========================================================================

import { loadPropertiesCatalog, getActivePropertyId, switchProperty } from './properties.js';

const DEFAULT_BRAND_LOGO = "../gfx/WWicon.png";

// --- Resolve Root Asset Path Relative to Current Subdirectory ---
function resolveRootAsset(url, fallback = DEFAULT_BRAND_LOGO) {
    const raw = (url && String(url).trim()) ? String(url).trim() : fallback;
    const isSubdir = /\/(V[1-4]|LIVE)\//i.test(window.location.pathname);
    if (isSubdir && /^(gfx|pics)\//i.test(raw)) {
        return `../${raw}`;
    }
    return raw;
}

// --- Apply Active Property Favicon ---
export function applyPropertyFavicon(iconUrl) {
    const href = resolveRootAsset(iconUrl, DEFAULT_BRAND_LOGO);
    let iconLink = document.querySelector("link[rel='icon']");
    if (!iconLink) {
        iconLink = document.createElement('link');
        iconLink.rel = 'icon';
        document.head.appendChild(iconLink);
    }
    iconLink.href = href;

    let appleLink = document.querySelector("link[rel='apple-touch-icon']");
    if (!appleLink) {
        appleLink = document.createElement('link');
        appleLink.rel = 'apple-touch-icon';
        document.head.appendChild(appleLink);
    }
    appleLink.href = href;
}

// --- Navigate Between Apps Preserving Active Property ---
export function navigateToApp(appName, event) {
    const curProp = getActivePropertyId();
    const targetUrl = `${appName}.html?p=${curProp}`;
    if (event) {
        if (event.metaKey || event.ctrlKey || event.shiftKey || event.button === 1) return;
        if (event.altKey) {
            event.preventDefault();
            window.open(targetUrl, '_blank');
            return;
        }
        event.preventDefault();
    }
    window.location.href = targetUrl;
}

// --- Toggle Property Switcher Dropdown ---
export function togglePropertyPicker() {
    const dropdown = document.getElementById('property-picker-dropdown');
    if (!dropdown) return;
    const isHidden = dropdown.classList.contains('hidden');
    if (isHidden) {
        renderPropertyPickerList();
        dropdown.classList.remove('hidden');
    } else {
        dropdown.classList.add('hidden');
    }
}

// --- Check Cross-Tab Admin Lock State ---
function isAdminUnlocked() {
    try {
        return localStorage.getItem('ww_admin_unlocked') === 'true';
    } catch (e) {
        return false;
    }
}

// --- Self-Mounted In-Page Admin Password Modal (Safe inside sandboxed iframes) ---
function closeAdminLoginModal() {
    const modal = document.getElementById('ww-admin-login-modal');
    if (modal) {
        modal.classList.add('hidden');
        modal.style.display = 'none';
    }
}

function openAdminLoginModal(activeCfg) {
    let modal = document.getElementById('ww-admin-login-modal');
    if (!modal) {
        modal = document.createElement('div');
        modal.id = 'ww-admin-login-modal';
        modal.className = 'hidden fixed inset-0 z-[99999] bg-slate-900/60 backdrop-blur-xs flex items-center justify-center p-4';
        modal.innerHTML = `
            <div class="bg-white rounded-xl shadow-2xl max-w-xs w-full overflow-hidden border border-slate-300 text-xs">
                <div class="bg-slate-900 text-white px-3.5 py-2.5 font-black uppercase flex justify-between items-center">
                    <span class="flex items-center gap-1.5 tracking-wide"><i data-lucide="shield" class="!w-3.5 !h-3.5 text-indigo-400"></i> Admin Access</span>
                    <button type="button" id="ww-admin-close-btn" class="text-slate-400 hover:text-white text-base leading-none cursor-pointer">&times;</button>
                </div>
                <form id="ww-admin-login-form" class="p-4 space-y-3">
                    <div>
                        <label for="ww-admin-pass-input" class="block text-[10px] font-black uppercase text-slate-500 mb-1">Admin Password</label>
                        <input id="ww-admin-pass-input" type="password" autocomplete="current-password" placeholder="Enter password" class="w-full px-2.5 py-2 border border-slate-300 rounded-lg text-xs font-bold text-slate-800 focus:outline-none focus:ring-2 focus:ring-indigo-500 focus:border-indigo-500" required />
                        <p id="ww-admin-pass-hint" class="hidden mt-1 text-[10px] font-semibold text-slate-400">Default password: admin123</p>
                        <p id="ww-admin-login-error" class="hidden mt-1.5 text-[11px] font-bold text-rose-600">Incorrect password. Please try again.</p>
                    </div>
                    <div class="pt-2 border-t border-slate-100 flex justify-end gap-2">
                        <button type="button" id="ww-admin-cancel-btn" class="px-3 py-1.5 bg-slate-200 hover:bg-slate-300 text-slate-700 font-bold uppercase rounded cursor-pointer text-[10px]">Cancel</button>
                        <button type="submit" class="px-4 py-1.5 bg-indigo-600 hover:bg-indigo-700 text-white font-black uppercase rounded shadow-xs cursor-pointer text-[10px]">Unlock</button>
                    </div>
                </form>
            </div>
        `;
        document.body.appendChild(modal);

        modal.addEventListener('click', (e) => {
            if (e.target === modal) closeAdminLoginModal();
            e.stopPropagation();
        });
        document.getElementById('ww-admin-close-btn')?.addEventListener('click', closeAdminLoginModal);
        document.getElementById('ww-admin-cancel-btn')?.addEventListener('click', closeAdminLoginModal);
        document.addEventListener('keydown', (e) => {
            if (e.key === 'Escape' && !modal.classList.contains('hidden')) {
                closeAdminLoginModal();
            }
        });
    }

    const hintEl = document.getElementById('ww-admin-pass-hint');
    const errEl = document.getElementById('ww-admin-login-error');
    const inputEl = document.getElementById('ww-admin-pass-input');
    const formEl = document.getElementById('ww-admin-login-form');

    if (hintEl) hintEl.classList.toggle('hidden', Boolean(activeCfg?.adminPassword));
    if (errEl) errEl.classList.add('hidden');
    if (inputEl) inputEl.value = '';

    if (formEl) {
        formEl.onsubmit = (e) => {
            e.preventDefault();
            const props = window.availableProperties || [];
            const curProp = getActivePropertyId();
            const latestCfg = window.currentPropertyConfig || props.find(p => p.id.toLowerCase() === curProp.toLowerCase()) || activeCfg || {};
            const validPass = latestCfg.adminPassword || 'admin123';
            const entered = inputEl ? inputEl.value : '';

            if (entered === validPass) {
                try { localStorage.setItem('ww_admin_unlocked', 'true'); } catch (err) {}
                closeAdminLoginModal();
                renderAdminMenu();
                const menu = document.getElementById('admin-dropdown-menu');
                if (menu) menu.classList.remove('hidden');
            } else {
                if (errEl) errEl.classList.remove('hidden');
                if (inputEl) {
                    inputEl.focus();
                    inputEl.select();
                }
            }
        };
    }

    modal.classList.remove('hidden');
    modal.style.display = 'flex';
    if (window.lucide && typeof window.lucide.createIcons === 'function') window.lucide.createIcons();
    setTimeout(() => inputEl?.focus(), 10);
}

// --- Toggle Admin Menu or Open Unlock Modal ---
export function toggleAdminMenu() {
    if (!isAdminUnlocked()) {
        const props = window.availableProperties || [];
        const curProp = getActivePropertyId();
        const activeCfg = window.currentPropertyConfig || props.find(p => p.id.toLowerCase() === curProp.toLowerCase()) || {};
        openAdminLoginModal(activeCfg);
        return;
    }
    const menu = document.getElementById('admin-dropdown-menu');
    if (menu) menu.classList.toggle('hidden');
}

// --- Lock Admin Session Across All Open Tabs ---
export function lockAdmin() {
    try { localStorage.removeItem('ww_admin_unlocked'); } catch (e) {}
    closeSplitScreen();
    renderAdminMenu();
    if (/\/(cm|accounting|setup)\.html/i.test(window.location.pathname)) {
        window.location.href = `pms.html?p=${getActivePropertyId()}`;
    }
}

// --- Open Side-by-Side Split Screen Overlay Inside Current Window ---
export function openSplitScreen(leftApp = 'cm', rightApp = 'pms') {
    const menu = document.getElementById('admin-dropdown-menu');
    if (menu) menu.classList.add('hidden');

    let overlay = document.getElementById('ww-split-overlay');
    if (!overlay) {
        overlay = document.createElement('div');
        overlay.id = 'ww-split-overlay';
        overlay.className = 'fixed inset-0 z-[9000] bg-slate-900 flex flex-col';
        document.body.appendChild(overlay);
    }

    const curProp = getActivePropertyId();
    const options = [
        { val: 'cm', label: 'Channel Manager' },
        { val: 'pms', label: 'Front Desk PMS' },
        { val: 'accounting', label: 'Accounting' },
        { val: 'setup', label: 'Setup' }
    ];

    const buildOpts = (sel) => options.map(o => `<option value="${o.val}" ${o.val === sel ? 'selected' : ''}>${o.label}</option>`).join('');

    overlay.innerHTML = `
        <div class="bg-slate-900 text-white px-3 py-1.5 flex items-center justify-between border-b border-slate-700 text-xs shrink-0">
            <div class="flex items-center gap-2">
                <span class="font-black uppercase tracking-wider text-indigo-300 flex items-center gap-1"><i data-lucide="columns-2" class="!w-3.5 !h-3.5"></i> Split Workspace</span>
                <select onchange="document.getElementById('split-frame-left').src = this.value + '.html?p=${curProp}&split=1'" class="bg-slate-800 text-white border border-slate-600 rounded px-1.5 py-0.5 text-[11px] font-bold uppercase cursor-pointer">
                    ${buildOpts(leftApp)}
                </select>
                <span class="text-slate-500 font-black">|</span>
                <select onchange="document.getElementById('split-frame-right').src = this.value + '.html?p=${curProp}&split=1'" class="bg-slate-800 text-white border border-slate-600 rounded px-1.5 py-0.5 text-[11px] font-bold uppercase cursor-pointer">
                    ${buildOpts(rightApp)}
                </select>
            </div>
            <button type="button" onclick="window.closeSplitScreen()" class="px-2.5 py-1 bg-rose-600 hover:bg-rose-700 text-white rounded font-black text-[10px] uppercase cursor-pointer flex items-center gap-1">
                <i data-lucide="x" class="!w-3 !h-3"></i> Exit Split
            </button>
        </div>
        <div class="flex-1 flex min-h-0">
            <iframe id="split-frame-left" src="${leftApp}.html?p=${curProp}&split=1" class="w-1/2 h-full border-r-2 border-slate-800 bg-white"></iframe>
            <iframe id="split-frame-right" src="${rightApp}.html?p=${curProp}&split=1" class="w-1/2 h-full bg-white"></iframe>
        </div>
    `;
    overlay.classList.remove('hidden');
    if (window.lucide && typeof window.lucide.createIcons === 'function') window.lucide.createIcons();
}

// --- Close Split Screen Overlay ---
export function closeSplitScreen() {
    const overlay = document.getElementById('ww-split-overlay');
    if (overlay) overlay.classList.add('hidden');
}

// --- Render Admin Button / Dropdown ---
function renderAdminMenu() {
    const container = document.getElementById('nav-admin-wrapper');
    if (!container) return;
    const curProp = getActivePropertyId();

   if (isAdminUnlocked()) {
        const tipsOn = typeof window.isTrainingTipsEnabled === 'function' ? window.isTrainingTipsEnabled() : (localStorage.getItem('ww_training_tips') !== 'false');
        container.innerHTML = `
            <button type="button" onclick="window.toggleAdminMenu()" class="px-2 py-1 rounded text-[11px] font-black uppercase flex items-center gap-1 transition-colors bg-indigo-50 text-indigo-700 border border-indigo-200 shadow-2xs cursor-pointer">
                <i data-lucide="shield-check" class="!w-3 !h-3"></i> Admin ▾
            </button>
            <div id="admin-dropdown-menu" class="absolute right-0 top-full mt-1.5 w-52 bg-white border-2 border-slate-800 rounded-lg shadow-xl z-[150] hidden overflow-hidden flex flex-col">
                <a href="cm.html?p=${curProp}" class="px-3 py-2 text-xs font-black uppercase text-slate-700 hover:bg-slate-100 border-b border-slate-100 flex items-center gap-2"><i data-lucide="calendar" class="!w-3.5 !h-3.5 text-indigo-600"></i> Chan. Mgr</a>
                <a href="accounting.html?p=${curProp}" class="px-3 py-2 text-xs font-black uppercase text-slate-700 hover:bg-slate-100 border-b border-slate-100 flex items-center gap-2"><i data-lucide="bar-chart-3" class="!w-3.5 !h-3.5 text-emerald-600"></i> Accounting</a>
                <a href="setup.html?p=${curProp}" class="px-3 py-2 text-xs font-black uppercase text-slate-700 hover:bg-slate-100 border-b border-slate-100 flex items-center gap-2"><i data-lucide="settings" class="!w-3.5 !h-3.5 text-slate-600"></i> Setup</a>
                <button type="button" onclick="window.openSplitScreen('cm', 'pms')" class="px-3 py-2 text-xs font-black uppercase text-indigo-700 hover:bg-indigo-50 border-b border-slate-100 text-left flex items-center gap-2 cursor-pointer"><i data-lucide="columns-2" class="!w-3.5 !h-3.5"></i> Split Screen</button>
                <button type="button" onclick="window.setTrainingTipsEnabled?.(${!tipsOn}); this.querySelector('span').innerText = 'Tips: ${!tipsOn ? 'ON' : 'OFF'}';" class="px-3 py-2 text-xs font-black uppercase text-amber-800 hover:bg-amber-50 border-b border-slate-100 text-left flex items-center gap-2 cursor-pointer"><i data-lucide="help-circle" class="!w-3.5 !h-3.5 text-amber-600"></i> <span>Tips: ${tipsOn ? 'ON' : 'OFF'}</span></button>
                <button type="button" onclick="window.lockAdmin()" class="px-3 py-2 text-xs font-black uppercase text-rose-600 hover:bg-rose-50 text-left flex items-center gap-2 cursor-pointer"><i data-lucide="lock" class="!w-3.5 !h-3.5"></i> Lock</button>
            </div>
        `;
    } else {
        container.innerHTML = `
            <button type="button" onclick="window.toggleAdminMenu()" class="px-2 py-1 rounded text-[11px] font-black uppercase flex items-center gap-1 transition-colors text-slate-500 hover:bg-slate-100 border border-transparent cursor-pointer">
                <i data-lucide="shield" class="!w-3 !h-3"></i> Admin
            </button>
        `;
    }
    if (window.lucide && typeof window.lucide.createIcons === 'function') window.lucide.createIcons();
}

// --- Render Property Switcher List ---
export function renderPropertyPickerList() {
    const container = document.getElementById('property-picker-list');
    if (!container) return;

    const props = window.availableProperties || [];
    const curProp = getActivePropertyId();

    if (props.length === 0) {
        container.innerHTML = `<div class="p-3 text-xs text-slate-400 font-bold text-center">Loading properties from database...</div>`;
        return;
    }

    container.innerHTML = props.map(p => {
        const isSel = p.id.toLowerCase() === curProp.toLowerCase();
        return `
            <button type="button" onclick="window.switchProperty('${p.id}')" class="w-full text-left px-3 py-2 rounded text-xs font-bold uppercase transition-colors flex items-center justify-between cursor-pointer ${
                isSel ? 'bg-indigo-600 text-white font-black shadow-xs' : 'text-slate-700 hover:bg-slate-100'
            }">
                <div class="flex flex-col">
                    <span>${p.name || p.id}</span>
                    <span class="text-[9px] ${isSel ? 'text-indigo-200' : 'text-slate-400'} font-mono">${(p.short || p.id).toUpperCase()}</span>
                </div>
                ${isSel ? '<span class="text-xs font-black">✓</span>' : ''}
            </button>
        `;
    }).join('');

    if (window.lucide && typeof window.lucide.createIcons === 'function') window.lucide.createIcons();
}

// --- Mount Universal Header ---
export function mountNav() {
    const container = document.getElementById('app-nav');
    if (!container) return;

    if (container.querySelector('header')) {
        window.currentPropertyId = getActivePropertyId();
        updateNavBrandLogo();
        return;
    }

    if (window.self !== window.top && new URLSearchParams(window.location.search).get('split') === '1') {
        container.style.display = 'none';
        return;
    }

    const currentApp = container.dataset.app || '';
    const curProp = getActivePropertyId();
    window.currentPropertyId = curProp;

    const centerSlot = document.getElementById('nav-center-slot');
    const rightSlot = document.getElementById('nav-right-slot');

    const header = document.createElement('header');
    header.className = "bg-white px-2 py-1 sm:py-1.5 rounded-none sm:rounded-lg shadow-xs border-b sm:border border-slate-200 mb-1 flex flex-wrap md:flex-nowrap items-center justify-between gap-1.5 shrink-0 z-50 unselectable w-full";

    const leftDiv = document.createElement('div');
    leftDiv.className = "flex items-center gap-2 shrink-0 min-w-0 order-1";
    leftDiv.innerHTML = `
        <div class="relative min-w-0">
            <button type="button" onclick="window.togglePropertyPicker()" data-tip="nav.switchProp" class="flex items-center hover:opacity-80 transition-opacity cursor-pointer bg-transparent border-none p-0">
                <img id="main-brand-logo" src="${DEFAULT_BRAND_LOGO}" alt="Property Logo" class="h-7 sm:h-9 object-contain">
            </button>
            <div id="property-picker-dropdown" class="absolute left-0 top-full mt-2 w-64 bg-white border-2 border-slate-800 rounded-xl shadow-2xl z-[150] hidden overflow-hidden">
                <div class="bg-slate-900 text-white text-[10px] font-black uppercase px-3 py-2 flex justify-between items-center">
                    <span class="flex items-center gap-1.5"><i data-lucide="building-2" size="12" class="text-indigo-400"></i> Switch Property</span>
                    <button type="button" onclick="window.togglePropertyPicker()" class="text-slate-400 hover:text-white cursor-pointer"><i data-lucide="x" size="14"></i></button>
                </div>
                <div id="property-picker-list" class="p-1 space-y-0.5 max-h-64 overflow-y-auto"></div>
            </div>
        </div>
    `;
    header.appendChild(leftDiv);

    if (centerSlot) {
        centerSlot.classList.add('order-3', 'md:order-2', 'w-full', 'md:w-auto', 'justify-between', 'md:justify-start', 'border-t', 'border-slate-100', 'md:border-0', 'pt-1', 'md:pt-0');
        header.appendChild(centerSlot);
    }

    const rightWrapper = document.createElement('div');
    rightWrapper.className = "flex flex-wrap md:flex-nowrap items-center justify-end gap-1 sm:gap-1.5 ml-auto order-2 md:order-3 min-w-0";

    const navLinks = document.createElement('nav');
    navLinks.className = "flex items-center gap-0.5";

    const isPms = currentApp === 'pms';
    navLinks.innerHTML = `
        <a href="pms.html?p=${curProp}" onclick="window.navigateToApp('pms', event)" data-tip="nav.pms" class="px-1.5 sm:px-2 py-1 rounded text-[11px] font-black uppercase flex items-center gap-1 transition-colors ${isPms ? 'bg-indigo-50 text-indigo-700 border border-indigo-200 shadow-2xs' : 'text-slate-600 hover:bg-slate-100 border border-transparent'}">
            <i data-lucide="layout-grid" class="!w-3 !h-3"></i><span class="hidden sm:inline">PMS</span>
        </a>
        <div class="flex items-center bg-slate-100 rounded border border-slate-200 p-0.5 mx-0.5">
            <a href="scan.html?p=${curProp}" onclick="window.navigateToApp('scan', event)" data-tip="nav.scan" class="px-1 sm:px-1.5 py-0.5 rounded text-[11px] font-black uppercase flex items-center text-slate-600 hover:text-slate-900 hover:bg-white transition-colors">
                <i data-lucide="camera" class="!w-3.5 !h-3.5"></i>
            </a>
            <div class="w-[1px] h-3 bg-slate-300 mx-0.5"></div>
            <a href="tm30.html?p=${curProp}" onclick="window.navigateToApp('tm30', event)" data-tip="nav.tm30" class="px-1 sm:px-1.5 py-0.5 rounded text-[9.5px] sm:text-[10px] font-black uppercase text-slate-600 hover:text-slate-900 hover:bg-white transition-colors">
                TM30
            </a>
        </div>
        <div id="nav-admin-wrapper" data-tip="nav.admin" class="relative"></div>
    `;

    rightWrapper.appendChild(navLinks);
    if (rightSlot) rightWrapper.appendChild(rightSlot);
    header.appendChild(rightWrapper);

    container.appendChild(header);

    document.addEventListener('click', (e) => {
        const dd = document.getElementById('property-picker-dropdown');
        const logoBtn = document.getElementById('main-brand-logo')?.closest('button');
        if (dd && !dd.classList.contains('hidden')) {
            if (!dd.contains(e.target) && (!logoBtn || !logoBtn.contains(e.target))) dd.classList.add('hidden');
        }
        const aMenu = document.getElementById('admin-dropdown-menu');
        const aBtn = document.getElementById('nav-admin-wrapper');
        if (aMenu && !aMenu.classList.contains('hidden')) {
            if (!aMenu.contains(e.target) && (!aBtn || !aBtn.contains(e.target))) aMenu.classList.add('hidden');
        }
    });

    // Keep Admin lock state synced live across all open tabs
    window.addEventListener('storage', (e) => {
        if (e.key === 'ww_admin_unlocked') {
            renderAdminMenu();
            if (e.newValue !== 'true' && /\/(cm|accounting|setup)\.html/i.test(window.location.pathname)) {
                window.location.href = `pms.html?p=${getActivePropertyId()}`;
            }
        }
    });

    if (window.lucide && typeof window.lucide.createIcons === 'function') window.lucide.createIcons();

    loadPropertiesCatalog().then(props => {
        if (Array.isArray(props) && props.length > 0) {
            window.availableProperties = props;
            updateNavBrandLogo();
            const dd = document.getElementById('property-picker-dropdown');
            if (dd && !dd.classList.contains('hidden')) renderPropertyPickerList();
        }
        renderAdminMenu();
    });
}

function updateNavBrandLogo() {
    const curProp = getActivePropertyId();
    const props = window.availableProperties || [];
    const active = props.find(p => p.id.toLowerCase() === curProp.toLowerCase());
    const activeIcon = resolveRootAsset(active?.iconUrl || active?.logoUrl, DEFAULT_BRAND_LOGO);
    const logoEl = document.getElementById('main-brand-logo');
    if (logoEl) logoEl.src = activeIcon;
    applyPropertyFavicon(activeIcon);
}

if (typeof window !== 'undefined') {
    window.navigateToApp = navigateToApp;
    window.togglePropertyPicker = togglePropertyPicker;
    window.renderPropertyPickerList = renderPropertyPickerList;
    window.switchProperty = switchProperty;
    window.applyPropertyFavicon = applyPropertyFavicon;
    window.mountNav = mountNav;
    window.toggleAdminMenu = toggleAdminMenu;
    window.lockAdmin = lockAdmin;
    window.openSplitScreen = openSplitScreen;
    window.closeSplitScreen = closeSplitScreen;
}

if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', mountNav);
} else {
    mountNav();
}

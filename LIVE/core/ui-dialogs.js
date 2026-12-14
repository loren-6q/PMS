// ==========================================================================
// core/ui-dialogs.js - Universal Custom In-Page Modals & Alerts
// Wild & Wandering Property Management System
// ==========================================================================

let activeConfirmCallback = null;
let activeSecondaryCallback = null;

function ensureDialogElements() {
    let modal = document.getElementById('ww-universal-dialog-modal');
    if (!modal) {
        modal = document.createElement('div');
        modal.id = 'ww-universal-dialog-modal';
        modal.className = "hidden fixed inset-0 z-[99999] bg-slate-900/60 backdrop-blur-xs flex items-center justify-center p-4 select-none";
        modal.innerHTML = `
            <div class="bg-white rounded-xl shadow-2xl max-w-sm w-full overflow-hidden border border-slate-300 text-xs animate-in fade-in zoom-in-95 duration-150">
                <div class="bg-slate-900 text-white p-3 font-black uppercase flex justify-between items-center">
                    <span id="ww-dialog-title" class="tracking-wide">Alert</span>
                    <button type="button" onclick="window.closeCustomDialog()" class="text-slate-400 hover:text-white text-base leading-none cursor-pointer">&times;</button>
                </div>
                <div class="p-4 space-y-3">
                    <p id="ww-dialog-msg" class="font-bold text-slate-700 leading-relaxed whitespace-pre-line"></p>
                    <div class="pt-2 border-t border-slate-100 flex flex-wrap justify-end gap-2">
                        <button type="button" id="ww-dialog-btn-cancel" onclick="window.closeCustomDialog()" class="hidden px-3 py-1.5 bg-slate-200 hover:bg-slate-300 text-slate-700 font-bold uppercase rounded cursor-pointer text-[10px]">
                            Cancel
                        </button>
                        <button type="button" id="ww-dialog-btn-secondary" onclick="window.executeCustomDialogSecondary()" class="hidden px-3 py-1.5 bg-slate-700 hover:bg-slate-800 text-white font-black uppercase rounded shadow-xs cursor-pointer text-[10px]">
                            Keep
                        </button>
                        <button type="button" id="ww-dialog-btn-confirm" onclick="window.executeCustomDialogConfirm()" class="px-4 py-1.5 bg-indigo-600 hover:bg-indigo-700 text-white font-black uppercase rounded shadow-xs cursor-pointer text-[10px]">
                            OK
                        </button>
                    </div>
                </div>
            </div>
        `;
        document.body.appendChild(modal);

        modal.onclick = (e) => {
            if (e.target === modal) window.closeCustomDialog();
        };

        document.addEventListener('keydown', (e) => {
            if (e.key === 'Escape' && !modal.classList.contains('hidden')) {
                window.closeCustomDialog();
            }
        });
    }
    return modal;
}

export function customAlert(title, message, isConfirm = false, onConfirm = null) {
    const modal = ensureDialogElements();
    const titleEl = document.getElementById('ww-dialog-title');
    const msgEl = document.getElementById('ww-dialog-msg');
    const cancelBtn = document.getElementById('ww-dialog-btn-cancel');
    const secondaryBtn = document.getElementById('ww-dialog-btn-secondary');
    const confirmBtn = document.getElementById('ww-dialog-btn-confirm');

    if (titleEl) titleEl.innerText = title || "Notice";
    if (msgEl) msgEl.innerText = message || "";

    activeConfirmCallback = typeof onConfirm === 'function' ? onConfirm : null;
    activeSecondaryCallback = null;
    if (secondaryBtn) secondaryBtn.classList.add('hidden');

    if (isConfirm) {
        if (cancelBtn) cancelBtn.classList.remove('hidden');
        if (confirmBtn) {
            confirmBtn.innerText = "Confirm";
            confirmBtn.className = "px-4 py-1.5 bg-rose-600 hover:bg-rose-700 text-white font-black uppercase rounded shadow-xs cursor-pointer text-[10px]";
        }
    } else {
        if (cancelBtn) cancelBtn.classList.add('hidden');
        if (confirmBtn) {
            confirmBtn.innerText = "OK";
            confirmBtn.className = "px-4 py-1.5 bg-indigo-600 hover:bg-indigo-700 text-white font-black uppercase rounded shadow-xs cursor-pointer text-[10px]";
        }
    }

    modal.classList.remove('hidden');
    modal.style.display = 'flex';
}

export function customChoiceDialog({
    title = 'Choose Action',
    message = '',
    primaryLabel = 'Confirm',
    secondaryLabel = '',
    cancelLabel = 'Cancel',
    primaryTone = 'indigo',
    secondaryTone = 'slate',
    onPrimary = null,
    onSecondary = null
} = {}) {
    const modal = ensureDialogElements();
    const titleEl = document.getElementById('ww-dialog-title');
    const msgEl = document.getElementById('ww-dialog-msg');
    const cancelBtn = document.getElementById('ww-dialog-btn-cancel');
    const secondaryBtn = document.getElementById('ww-dialog-btn-secondary');
    const confirmBtn = document.getElementById('ww-dialog-btn-confirm');

    if (titleEl) titleEl.innerText = title;
    if (msgEl) msgEl.innerText = message;

    activeConfirmCallback = typeof onPrimary === 'function' ? onPrimary : null;
    activeSecondaryCallback = typeof onSecondary === 'function' ? onSecondary : null;

    const toneCls = {
        indigo: 'bg-indigo-600 hover:bg-indigo-700 text-white',
        emerald: 'bg-emerald-600 hover:bg-emerald-700 text-white',
        rose: 'bg-rose-600 hover:bg-rose-700 text-white',
        amber: 'bg-amber-600 hover:bg-amber-700 text-white',
        slate: 'bg-slate-700 hover:bg-slate-800 text-white'
    };

    if (cancelBtn) {
        cancelBtn.innerText = cancelLabel || 'Cancel';
        cancelBtn.classList.remove('hidden');
    }

    if (secondaryBtn) {
        if (secondaryLabel) {
            secondaryBtn.innerText = secondaryLabel;
            secondaryBtn.className = `px-3 py-1.5 ${toneCls[secondaryTone] || toneCls.slate} font-black uppercase rounded shadow-xs cursor-pointer text-[10px]`;
        } else {
            secondaryBtn.classList.add('hidden');
        }
    }

    if (confirmBtn) {
        confirmBtn.innerText = primaryLabel;
        confirmBtn.className = `px-4 py-1.5 ${toneCls[primaryTone] || toneCls.indigo} font-black uppercase rounded shadow-xs cursor-pointer text-[10px]`;
    }

    modal.classList.remove('hidden');
    modal.style.display = 'flex';
}

export function closeCustomDialog() {
    const modal = document.getElementById('ww-universal-dialog-modal');
    if (modal) {
        modal.classList.add('hidden');
        modal.style.display = 'none';
    }
    activeConfirmCallback = null;
    activeSecondaryCallback = null;
}

export function executeCustomDialogConfirm() {
    const cb = activeConfirmCallback;
    closeCustomDialog();
    if (typeof cb === 'function') {
        cb();
    }
}

export function executeCustomDialogSecondary() {
    const cb = activeSecondaryCallback;
    closeCustomDialog();
    if (typeof cb === 'function') {
        cb();
    }
}

export function showToast(title, message = '', type = 'success') {
    let container = document.getElementById('ww-toast-container');
    if (!container) {
        container = document.createElement('div');
        container.id = 'ww-toast-container';
        container.className = 'fixed bottom-4 right-4 z-[99999] flex flex-col gap-2 max-w-xs w-full pointer-events-none';
        document.body.appendChild(container);
    }
    const isErr = type === 'error';
    const toast = document.createElement('div');
    toast.className = `pointer-events-auto rounded-lg shadow-lg border px-3 py-2 text-xs transition-opacity duration-200 ${
        isErr
            ? 'bg-rose-900 text-white border-rose-700'
            : 'bg-slate-900 text-white border-slate-700'
    }`;
    const titleEl = document.createElement('div');
    titleEl.className = `font-black uppercase text-[10px] tracking-wider ${isErr ? 'text-rose-200' : 'text-emerald-300'}`;
    titleEl.textContent = title || 'Notice';
    toast.appendChild(titleEl);
    if (message) {
        const msgEl = document.createElement('div');
        msgEl.className = 'font-bold text-[11px] text-slate-100 mt-0.5 leading-snug whitespace-pre-line';
        msgEl.textContent = message;
        toast.appendChild(msgEl);
    }
    container.appendChild(toast);
    setTimeout(() => {
        toast.style.opacity = '0';
        setTimeout(() => toast.remove(), 220);
    }, 3500);
}

if (typeof window !== 'undefined') {
    window.customAlert = customAlert;
    window.customChoiceDialog = customChoiceDialog;
    window.closeCustomDialog = closeCustomDialog;
    window.executeCustomDialogConfirm = executeCustomDialogConfirm;
    window.executeCustomDialogSecondary = executeCustomDialogSecondary;
    if (typeof window.showToast !== 'function') {
        window.showToast = showToast;
    }
}

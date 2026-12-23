// Hover Edit 2.1.0 — SillyTavern API Adapter (targets SillyTavern 1.19.x–1.20.x with graceful fallbacks)

import { LOG } from './constants.js';

let cachedTokenCounter = null; // function once resolved; never permanently caches null
let nextCounterProbeAt = 0;
let counterPromise = null;

// Lazy legacy module cache: only populated if SillyTavern.getContext() lacks a needed API.
let legacyST = null;
let legacyExtSettings = null;
let legacyLoadStarted = false;

function warmLegacyModules() {
    if (legacyLoadStarted) return;
    legacyLoadStarted = true;
    import('../../../../../script.js')
        .then((mod) => { legacyST = mod; })
        .catch(() => { /* running without legacy script.js path */ });
    import('../../../../extensions.js')
        .then((mod) => { legacyExtSettings = mod?.extension_settings ?? null; })
        .catch(() => { /* running without legacy extensions.js path */ });
}

export function getContext() {
    try {
        return window.SillyTavern?.getContext?.() ?? null;
    } catch {
        return null;
    }
}

function getLegacyST() {
    if (!legacyST) warmLegacyModules();
    return legacyST;
}

export function getExtensionSettings() {
    const ctxSettings = getContext()?.extensionSettings;
    if (ctxSettings) return ctxSettings;
    if (!legacyExtSettings) warmLegacyModules();
    if (legacyExtSettings) return legacyExtSettings;
    // Safe fallback container until SillyTavern finishes initializing.
    return (window.__hoverEditFallbackSettings ??= {});
}

export function saveSettingsDebounced() {
    const fn = getContext()?.saveSettingsDebounced ?? getLegacyST()?.saveSettingsDebounced;
    fn?.();
}

export function getChatArray() {
    const ctx = getContext();
    return ctx?.chat ?? getLegacyST()?.chat;
}

function getEventSource() {
    const ctx = getContext();
    return ctx?.eventSource ?? getLegacyST()?.eventSource ?? null;
}

function getEventTypes() {
    const ctx = getContext();
    return ctx?.eventTypes ?? ctx?.event_types ?? getLegacyST()?.event_types ?? {};
}

export function isAutoSaveEditsEnabled() {
    const ctx = getContext();
    return Boolean(ctx?.powerUserSettings?.auto_save_msg_edits);
}

export function isGenerationInProgress() {
    const ctx = getContext();
    let generating = false;
    if (typeof ctx?.isGenerating === 'function') {
        try {
            generating = Boolean(ctx.isGenerating());
        } catch {
            generating = false;
        }
    } else {
        generating = Boolean(ctx?.isGenerating);
    }
    return Boolean(generating || ctx?.streamingProcessor || getLegacyST()?.is_send_press);
}

export function getTimestamp() {
    const ctx = getContext();
    if (typeof ctx?.humanizedDateTime === 'function') return ctx.humanizedDateTime();
    const st = getLegacyST();
    if (typeof st?.getMessageTimeStamp === 'function') return st.getMessageTimeStamp();
    return new Date().toISOString();
}

export async function saveChat(debounced = false) {
    const ctx = getContext();
    const st = getLegacyST();
    const fn = debounced
        ? (st?.saveChatDebounced ?? ctx?.saveChat ?? st?.saveChatConditional)
        : (ctx?.saveChat ?? st?.saveChatConditional ?? st?.saveChatDebounced);
    if (typeof fn === 'function') return await fn();
}

export function showSwipeButtons() {
    try {
        const ctx = getContext();
        (ctx?.swipe?.show ?? getLegacyST()?.showSwipeButtons)?.();
    } catch { /* cosmetic */ }
}

export function hideSwipeButtons() {
    try {
        const ctx = getContext();
        (ctx?.swipe?.hide ?? getLegacyST()?.hideSwipeButtons)?.();
    } catch { /* cosmetic */ }
}

export function refreshSwipeButtons(updateCounters = true) {
    try {
        const ctx = getContext();
        (ctx?.swipe?.refresh ?? getLegacyST()?.refreshSwipeButtons)?.(updateCounters, false);
    } catch { /* cosmetic */ }
}

export function addOneMessage(msg, opts) {
    const fn = getContext()?.addOneMessage ?? getLegacyST()?.addOneMessage;
    if (typeof fn !== 'function') throw new Error('addOneMessage is unavailable');
    return fn(msg, opts);
}

export function updateMessageBlock(mesId, msg, opts) {
    const fn = getContext()?.updateMessageBlock ?? getLegacyST()?.updateMessageBlock;
    if (typeof fn === 'function') fn(mesId, msg, opts);
}

export function hasDeleteMessageDirect() {
    const fn = getContext()?.deleteMessage ?? getLegacyST()?.deleteMessage;
    return typeof fn === 'function';
}

export async function deleteMessageDirect(mesId, swipeIdx = undefined) {
    const fn = getContext()?.deleteMessage ?? getLegacyST()?.deleteMessage;
    if (typeof fn !== 'function') return false;
    await fn(Number(mesId), swipeIdx, false);
    return true;
}

export async function deleteSwipeDirect(mesId = undefined, swipeIdx = undefined) {
    if (Number.isInteger(mesId) && mesId >= 0 && Number.isInteger(swipeIdx) && swipeIdx >= 0) {
        const ctxDelete = getContext()?.deleteMessage;
        if (typeof ctxDelete === 'function') {
            await ctxDelete(mesId, swipeIdx, false);
            return true;
        }
    }
    const st = getLegacyST();
    if (typeof st?.deleteSwipe === 'function') {
        await st.deleteSwipe();
        return true;
    }
    const run = getContext()?.executeSlashCommandsWithOptions;
    if (typeof run === 'function') {
        await run('/swipedel');
        return true;
    }
    return false;
}

export async function showConfirmPopup(html, okButton = 'Delete', cancelButton = 'Cancel') {
    const ctx = getContext();
    if (typeof ctx?.callGenericPopup === 'function' && ctx?.POPUP_TYPE) {
        return Boolean(await ctx.callGenericPopup(html, ctx.POPUP_TYPE.CONFIRM, '', { okButton, cancelButton }));
    }
    try {
        const { callGenericPopup, POPUP_TYPE } = await import('../../../../popup.js');
        return Boolean(await callGenericPopup(html, POPUP_TYPE.CONFIRM, '', { okButton, cancelButton }));
    } catch (err) {
        console.warn(LOG, 'popup unavailable, falling back to window.confirm', err);
        return null; // caller falls back to window.confirm
    }
}

async function resolveTokenCounter() {
    if (typeof cachedTokenCounter === 'function') return cachedTokenCounter;
    if (Date.now() < nextCounterProbeAt) return null;
    if (counterPromise) return counterPromise;
    counterPromise = (async () => {
        const ctx = getContext();
        if (typeof ctx?.getTokenCountAsync === 'function') return (cachedTokenCounter = ctx.getTokenCountAsync);
        const st = getLegacyST();
        if (typeof st?.getTokenCountAsync === 'function') return (cachedTokenCounter = st.getTokenCountAsync);
        try {
            const mod = await import('../../../../tokenizers.js');
            if (typeof mod?.getTokenCountAsync === 'function') return (cachedTokenCounter = mod.getTokenCountAsync);
            if (typeof mod?.getTokenCount === 'function') return (cachedTokenCounter = mod.getTokenCount);
        } catch { /* older SillyTavern version without scripts/tokenizers.js */ }
        if (typeof ctx?.getTokenCount === 'function') return (cachedTokenCounter = ctx.getTokenCount);
        // Back off briefly instead of permanently caching null.
        nextCounterProbeAt = Date.now() + 5000;
        return null;
    })().finally(() => {
        counterPromise = null;
    });
    return counterPromise;
}

export async function countMessageTokensDetailed(text) {
    if (!text) return { ok: true, count: null };
    try {
        const fn = await resolveTokenCounter();
        if (!fn) return { ok: false, count: null };
        const raw = await fn(text, 0);
        const count = Number.isFinite(raw) && raw > 0 ? Math.round(raw) : null;
        return { ok: true, count };
    } catch (err) {
        console.warn(LOG, 'could not count tokens', err);
        return { ok: false, count: null };
    }
}

export async function countMessageTokens(text) {
    const res = await countMessageTokensDetailed(text);
    return res.count;
}

export function emitEvent(eventKey, ...args) {
    const evSrc = getEventSource();
    const evTypes = getEventTypes();
    const type = evTypes?.[eventKey];
    if (!evSrc || !type) return Promise.resolve();
    return Promise.resolve(evSrc.emit(type, ...args));
}

export function onEvent(eventKey, handler) {
    const evSrc = getEventSource();
    const evTypes = getEventTypes();
    const type = evTypes?.[eventKey];
    if (!evSrc || !type) return () => {};
    evSrc.on(type, handler);
    return () => {
        if (typeof evSrc.removeListener === 'function') evSrc.removeListener(type, handler);
        else evSrc.off?.(type, handler);
    };
}

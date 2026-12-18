// Hover Edit 2.1.0 — Resilient Caret-Scroll Restoration Engine
// Defends against late DOM/layout rewrites and programmatic scroll overrides from
// message-formatting extensions (regex scripts, custom HTML/CSS cards, iframes, collapsibles, etc.)
// while yielding immediately to any genuine user scroll, click, touch, or key input.

import { LOG, TIMING } from './constants.js';
import { onEvent } from './st-api.js';
import {
    caretPos,
    caretViewportY,
    collectVisibleText,
    editorState,
    findEditTextarea,
    findMessageById,
    highlightRenderedPositions,
    nextFrame,
    resolveTextPositions,
    resolveTextPositionsFromIndex,
    scrollChatBy,
    waitFor,
} from './dom-caret.js';
import {
    expandWord,
    locateRenderedFromState,
    mapRawPosition,
    normalize,
    prepareRawFinishState,
} from './text-map.js';

let finishToken = 0;
let activeCleanup = null;
let activeFinishingTa = null;

/**
 * Invalidate any in-flight finish restoration (e.g. when a new edit starts or chat changes).
 */
export function cancelActiveRestore() {
    finishToken++;
    activeFinishingTa = null;
    if (activeCleanup) {
        const fn = activeCleanup;
        activeCleanup = null;
        fn();
    }
}

/* ------------------------------------------------------------------ */
/* Collapsible <details> helpers                                       */
/* ------------------------------------------------------------------ */

function openCollapsedAround(mesText, caretPosObj) {
    const start = caretPosObj?.node?.parentElement;
    if (!start) return false;
    const summary = start.closest('summary');
    let opened = false;
    for (let el = start; el && el !== mesText; el = el.parentElement) {
        if (el.tagName === 'DETAILS' && !el.open && summary?.parentElement !== el) {
            el.open = true;
            opened = true;
        }
    }
    return opened;
}

function hasClosedDetailsAncestor(mesText, caretPosObj) {
    const start = caretPosObj?.node?.parentElement;
    if (!start) return false;
    const summary = start.closest('summary');
    for (let el = start; el && el !== mesText; el = el.parentElement) {
        if (el.tagName === 'DETAILS' && !el.open && summary?.parentElement !== el) return true;
    }
    return false;
}

/* ------------------------------------------------------------------ */
/* Geometry measurement with reshaped-message fallbacks                */
/* ------------------------------------------------------------------ */

function rectYAtPosition(caretPosObj) {
    if (!caretPosObj?.node?.isConnected) return null;
    const { node, offset } = caretPosObj;
    const val = node.nodeValue;
    if (!val || offset < 0 || offset >= val.length) return null;
    const c = val.charCodeAt(offset);
    const step = (c & 0xFC00) === 0xD800 && offset + 1 < val.length && (val.charCodeAt(offset + 1) & 0xFC00) === 0xDC00 ? 2 : 1;
    const range = document.createRange();
    range.setStart(node, offset);
    range.setEnd(node, Math.min(val.length, offset + step));
    const rects = range.getClientRects();
    const r = rects.length ? rects[0] : range.getBoundingClientRect();
    if (!r || !r.height) return null;
    return r.top + r.height / 2;
}

/**
 * When a formatting extension hides or transforms the exact block the caret was in
 * (e.g. replacing a JSON/XML status block with a styled card or iframe), probe nearby
 * normalized anchors and finally fall back to proportional position within `.mes_text`.
 */
function resolveTargetViewportY(mesText, state, caret) {
    const directY = rectYAtPosition(caret);
    if (directY !== null) return directY;

    const full = state.cachedFull;
    if (full && state.rawState) {
        for (const delta of [-24, 24, -80, 80, -200, 200]) {
            const altIdx = locateRenderedFromState(full, state.rawState, delta, state.cachedNormFull);
            if (altIdx === null || altIdx < 0 || altIdx >= full.length) continue;
            const altPos = state.cachedTextIndex
                ? resolveTextPositionsFromIndex(state.cachedTextIndex, altIdx, -1, -1).caret
                : resolveTextPositions(mesText, altIdx, -1, -1).caret;
            const altY = rectYAtPosition(altPos);
            if (altY !== null) return altY;
        }
    }

    // Final fallback for completely reshaped non-text cards/widgets/iframes:
    // anchor proportionally inside `.mes_text` so we stay on the right section of the message.
    const box = mesText.getBoundingClientRect();
    if (box.height > 0) {
        const ratio = state.value.length > 0 ? Math.max(0, Math.min(1, state.pos / state.value.length)) : 0.5;
        return box.top + box.height * ratio;
    }
    return null;
}

/* ------------------------------------------------------------------ */
/* User input watcher                                                  */
/* ------------------------------------------------------------------ */

const IGNORED_KEYS = new Set(['Shift', 'Control', 'Alt', 'Meta', 'CapsLock', 'NumLock', 'ScrollLock']);

function watchUserInput(initialEvent = null, onMoved = null) {
    let moved = false;
    const trigger = (e) => {
        if (!e.isTrusted || e === initialEvent) return;
        if (e.type === 'keydown' && IGNORED_KEYS.has(e.key)) return;
        if (moved) return;
        moved = true;
        onMoved?.();
    };
    const types = ['wheel', 'touchstart', 'pointerdown', 'keydown'];
    for (const t of types) window.addEventListener(t, trigger, { capture: true, passive: true });
    return {
        moved: () => moved,
        release() {
            for (const t of types) window.removeEventListener(t, trigger, true);
        },
    };
}

/* ------------------------------------------------------------------ */
/* Wait for editor removal + MESSAGE_UPDATED                           */
/* ------------------------------------------------------------------ */

function waitForRenderReady(chat, mesId, reason, signal = null) {
    const editorGone = waitFor(chat, () => {
        const m = findMessageById(chat, mesId);
        return m && !findEditTextarea(m) ? m : null;
    }, TIMING.EDITOR_CLOSE_TIMEOUT_MS, signal);

    // Wait briefly for SillyTavern's MESSAGE_UPDATED event only on save (it is not emitted on
    // cancel or swipe saves, avoiding an unnecessary 120ms stall on every canceled edit).
    let offUpdated = null;
    let onAbortUpdated = null;
    let updatedResolved = false;
    let messageUpdated = null;
    const releaseUpdated = () => {
        offUpdated?.();
        offUpdated = null;
        if (onAbortUpdated) {
            signal?.removeEventListener('abort', onAbortUpdated);
            onAbortUpdated = null;
        }
    };

    if (reason === 'save' && !signal?.aborted) {
        messageUpdated = new Promise((resolve) => {
            const targetId = Number(mesId);
            onAbortUpdated = () => {
                releaseUpdated();
                resolve(false);
            };
            signal?.addEventListener('abort', onAbortUpdated, { once: true });
            offUpdated = onEvent('MESSAGE_UPDATED', (id) => {
                if (Number(id) === targetId) {
                    updatedResolved = true;
                    releaseUpdated();
                    resolve(true);
                }
            });
        });
    }

    return editorGone.then(async (mes) => {
        if (!mes || signal?.aborted) {
            releaseUpdated();
            return null;
        }
        // If MESSAGE_UPDATED hasn't fired yet (e.g. async MESSAGE_EDITED listeners still running),
        // give it a short bounded window before proceeding into the reactive guard.
        if (messageUpdated && !updatedResolved) {
            await new Promise((resolve) => {
                let done = false;
                const finish = () => {
                    if (done) return;
                    done = true;
                    clearTimeout(timer);
                    signal?.removeEventListener('abort', finish);
                    resolve();
                };
                const timer = setTimeout(finish, 120);
                signal?.addEventListener('abort', finish, { once: true });
                messageUpdated.then(finish);
            });
        }
        releaseUpdated();
        if (signal?.aborted) return null;
        return findMessageById(chat, mesId);
    });
}

/* ------------------------------------------------------------------ */
/* Core apply & reactive guard                                         */
/* ------------------------------------------------------------------ */

function applyFinish(state, chat, mes, settings, selfGuard) {
    const mesText = mes?.querySelector('.mes_text');
    if (!mesText || findEditTextarea(mes)) return false;

    state.rawState ??= prepareRawFinishState(state.value, state.pos);

    if (state.domDirty || state.cachedMesText !== mesText || state.cachedFull === null) {
        const collected = collectVisibleText(mesText);
        const full = collected.text;
        state.cachedTextIndex = collected;
        if (state.cachedMesText !== mesText || state.cachedFull !== full) {
            const normFull = normalize(full);
            const idx = locateRenderedFromState(full, state.rawState, 0, normFull);
            let wordStart = -1;
            let wordEnd = -1;
            if (idx !== null && idx >= 0 && idx < full.length) {
                [wordStart, wordEnd] = expandWord(full, idx);
            }
            state.cachedMesText = mesText;
            state.cachedFull = full;
            state.cachedNormFull = normFull;
            state.cachedIdx = idx;
            state.cachedWordStart = wordStart;
            state.cachedWordEnd = wordEnd;
            state.cachedPositions = null;
        }
        state.domDirty = false;
    }

    const idx = state.cachedIdx;
    let caret = null;
    let sPos = null;
    let ePos = null;

    if (idx !== null) {
        const posValid = state.cachedPositions?.caret?.node?.isConnected
            && (!settings.highlight || state.cachedWordStart < 0
                || (state.cachedPositions.sPos?.node?.isConnected && state.cachedPositions.ePos?.node?.isConnected));

        if (!posValid) {
            const ws = settings.highlight ? state.cachedWordStart : -1;
            const we = settings.highlight ? state.cachedWordEnd : -1;
            const resolved = state.cachedTextIndex
                ? resolveTextPositionsFromIndex(state.cachedTextIndex, idx, ws, we)
                : resolveTextPositions(mesText, idx, ws, we);
            state.cachedPositions = resolved.caret?.node?.isConnected
                ? resolved
                : resolveTextPositions(mesText, idx, ws, we);
        }
        ({ caret, sPos, ePos } = state.cachedPositions);
    }

    // 1. Reopen collapsed <details> blocks first so hidden text acquires geometry.
    if (settings.reopenCollapsed && caret) {
        selfGuard.mutating = true;
        try {
            if (openCollapsedAround(mesText, caret)) {
                selfGuard.syncHeights?.(mes, mesText);
            }
            selfGuard.drainMutations?.();
        } finally {
            selfGuard.mutating = false;
        }
    }

    // 2. Apply word highlight before scroll correction (selection can nudge scroll).
    if (settings.highlight && sPos && ePos && (settings.reopenCollapsed || !hasClosedDetailsAncestor(mesText, caret))) {
        try {
            highlightRenderedPositions(sPos, ePos);
        } catch (err) {
            console.warn(LOG, 'highlight failed', err);
        }
    }

    // 3. Scroll chat so the caret anchor stays at its pre-finish viewport Y.
    if (settings.scrollOnDone) {
        const y = resolveTargetViewportY(mesText, state, caret);
        if (y === null) return false;

        const cr = chat.getBoundingClientRect();
        const margin = Math.min(40, cr.height / 4);
        let desired = state.y;
        if (desired === null || desired < cr.top + margin || desired > cr.bottom - margin) {
            desired = cr.top + cr.height / 2;
        }

        const delta = y - desired;
        if (Math.abs(delta) > TIMING.SCROLL_DRIFT_TOLERANCE_PX) {
            selfGuard.selfScrollUntil = performance.now() + TIMING.SELF_SCROLL_WINDOW_MS;
            scrollChatBy(chat, delta);
        }
        selfGuard.expectedScrollTop = chat.scrollTop;
        return true;
    }

    return true;
}

/**
 * Called right before SillyTavern applies (save) or discards (cancel) an edit,
 * while the edit textarea still exists in the DOM.
 */
export async function onEditFinishing(mes, textarea, reason = 'save', initialEvent = null, getSettings) {
    // Deduplicate when a native shortcut (Ctrl/Cmd+Enter or Escape) triggers a programmatic
    // .mes_edit_done / .mes_edit_cancel click while the same textarea is still in the DOM.
    if (activeFinishingTa === textarea) return;

    if (editorState.currentEditor === textarea) editorState.currentEditor = null;
    const settings = getSettings();
    if (!settings.enabled || (!settings.scrollOnDone && !settings.highlight && !settings.reopenCollapsed)) return;

    const mesId = mes.getAttribute('mesid');
    const chat = document.getElementById('chat');
    if (mesId === null || mesId === '' || !chat) return;

    const currentValue = textarea.value;
    const currentPos = caretPos(textarea);
    const originalValue = editorState.originalEditValues.get(textarea);
    const value = reason === 'cancel' && originalValue !== undefined ? originalValue : currentValue;
    const pos = reason === 'cancel' && originalValue !== undefined
        ? mapRawPosition(currentValue, originalValue, currentPos)
        : currentPos;

    const state = {
        mesId,
        pos,
        value,
        y: null,
        rawState: null,
        domDirty: true,
        cachedMesText: null,
        cachedFull: null,
        cachedTextIndex: null,
        cachedNormFull: null,
        cachedIdx: null,
        cachedWordStart: -1,
        cachedWordEnd: -1,
        cachedPositions: null,
    };

    if (settings.scrollOnDone) {
        try {
            state.y = caretViewportY(textarea, currentPos);
        } catch { /* fall back to centering */ }
    }

    cancelActiveRestore();
    const token = finishToken;
    activeFinishingTa = textarea;

    let finished = false;
    let rafId = 0;
    let quietTimer = 0;
    let maxTimer = 0;
    let mutObs = null;
    let resizeObs = null;
    let observedMes = null;
    let scrollListener = null;
    const ac = typeof AbortController === 'function' ? new AbortController() : null;
    const observedHeights = new WeakMap();

    const cleanup = () => {
        if (finished) return;
        finished = true;
        if (activeFinishingTa === textarea) activeFinishingTa = null;
        ac?.abort();
        cancelAnimationFrame(rafId);
        clearTimeout(quietTimer);
        clearTimeout(maxTimer);
        mutObs?.disconnect();
        resizeObs?.disconnect();
        if (scrollListener) chat.removeEventListener('scroll', scrollListener);
        watcher.release();
        if (activeCleanup === cleanup) activeCleanup = null;
    };

    const watcher = watchUserInput(initialEvent, cleanup);
    activeCleanup = cleanup;

    const doneMes = await waitForRenderReady(chat, mesId, reason, ac?.signal ?? null);
    if (activeFinishingTa === textarea) activeFinishingTa = null;
    if (finished || !doneMes || token !== finishToken || watcher.moved()) {
        cleanup();
        return;
    }

    // Let browser commit initial rendered layout.
    await nextFrame();
    if (finished || token !== finishToken || watcher.moved()) {
        cleanup();
        return;
    }

    const syncHeights = (m, mt) => {
        if (m) observedHeights.set(m, Math.round(m.getBoundingClientRect().height));
        if (mt) observedHeights.set(mt, Math.round(mt.getBoundingClientRect().height));
    };

    const selfGuard = {
        mutating: false,
        selfScrollUntil: 0,
        expectedScrollTop: chat.scrollTop,
        drainMutations: () => mutObs?.takeRecords(),
        syncHeights,
    };

    const attachObservers = (mesEl) => {
        if (!mesEl || mesEl === observedMes) return;
        observedMes = mesEl;
        if (mutObs) {
            mutObs.disconnect();
            mutObs.observe(mesEl, {
                childList: true,
                subtree: true,
                characterData: true,
                attributes: true,
                attributeFilter: ['class', 'style', 'open', 'hidden'],
            });
        }
        if (resizeObs) {
            resizeObs.disconnect();
            const mt = mesEl.querySelector('.mes_text');
            syncHeights(mesEl, mt);
            resizeObs.observe(mesEl);
            if (mt) resizeObs.observe(mt);
        }
    };

    const runApply = () => {
        rafId = 0;
        if (finished || token !== finishToken || watcher.moved()) {
            cleanup();
            return;
        }
        const currentMes = findMessageById(chat, mesId);
        if (!currentMes || findEditTextarea(currentMes)) {
            cleanup();
            return;
        }
        if (mutObs && currentMes !== observedMes) {
            state.domDirty = true;
            state.cachedPositions = null;
            state.cachedTextIndex = null;
            attachObservers(currentMes);
        }
        applyFinish(state, chat, currentMes, getSettings(), selfGuard);
    };

    const bumpQuietTimer = () => {
        clearTimeout(quietTimer);
        quietTimer = setTimeout(cleanup, TIMING.RESTORE_QUIET_MS);
    };

    const scheduleReapply = () => {
        if (finished || token !== finishToken || watcher.moved()) return;
        bumpQuietTimer();
        if (!rafId) rafId = requestAnimationFrame(runApply);
    };

    // Initial synchronous application.
    runApply();

    // If neither scroll nor highlight nor reopen is needed anymore, we're done.
    if (finished) return;

    // Reactive Guard: re-anchor whenever a formatting extension mutates `.mes` DOM,
    // resizes `.mes`/`.mes_text` (e.g. injecting styled cards, tables, SVGs, iframes, images),
    // or programmatically overwrites `#chat.scrollTop`.
    const targetMes = findMessageById(chat, mesId);
    if (!targetMes) {
        cleanup();
        return;
    }

    mutObs = new MutationObserver((records) => {
        if (selfGuard.mutating || finished) return;
        // Skip expensive TreeWalker + normalize() passes when only attributes (class/style/open/hidden) changed.
        if (records.some((r) => r.type === 'childList' || r.type === 'characterData')) {
            state.domDirty = true;
            state.cachedPositions = null;
            state.cachedTextIndex = null;
        }
        scheduleReapply();
    });

    if (typeof ResizeObserver === 'function') {
        resizeObs = new ResizeObserver((entries) => {
            if (selfGuard.mutating || finished) return;
            let heightChanged = false;
            for (const entry of entries) {
                const el = entry.target;
                const h = Math.round(entry.borderBoxSize?.[0]?.blockSize ?? entry.contentRect.height);
                if (observedHeights.get(el) !== h) {
                    observedHeights.set(el, h);
                    heightChanged = true;
                }
            }
            if (!heightChanged) return;
            scheduleReapply();
        });
    }

    attachObservers(targetMes);

    if (getSettings().scrollOnDone) {
        scrollListener = () => {
            if (finished || watcher.moved()) return;
            if (performance.now() <= selfGuard.selfScrollUntil) return;
            if (Math.abs(chat.scrollTop - selfGuard.expectedScrollTop) > TIMING.SCROLL_DRIFT_TOLERANCE_PX) {
                scheduleReapply();
            }
        };
        chat.addEventListener('scroll', scrollListener, { passive: true });
    }

    bumpQuietTimer();
    maxTimer = setTimeout(cleanup, TIMING.RESTORE_MAX_MS);
}

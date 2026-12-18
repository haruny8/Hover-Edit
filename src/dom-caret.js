// Hover Edit 2.1.0 — DOM Utilities, Visible-Text Caret Hit Testing, Mirror Measurement & Highlighting

import { NON_VISIBLE_TAGS } from './constants.js';
import { expandWord, isWordAt, wordIndexNear } from './text-map.js';

/* ------------------------------------------------------------------ */
/* Shared Editor State                                                 */
/* ------------------------------------------------------------------ */

export const editorState = {
    currentEditor: null,
    hasFallbackEditArea: false,
    knownEditAreas: new WeakSet(),
    originalEditValues: new WeakMap(),
    activeHl: null, // { ta, start, end, pos }
};

/* ------------------------------------------------------------------ */
/* Async & DOM helpers                                                 */
/* ------------------------------------------------------------------ */

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// rAF pauses in background tabs, so race it with a 50ms timeout.
export const nextFrame = () => new Promise((r) => {
    let rafId = 0;
    let timerId = 0;
    const fin = () => {
        cancelAnimationFrame(rafId);
        clearTimeout(timerId);
        r();
    };
    rafId = requestAnimationFrame(fin);
    timerId = setTimeout(fin, 50);
});

export function waitFor(root, check, timeout, signal = null) {
    return new Promise((resolve) => {
        if (signal?.aborted) { resolve(null); return; }
        let v = check();
        if (v) { resolve(v); return; }
        let settled = false;
        const obs = new MutationObserver(() => {
            v = check();
            if (v) finish(v);
        });
        const onAbort = () => finish(null);
        const timer = setTimeout(() => finish(null), timeout);
        function finish(val) {
            if (settled) return;
            settled = true;
            obs.disconnect();
            clearTimeout(timer);
            signal?.removeEventListener('abort', onAbort);
            resolve(val);
        }
        signal?.addEventListener('abort', onAbort, { once: true });
        obs.observe(root, { childList: true, subtree: true });
    });
}

export async function settleLayout(el, maxFrames = 6) {
    let prev = el.offsetHeight;
    for (let i = 0; i < maxFrames; i++) {
        await nextFrame();
        const h = el.offsetHeight;
        if (h === prev) return;
        prev = h;
    }
}

export function findMessageById(chat, mesId) {
    if (!chat || mesId === null || mesId === undefined) return null;
    const escaped = typeof CSS !== 'undefined' && CSS.escape
        ? CSS.escape(String(mesId))
        : String(mesId).replace(/["\\]/g, '\\$&');
    return chat.querySelector(`.mes[mesid="${escaped}"]`);
}

export function getMesId(mes) {
    const raw = mes?.getAttribute?.('mesid');
    if (raw === null || raw === undefined || raw === '') return -1;
    const id = Number(raw);
    return Number.isInteger(id) && id >= 0 ? id : -1;
}

export function scrollChatBy(chat, delta) {
    if (!chat || !delta) return;
    const target = Math.max(0, Math.min(chat.scrollHeight - chat.clientHeight, chat.scrollTop + delta));
    if (typeof chat.scrollTo === 'function') {
        try {
            chat.scrollTo({ top: target, behavior: 'instant' });
            return;
        } catch { /* older browser fallback */ }
    }
    const prevBehavior = chat.style.scrollBehavior;
    chat.style.scrollBehavior = 'auto';
    chat.scrollTop = target;
    chat.style.scrollBehavior = prevBehavior;
}

export function isEditableElement(el) {
    if (!el) return false;
    const tag = el.tagName;
    return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || el.isContentEditable;
}

/* ------------------------------------------------------------------ */
/* Editor detection                                                    */
/* ------------------------------------------------------------------ */

export function isEditTextarea(el) {
    return Boolean(
        el && el.tagName === 'TEXTAREA'
        && (el.id === 'curEditTextarea' || el.classList.contains('edit_textarea') || editorState.knownEditAreas.has(el))
        && el.closest('.mes_text'),
    );
}

export function findEditTextarea(mes) {
    if (!mes) return null;
    if (editorState.currentEditor?.isConnected && mes.contains(editorState.currentEditor)) {
        return editorState.currentEditor;
    }
    let ta = mes.querySelector('.mes_text textarea#curEditTextarea, .mes_text textarea.edit_textarea');
    if (!ta && editorState.hasFallbackEditArea) {
        for (const t of mes.querySelectorAll('.mes_text textarea')) {
            if (editorState.knownEditAreas.has(t)) { ta = t; break; }
        }
    }
    if (ta) editorState.currentEditor = ta;
    return ta;
}

export function activeEditor() {
    if (editorState.currentEditor?.isConnected) return editorState.currentEditor;
    const byId = document.getElementById('curEditTextarea');
    if (byId && isEditTextarea(byId)) return (editorState.currentEditor = byId);
    const byClass = document.querySelector('#chat .mes_text textarea.edit_textarea');
    if (byClass && isEditTextarea(byClass)) return (editorState.currentEditor = byClass);
    if (editorState.hasFallbackEditArea) {
        for (const t of document.querySelectorAll('#chat .mes_text textarea')) {
            if (editorState.knownEditAreas.has(t)) return (editorState.currentEditor = t);
        }
    }
    return (editorState.currentEditor = null);
}

export function registerFallbackTextarea(ta) {
    editorState.knownEditAreas.add(ta);
    editorState.hasFallbackEditArea = true;
    editorState.currentEditor = ta;
}

/* ------------------------------------------------------------------ */
/* Visible-text TreeWalker (skips <style>/<script>/<template> nodes)   */
/* ------------------------------------------------------------------ */

const VISIBLE_TEXT_FILTER = {
    acceptNode(node) {
        if (node.nodeType === Node.ELEMENT_NODE) {
            if (NON_VISIBLE_TAGS.has(node.tagName.toUpperCase())) return NodeFilter.FILTER_REJECT;
            return NodeFilter.FILTER_SKIP;
        }
        return node.nodeType === Node.TEXT_NODE ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_SKIP;
    },
};

function createVisibleTextWalker(root) {
    return document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT, VISIBLE_TEXT_FILTER);
}

/**
 * Single-pass visible-text collection that also indexes text nodes and cumulative end offsets
 * so caret and word ranges can be resolved in O(log M) without a second TreeWalker pass.
 */
export function collectVisibleText(root) {
    const walker = createVisibleTextWalker(root);
    const parts = [];
    const nodes = [];
    const ends = [];
    let acc = 0;
    let node;
    while ((node = walker.nextNode())) {
        const val = node.nodeValue;
        if (val) {
            parts.push(val);
            nodes.push(node);
            acc += val.length;
            ends.push(acc);
        }
    }
    return { text: parts.join(''), nodes, ends };
}

function findSpanIndex(ends, offset, inclusiveEnd = false) {
    let lo = 0;
    let hi = ends.length;
    while (lo < hi) {
        const mid = (lo + hi) >>> 1;
        if (inclusiveEnd ? ends[mid] < offset : ends[mid] <= offset) lo = mid + 1;
        else hi = mid;
    }
    return lo < ends.length ? lo : -1;
}

/**
 * Resolve caret and optional word [wordStart, wordEnd) positions in O(log M) from a collected index.
 */
export function resolveTextPositionsFromIndex(index, caretIdx, wordStart, wordEnd) {
    const { nodes, ends } = index;
    const needCaret = caretIdx >= 0;
    const needWord = wordStart >= 0 && wordEnd > wordStart;
    let caret = null;
    let sPos = null;
    let ePos = null;

    if (needCaret) {
        const ci = findSpanIndex(ends, caretIdx, false);
        if (ci !== -1) {
            const start = ci > 0 ? ends[ci - 1] : 0;
            caret = { node: nodes[ci], offset: caretIdx - start };
        }
    }
    if (needWord) {
        const si = findSpanIndex(ends, wordStart, false);
        if (si !== -1) {
            const sStart = si > 0 ? ends[si - 1] : 0;
            sPos = { node: nodes[si], offset: wordStart - sStart };
            const ei = findSpanIndex(ends, wordEnd, true);
            if (ei !== -1) {
                const eStart = ei > 0 ? ends[ei - 1] : 0;
                ePos = { node: nodes[ei], offset: wordEnd - eStart };
            }
        }
    }
    return { caret, sPos, ePos };
}

/**
 * Collect visible text of `root` (skipping <style>, <script>, <noscript>, <template>),
 * avoiding corruption from HTML/CSS/JS formatting extensions.
 */
export function getVisibleText(root) {
    return collectVisibleText(root).text;
}

/**
 * Single visible-text TreeWalker pass to resolve caret position and optional word [s, e) range.
 */
export function resolveTextPositions(root, caretIdx, wordStart, wordEnd) {
    const walker = createVisibleTextWalker(root);
    const needCaret = caretIdx >= 0;
    const needWord = wordStart >= 0 && wordEnd > wordStart;
    let acc = 0;
    let node;
    let caret = null;
    let sPos = null;
    let ePos = null;

    while ((node = walker.nextNode())) {
        const len = node.nodeValue.length;
        const nextAcc = acc + len;
        if (needCaret && !caret && caretIdx < nextAcc) caret = { node, offset: caretIdx - acc };
        if (needWord) {
            if (!sPos && wordStart < nextAcc) sPos = { node, offset: wordStart - acc };
            if (sPos && !ePos && wordEnd <= nextAcc) ePos = { node, offset: wordEnd - acc };
        }
        if ((!needCaret || caret) && (!needWord || ePos)) break;
        acc = nextAcc;
    }
    return { caret, sPos, ePos };
}

/* ------------------------------------------------------------------ */
/* Hit testing                                                         */
/* ------------------------------------------------------------------ */

export function caretFromPoint(x, y) {
    if (document.caretPositionFromPoint) {
        const p = document.caretPositionFromPoint(x, y);
        if (p) return { node: p.offsetNode, offset: p.offset };
    }
    if (document.caretRangeFromPoint) {
        const r = document.caretRangeFromPoint(x, y);
        if (r) return { node: r.startContainer, offset: r.startOffset };
    }
    return null;
}

export function hoveredMesText(x, y) {
    const el = document.elementFromPoint(x, y);
    const mesText = el?.closest?.('.mes_text');
    if (!mesText) return null;
    if (findEditTextarea(mesText.closest('.mes'))) return null;
    return mesText;
}

export function hoveredMessage(x, y) {
    const el = document.elementFromPoint(x, y);
    return el?.closest?.('#chat .mes') ?? null;
}

/**
 * Collect visible rendered text and caret offset in a single pass.
 */
export function getRenderedContext(mesText, x, y, knownPos = null) {
    const pos = knownPos ?? caretFromPoint(x, y);
    const inside = Boolean(pos && mesText.contains(pos.node));
    const walker = createVisibleTextWalker(mesText);
    const parts = [];
    let acc = 0;
    let caretOffset = -1;
    let node;

    while ((node = walker.nextNode())) {
        const val = node.nodeValue || '';
        if (inside && pos.node === node) {
            caretOffset = acc + Math.min(pos.offset, val.length);
        }
        parts.push(val);
        acc += val.length;
    }

    const full = parts.join('');
    if (caretOffset !== -1) return { full, caretOffset };
    if (!inside) return { full, caretOffset: 0 };

    // Fallback when hit-test landed on an element node (or inside a non-visible node)
    // rather than a visible text node: walk visible text nodes preceding the caret point.
    try {
        const range = document.createRange();
        range.setStart(mesText, 0);
        range.setEnd(pos.node, pos.offset);
        const fbWalker = createVisibleTextWalker(mesText);
        let fbOffset = 0;
        let fbNode;
        while ((fbNode = fbWalker.nextNode())) {
            if (range.comparePoint(fbNode, 0) > 0) break;
            fbOffset += (fbNode.nodeValue || '').length;
        }
        return { full, caretOffset: Math.min(full.length, fbOffset) };
    } catch {
        return { full, caretOffset: 0 };
    }
}

export function pointOnWord(x, y, pos = caretFromPoint(x, y)) {
    if (!pos || pos.node.nodeType !== Node.TEXT_NODE) return false;
    const text = pos.node.nodeValue;
    if (!text) return false;
    for (const off of [pos.offset, pos.offset - 1]) {
        if (off < 0 || off >= text.length || !isWordAt(text, off)) continue;
        const c = text.charCodeAt(off);
        const start = c >= 0xDC00 && c <= 0xDFFF && off > 0
            && text.charCodeAt(off - 1) >= 0xD800 && text.charCodeAt(off - 1) <= 0xDBFF
            ? off - 1 : off;
        const hi = text.charCodeAt(start);
        const end = Math.min(text.length, start + (hi >= 0xD800 && hi <= 0xDBFF ? 2 : 1));
        const range = document.createRange();
        range.setStart(pos.node, start);
        range.setEnd(pos.node, end);
        for (const r of range.getClientRects()) {
            if (x >= r.left - 1 && x <= r.right + 1 && y >= r.top - 1 && y <= r.bottom + 1) return true;
        }
    }
    return false;
}

/* ------------------------------------------------------------------ */
/* Caret highlight & placement                                         */
/* ------------------------------------------------------------------ */

export function hlIntact() {
    const h = editorState.activeHl;
    if (!h) return null;
    if (!h.ta.isConnected) { editorState.activeHl = null; return null; }
    if (h.ta.selectionStart === h.start && h.ta.selectionEnd === h.end) return h;
    editorState.activeHl = null;
    return null;
}

export function caretPos(ta) {
    const h = hlIntact();
    if (h && h.ta === ta) return h.pos;
    return ta.selectionStart ?? ta.value.length;
}

function onBeforeInput(e) {
    if (editorState.activeHl && e.target === editorState.activeHl.ta) {
        editorState.activeHl = null;
    }
}

export function placeCaret(ta, pos, shouldHighlight) {
    ta.focus({ preventScroll: true });
    editorState.activeHl = null;
    if (shouldHighlight) {
        const v = ta.value;
        const i = wordIndexNear(v, pos);
        const bounds = i >= 0 ? expandWord(v, i) : null;
        if (bounds) {
            const [s, e] = bounds;
            ta.setSelectionRange(s, e);
            editorState.activeHl = { ta, start: s, end: e, pos };
            ta.addEventListener('beforeinput', onBeforeInput, { capture: true, once: true });
            return bounds;
        }
    }
    ta.setSelectionRange(pos, pos);
    return null;
}

function selectionMatches(sPos, ePos) {
    const sel = window.getSelection();
    if (!sel || sel.rangeCount !== 1) return false;
    const r = sel.getRangeAt(0);
    return r.startContainer === sPos.node && r.startOffset === sPos.offset
        && r.endContainer === ePos.node && r.endOffset === ePos.offset;
}

export function highlightRenderedPositions(sPos, ePos) {
    if (!sPos || !ePos || selectionMatches(sPos, ePos)) return;
    const range = document.createRange();
    range.setStart(sPos.node, sPos.offset);
    range.setEnd(ePos.node, ePos.offset);
    const sel = window.getSelection();
    sel.removeAllRanges();
    sel.addRange(range);
}

/* ------------------------------------------------------------------ */
/* Mirror measurement & caret alignment                                */
/* ------------------------------------------------------------------ */

const MIRROR_PROPS = [
    'paddingTop', 'paddingRight', 'paddingBottom', 'paddingLeft',
    'fontFamily', 'fontSize', 'fontWeight', 'fontStyle', 'fontVariant', 'fontKerning',
    'fontFeatureSettings', 'fontVariationSettings', 'letterSpacing', 'lineHeight',
    'textTransform', 'textIndent', 'textAlign', 'direction', 'tabSize', 'wordSpacing',
    'whiteSpace', 'overflowWrap', 'wordBreak',
];

let mirrorHost = null;
let mirrorDiv = null;
let mirrorText = null;
let mirrorSpan = null;
let lastMirrorStyles = null;
let lastMirrorWidth = '';

function getMirrorElements() {
    if (!mirrorDiv) {
        mirrorHost = document.createElement('div');
        mirrorHost.setAttribute('aria-hidden', 'true');
        mirrorHost.style.cssText = 'position:fixed;visibility:hidden;top:0;left:-9999px;width:0;height:0;overflow:hidden;pointer-events:none;contain:strict;';
        mirrorDiv = document.createElement('div');
        mirrorText = document.createTextNode('');
        mirrorSpan = document.createElement('span');
        mirrorSpan.textContent = '\u200b';
        mirrorDiv.append(mirrorText, mirrorSpan);
        mirrorDiv.style.cssText = 'position:absolute;top:0;left:0;height:auto;box-sizing:border-box;border:0;';
        mirrorHost.appendChild(mirrorDiv);
        lastMirrorStyles = new Array(MIRROR_PROPS.length);
        lastMirrorWidth = '';
    }
    if (!mirrorHost.isConnected && document.body) {
        document.body.appendChild(mirrorHost);
    }
    return { div: mirrorDiv, text: mirrorText, span: mirrorSpan };
}

function measureCaretTop(textarea, pos) {
    const cs = getComputedStyle(textarea);
    const { div, text, span } = getMirrorElements();

    for (let i = 0; i < MIRROR_PROPS.length; i++) {
        const p = MIRROR_PROPS[i];
        let val = cs[p];
        if (p === 'whiteSpace') val = val || 'pre-wrap';
        else if (p === 'overflowWrap') val = val || 'break-word';
        if (lastMirrorStyles[i] !== val) {
            div.style[p] = val;
            lastMirrorStyles[i] = val;
        }
    }
    const widthVal = `${textarea.clientWidth}px`;
    if (lastMirrorWidth !== widthVal) {
        div.style.width = widthVal;
        lastMirrorWidth = widthVal;
    }

    try {
        text.nodeValue = textarea.value.slice(0, pos);
        const top = span.offsetTop;
        const height = span.offsetHeight;
        return { top, height };
    } finally {
        text.nodeValue = '';
    }
}

export function caretViewportY(textarea, pos) {
    const { top, height } = measureCaretTop(textarea, pos);
    const rect = textarea.getBoundingClientRect();
    return rect.top + textarea.clientTop + top - textarea.scrollTop + height / 2;
}

export function alignCaret(textarea, pos, mouseY) {
    const { top, height } = measureCaretTop(textarea, pos);
    if (textarea.scrollHeight > textarea.clientHeight + 2) {
        textarea.scrollTop = Math.max(0, top - textarea.clientHeight / 2);
    }
    const rect = textarea.getBoundingClientRect();
    const caretY = rect.top + textarea.clientTop + top - textarea.scrollTop + height / 2;
    const chat = document.getElementById('chat');
    if (chat) scrollChatBy(chat, caretY - mouseY);
}

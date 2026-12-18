# Changelog

## 2.1.0

- **Added message-to-message navigation hotkeys (`Alt + Page Up` / `Alt + Page Down`):**
  - Scrolls `#chat` directly to the top of the previous or next visible message (accounting for `#chat` top padding and supporting key-repeat when held).
  - When partway down a tall message, `Alt + Page Up` snaps to the top of that message first, and the next press moves to the previous message.
  - Added **Previous message hotkey** and **Next message hotkey** controls (with Reset buttons and conflict checks) in **Extensions → Hover Edit**.

## 2.0.0

- **Complete ground-up rewrite** into modular ES modules (`index.js`, `style.css`, and `src/*`) with full feature and settings parity with 1.6.4.
- **Fixed scroll-back overwrites from message-formatting extensions:**
  - Waits for SillyTavern's `MESSAGE_UPDATED` lifecycle event in addition to editor removal.
  - Guards the restored caret viewport position with a quiet-settling `MutationObserver`, `ResizeObserver`, and programmatic `#chat` scroll-drift detector so late DOM/card/iframe rewrites or external scroll jumps are automatically corrected.
  - Yields immediately on any genuine user input (`wheel`, `touchstart`, `pointerdown`, non-modifier `keydown`) and cleans up automatically on `CHAT_CHANGED`.
  - Ignores `<style>`, `<script>`, `<noscript>`, and `<template>` nodes when collecting visible rendered text, preventing injected formatting-extension code from corrupting text mapping.
  - Adds nearby-anchor and proportional `.mes_text` fallbacks when a formatting extension hides or replaces the edited text block with a visual widget.
- **SillyTavern 1.19.x alignment:**
  - Uses `SillyTavern.getContext()` APIs natively (`deleteMessage` directly without edit-mode flicker, `humanizedDateTime`, `callGenericPopup`, `swipe.refresh`, `getTokenCountAsync`, `eventSource`/`eventTypes`) with fallbacks for older versions.
  - Respects `powerUserSettings.auto_save_msg_edits` when `Escape` is pressed inside an editor.
- **Performance & polish:**
  - O(1) ASCII lookup tables for text normalization, single-pass visible-text TreeWalker, passive `pointermove` tracking, and scoped `style.css` instead of inline styles.

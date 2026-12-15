/*
 * noVNC: HTML5 VNC client
 * Copyright (C) 2019 The noVNC Authors
 * Licensed under MPL 2.0 or any later version (see LICENSE.txt)
 */

import * as Log from '../util/logging.js';
import { stopEvent } from '../util/events.js';
import * as KeyboardUtil from "./util.js";
import KeyTable from "./keysym.js";
import keysyms from "./keysymdef.js";
import imekeys from "./imekeys.js";
import * as browser from "../util/browser.js";

//
// Keyboard event handler
//

const thresholdTime = 16;
export default class Keyboard {
    constructor(screenInput, touchInput, keyboardInput, rfb = null) {
        this._screenInput = screenInput;
        this._touchInput = touchInput;
        this._rfb = rfb;

        this._keyDownList = {};         // List of depressed keys
                                        // (even if they are happy)
        this._altGrArmed = false;       // Windows AltGr detection

        this._rfbKeyQueue = [];
        this._lastSendTime = 0;

        this._layoutMap = null;

        if (keyboardInput?.getLayoutMap) {
            keyboardInput.getLayoutMap().then((map) => {
                this._layoutMap = map;
                Log.Debug("Loaded keyboard layout map");
            }).catch((err) => {
                Log.Error("Failed to get layout map:", err);
            });
        }

        // keep these here so we can refer to them later
        this._eventHandlers = {
            'keyup': this._handleKeyUp.bind(this),
            'keydown': this._handleKeyDown.bind(this),
            'blur': this._allKeysUp.bind(this),
            'compositionstart': this._handleCompositionStart.bind(this),
            'compositionend': this._handleCompositionEnd.bind(this),
            'compositionupdate': this._handleCompositionUpdate.bind(this),
            'input': this._handleInput.bind(this),
            'paste': this._handlePaste.bind(this)
        };

        // ===== EVENT HANDLERS =====
        this.onkeyevent = () => {}; // Handler for key press/release

        this._enableIME = false;
        this._imeStarted = false;
        this._lastKeyboardInput = null;
        this._keyboardInputReset();
        this._translateShortcuts = true;
    }

    // ===== PUBLIC METHODS =====

    get enableIME() { return this._enableIME; }
    set enableIME(val) {
        if (!val && this._enableIME != val) {
            this._imeStarted = false;
            this._keyboardInputReset();
        }

        this._enableIME = val;
        this.focus();
    }

    get translateShortcuts() { return this._translateShortcuts; }
    set translateShortcuts(value) { this._translateShortcuts = value; }

    // ===== PRIVATE METHODS =====

    clearKeysDown(event) {
        // On some Operating systems, the browser will lose key up events when a shortcut key combination triggers something
        // on the OS that is outside the scope of the browser. For example, MacOS Cmd+Shift+Ctrl+4 brings up a screen capture
        // tool and the browser only recieves some of the key down events, but not the key up events. This leaves the server
        // out of sync, with cetain keys stuck down. This attempts to discover and fix these occurances in a OS nuetral way
        if (event) {
            for (const [key, value] of Object.entries(this._keyDownList)) {
                switch (key) {
                    case "ControlLeft":
                    case "ControlRight":
                        if (!event.ctrlKey) {
                            Log.Error("A control key is stuck down, sending up.");
                            this._sendKeyEvent(value, key, false);
                        }
                        break;
                    case "MetaLeft":
                    case "MetaRight":
                        if (!event.metaKey) {
                            Log.Error("A meta key is stuck down, sending up.");
                            this._sendKeyEvent(value, key, false);
                        }
                        break;
                    case "AltLeft":
                    case "AltRight":
                        if (!event.altKey) {
                            Log.Error("A alt key is stuck down, sending up. ");
                            this._sendKeyEvent(value, key, false);
                        }
                        break;
                    case "ShiftRight":
                    case "ShiftLeft":
                        if (!event.shiftKey) {
                            Log.Error("A shift key is stuck down, sending up.");
                            this._sendKeyEvent(value, key, false);
                        }
                        break;
                }
            }
        }
    }

    _scheduleRfbKeySend() {
        if (this._rfbKeyQueue.length === 0) return;

        const process = (timestamp) => {
            const elapsed = timestamp - this._lastSendTime;
            if (elapsed > thresholdTime) {
                while (this._rfbKeyQueue.length > 0) {
                    const event = this._rfbKeyQueue.shift();
                    Log.Debug("onkeyevent " + (event.down ? "down" : "up") +
                        ", keysym: " + event.keysym, ", code: " + event.code);
                    this.onkeyevent(event.keysym, event.code, event.down);
                }
                this._lastSendTime = timestamp;
            }

            if (this._rfbKeyQueue.length > 0) {
                requestAnimationFrame(process);
            }
        };

        requestAnimationFrame(process);
    }

    _sendKeyEvent(keysym, code, down) {
        if (down) {
            this._keyDownList[code] = keysym;
        } else {
            // Do we really think this key is down?
            if (!(code in this._keyDownList)) {
                return;
            }
            delete this._keyDownList[code];
        }

        this._rfbKeyQueue.push({keysym: keysym, code: code, down: down});
        this._scheduleRfbKeySend();
    }

    _sendKeyStroke(keySym, code) {
        this._sendKeyEvent(keySym, code, true);
        this._sendKeyEvent(keySym, code, false);
    }

    _getKeyCode(e) {
        const code = KeyboardUtil.getKeycode(e);
        if (code !== 'Unidentified') {
            return code;
        }

        // Unstable, but we don't have anything else to go on
        if (e.keyCode) {
            // 229 is used for composition events
            if (e.keyCode !== 229) {
                return 'Platform' + e.keyCode;
            }
        }

        // A precursor to the final DOM3 standard. Unfortunately it
        // is not layout independent, so it is as bad as using keyCode
        if (e.keyIdentifier) {
            // Non-character key?
            if (!e.keyIdentifier.startsWith('U+')) {
                return e.keyIdentifier;
            }

            const codepoint = parseInt(e.keyIdentifier.substring(2), 16);
            const char = String.fromCharCode(codepoint).toUpperCase();

            return 'Platform' + char.charCodeAt();
        }

        return 'Unidentified';
    }

    _clearTouchInputAsync() {
        const ti = this._touchInput;
        if (!ti) return;
        setTimeout(() => {
            if (!this._imeStarted) {
                ti.value = '';
            }
        }, 0);
    }

    _showImePreedit(text) {
        let el = document.getElementById('noVNC_ime_preedit');
        if (!text) {
            if (el) el.style.display = 'none';
            return;
        }
        if (!el) {
            el = document.createElement('div');
            el.id = 'noVNC_ime_preedit';
            el.style.cssText =
                'position:fixed;z-index:99999;pointer-events:none;padding:3px 9px;border-radius:6px;' +
                'background:rgba(32,32,30,0.96);color:#f5f5f4;border:1px solid rgba(255,255,255,0.18);' +
                'box-shadow:0 4px 14px rgba(0,0,0,0.45);font:14px/1.35 -apple-system,BlinkMacSystemFont,sans-serif;' +
                'text-decoration:underline;text-underline-offset:3px;white-space:pre;max-width:60vw;' +
                'overflow:hidden;text-overflow:ellipsis';
            document.body.appendChild(el);
        }
        const ti = this._touchInput;
        const rc = ti ? ti.getBoundingClientRect() : { left: 120, top: window.innerHeight - 95 };
        const x = Math.max(12, Math.min(window.innerWidth - 160, rc.left || 120));
        const y = Math.max(8, (rc.top || window.innerHeight - 95) - 30);
        el.textContent = text;
        el.style.left = x + 'px';
        el.style.top = y + 'px';
        el.style.display = 'block';
    }

    _sendCtrlV() {
        if ('MetaLeft' in this._keyDownList) {
            this._sendKeyEvent(this._keyDownList.MetaLeft, 'MetaLeft', false);
        }
        if ('MetaRight' in this._keyDownList) {
            this._sendKeyEvent(this._keyDownList.MetaRight, 'MetaRight', false);
        }
        this._sendKeyEvent(KeyTable.XK_Control_L, 'ControlLeft', true);
        this._sendKeyEvent(118, 'KeyV', true);
        this._sendKeyEvent(118, 'KeyV', false);
        this._sendKeyEvent(KeyTable.XK_Control_L, 'ControlLeft', false);
        if (this._scheduleCaretSync) {
            this._scheduleCaretSync(220);
        }
    }

    _utf8ByteLen(text) {
        if (typeof TextEncoder !== 'undefined') {
            return new TextEncoder().encode(text).length;
        }
        return text.length * 3;
    }

    _enqueueClipboardCommit(text, delayMs = 55) {
        if (!text || !this._rfb || !this._rfb.clipboardPasteFrom) return false;
        if (this._utf8ByteLen(text) > 262144) return false;
        if (!this._clipCommitQueue) this._clipCommitQueue = [];
        // Coalesce consecutive queued commits waiting behind the active one so
        // rapid IME/voice bursts paste in order without clobbering Xvnc clipboard.
        if (this._clipCommitInFlight && this._clipCommitQueue.length > 0) {
            const last = this._clipCommitQueue[this._clipCommitQueue.length - 1];
            if (this._utf8ByteLen(last.text + text) <= 262144) {
                last.text += text;
                last.delayMs = Math.max(last.delayMs, delayMs);
                return true;
            }
        }
        this._clipCommitQueue.push({ text, delayMs });
        if (!this._clipCommitInFlight) {
            this._drainClipboardCommitQueue();
        }
        return true;
    }

    _drainClipboardCommitQueue() {
        if (!this._clipCommitQueue || this._clipCommitQueue.length === 0) {
            this._clipCommitInFlight = false;
            return;
        }
        this._clipCommitInFlight = true;
        const item = this._clipCommitQueue.shift();
        this._rfb.clipboardPasteFrom(item.text, true);
        this._clipCommitTimer = setTimeout(() => {
            this._clipCommitTimer = null;
            this._sendCtrlV();
            // Leave a brief gap for remote app to read X11 CLIPBOARD before next queued commit
            this._clipCommitNextTimer = setTimeout(() => {
                this._clipCommitNextTimer = null;
                this._drainClipboardCommitQueue();
            }, 35);
        }, item.delayMs);
    }

    _sendUnicodeText(text) {
        if (!text) return;
        let hasNonAscii = false;
        for (const ch of text) {
            if (ch.codePointAt(0) > 127) {
                hasNonAscii = true;
                break;
            }
        }
        // Commit non-ASCII / Chinese / voice text via serialized single-MIME clipboard + Ctrl+V
        // to avoid exhausting Xvnc 248-keycode dynamic keysym slots or clobbering rapid commits.
        if (hasNonAscii && this._rfb && this._rfb.clipboardPasteFrom) {
            if (this._enqueueClipboardCommit(text, 55)) {
                return;
            }
            return;
        }
        for (const ch of text) {
            if (ch === '\r') continue;
            if (ch === '\n') {
                this._sendKeyStroke(KeyTable.XK_Return, 'Enter');
                continue;
            }
            if (ch === '\t') {
                this._sendKeyStroke(KeyTable.XK_Tab, 'Tab');
                continue;
            }
            const sym = keysyms.lookup(ch.codePointAt(0));
            if (sym) {
                this._sendKeyStroke(sym, 'Unidentified');
            }
        }
    }

    _handlePaste(e) {
        if (!this._rfb || this._rfb._rfbConnectionState !== 'connected' || this._rfb._viewOnly) {
            return;
        }
        // Never hijack paste inside local noVNC UI inputs (e.g. clipboard panel, settings)
        if (this._rfb.isLocalEditableFocused && this._rfb.isLocalEditableFocused()) {
            return;
        }
        if (this._pendingCmdV) {
            clearTimeout(this._pendingCmdV);
            this._pendingCmdV = null;
        }
        const cd = e.clipboardData;
        if (!cd) return;
        e.preventDefault();
        if (this._rfb.clipboardUp === false) {
            return;
        }
        let hasImg = false;
        if (cd.items) {
            for (let i = 0; i < cd.items.length; i++) {
                const it = cd.items[i];
                if (it.kind === 'file' && it.type && it.type.startsWith('image/')) {
                    hasImg = true;
                    break;
                }
            }
        }
        // External mac-clipboard-sync.py populates X11 CLIPBOARD for images; just send Ctrl+V.
        if (hasImg) {
            this._sendCtrlV();
            return;
        }
        const txt = cd.getData('text/plain');
        if (!txt) return;
        if (this._utf8ByteLen(txt) <= 262144 && this._rfb.clipboardPasteFrom) {
            this._enqueueClipboardCommit(txt, 80);
        } else {
            // Large text (>256KB UTF-8) is synced to X11 by mac-clipboard-sync.py; trigger remote paste.
            this._sendCtrlV();
        }
    }

    _handleCompositionStart(e) {
        Log.Debug("Composition started: " + e.data);
        this._imeStarted = true;
        this._lastKeyboardInput = "";
        if (this._fetchRemoteCaret) {
            this._fetchRemoteCaret(true);
        }
        this._showImePreedit(e.data || "");
    }

    _handleCompositionUpdate(e) {
        Log.Debug("Composition update: " + e.data);
        this._showImePreedit(typeof e.data === "string" ? e.data : "");
    }

    _handleCompositionEnd(e) {
        Log.Debug("Composition ended: " + e.data);
        this._showImePreedit("");
        const text = (typeof e.data === "string" && e.data.length > 0)
            ? e.data
            : (this._touchInput.value || "");
        this._lastCommittedText = text;
        this._lastCommittedAt = Date.now();
        this._imeStarted = false;
        this._lastKeyboardInput = "";
        if (text) {
            if (this._nudgeCaretByText) {
                this._nudgeCaretByText(text);
            }
            this._sendUnicodeText(text);
        }
        if (this._scheduleCaretSync) {
            this._scheduleCaretSync(220);
        }
        this._clearTouchInputAsync();
    }

    _handleInput(e) {
        Log.Debug("Current buffer: " + this._touchInput.value + " Input: " + e.data + " isComposing: " + e.isComposing + " input.type: " + e.inputType);
        if (e.isComposing || e.inputType === "insertCompositionText") {
            return;
        }
        if (e.inputType && (e.inputType.startsWith("delete") || e.inputType.startsWith("history"))) {
            this._clearTouchInputAsync();
            return;
        }
        const text = (typeof e.data === "string" && e.data.length > 0)
            ? e.data
            : (this._touchInput.value || "");
        if (Date.now() - (this._lastCommittedAt || 0) < 120 &&
            text === this._lastCommittedText) {
            this._clearTouchInputAsync();
            return;
        }
        if (text) {
            this._sendUnicodeText(text);
        }
        this._clearTouchInputAsync();
    }

    _keyboardInputReset() {
        this._touchInput.value = "";
        this._lastKeyboardInput = this._touchInput.value;
    }

    _handleKeyDown(e) {
        Log.Debug("Key Down: " + e.keyCode + " isComposing: " + e.isComposing);
        if (e.isComposing || e.keyCode === 229) {
            //skip event if IME related
            Log.Debug("Skipping keydown, IME interaction, keycode: " + e.keyCode);
            return;
        }

        const code = this._getKeyCode(e);
        let keysym = KeyboardUtil.getKeysym(e);
        this.clearKeysDown(e);
        Log.Debug("Key Down: " + e.keyCode + " code: " + code + " keysym: " + keysym);

        if (e.ctrlKey && !e.metaKey && !e.altKey) {
            const layoutChar = this._getLayoutChar(code);
            if (layoutChar?.length === 1) {
                const charCode = layoutChar.charCodeAt(0);
                const layoutKeysym = keysyms.lookup(charCode);
                if (layoutKeysym) {
                    keysym = layoutKeysym;
                    Log.Debug(`Remapped keysym for Ctrl+: ${layoutChar} (${layoutKeysym})`);
                }
            }
        }

        // Windows doesn't have a proper AltGr, but handles it using
        // fake Ctrl+Alt. However the remote end might not be Windows,
        // so we need to merge those in to a single AltGr event. We
        // detect this case by seeing the two key events directly after
        // each other with a very short time between them (<50ms).
        if (this._altGrArmed) {
            this._altGrArmed = false;
            clearTimeout(this._altGrTimeout);

            if ((code === "AltRight") &&
                ((e.timeStamp - this._altGrCtrlTime) < 50)) {
                // FIXME: We fail to detect this if either Ctrl key is
                //        first manually pressed as Windows then no
                //        longer sends the fake Ctrl down event. It
                //        does however happily send real Ctrl events
                //        even when AltGr is already down. Some
                //        browsers detect this for us though and set the
                //        key to "AltGraph".
                keysym = KeyTable.XK_ISO_Level3_Shift;
            } else {
                this._sendKeyEvent(KeyTable.XK_Control_L, "ControlLeft", true);
            }
        }

        // We cannot handle keys we cannot track, but we also need
        // to deal with virtual keyboards which omit key info
        if (code === 'Unidentified') {
            if (keysym) {
                // If it's a virtual keyboard then it should be
                // sufficient to just send press and release right
                // after each other
                this._sendKeyStroke(keysym, code);
            }

            stopEvent(e);
            return;
        }

        // Full macOS keyboard ergonomics (Cmd/Ctrl/Option + Shift selection + browser Cmd+R/Q/H/M passthrough)
        if (browser.isMac() && this._translateShortcuts) {
            const sendCombo = (sym, keyCode, ctrl, shift) => {
                const hc = 'ControlLeft' in this._keyDownList;
                const hcr = 'ControlRight' in this._keyDownList;
                const ha = 'AltLeft' in this._keyDownList;
                const har = 'AltRight' in this._keyDownList;
                const hs = 'ShiftLeft' in this._keyDownList || 'ShiftRight' in this._keyDownList;
                if ('MetaLeft' in this._keyDownList) {
                    this._sendKeyEvent(this._keyDownList.MetaLeft, 'MetaLeft', false);
                }
                if ('MetaRight' in this._keyDownList) {
                    this._sendKeyEvent(this._keyDownList.MetaRight, 'MetaRight', false);
                }
                if (hc) this._sendKeyEvent(this._keyDownList.ControlLeft, 'ControlLeft', false);
                if (hcr) this._sendKeyEvent(this._keyDownList.ControlRight, 'ControlRight', false);
                if (ha) this._sendKeyEvent(this._keyDownList.AltLeft, 'AltLeft', false);
                if (har) this._sendKeyEvent(this._keyDownList.AltRight, 'AltRight', false);
                if (ctrl) this._sendKeyEvent(KeyTable.XK_Control_L, 'ControlLeft', true);
                if (shift && !hs) this._sendKeyEvent(KeyTable.XK_Shift_L, 'ShiftLeft', true);
                this._sendKeyEvent(sym, keyCode, true);
                this._sendKeyEvent(sym, keyCode, false);
                if (shift && !hs) this._sendKeyEvent(KeyTable.XK_Shift_L, 'ShiftLeft', false);
                if (ctrl) this._sendKeyEvent(KeyTable.XK_Control_L, 'ControlLeft', false);
                if (hc) this._sendKeyEvent(KeyTable.XK_Control_L, 'ControlLeft', true);
                if (hcr) this._sendKeyEvent(KeyTable.XK_Control_R, 'ControlRight', true);
                if (ha) this._sendKeyEvent(KeyTable.XK_Mode_switch, 'AltLeft', true);
                if (har) this._sendKeyEvent(KeyTable.XK_ISO_Level3_Shift, 'AltRight', true);
            };

            // Suppress bare MetaLeft/MetaRight forwarding to Alt_L on macOS
            if (code === 'MetaLeft' || code === 'MetaRight') {
                stopEvent(e);
                return;
            }

            // 1) Cmd+<key> (with Shift selection support & browser Cmd+R/Q/H/M passthrough)
            if (code !== 'ShiftLeft' && code !== 'ShiftRight' &&
                e.metaKey && !e.ctrlKey && !e.altKey) {
                if (code === 'ArrowLeft') { sendCombo(KeyTable.XK_Home, 'Home', false, e.shiftKey); stopEvent(e); return; }
                if (code === 'ArrowRight') { sendCombo(KeyTable.XK_End, 'End', false, e.shiftKey); stopEvent(e); return; }
                if (code === 'ArrowUp') { sendCombo(KeyTable.XK_Home, 'Home', true, e.shiftKey); stopEvent(e); return; }
                if (code === 'ArrowDown') { sendCombo(KeyTable.XK_End, 'End', true, e.shiftKey); stopEvent(e); return; }
                if (code === 'Backspace') {
                    sendCombo(KeyTable.XK_Home, 'Home', false, true);
                    sendCombo(KeyTable.XK_BackSpace, 'Backspace', false, false);
                    stopEvent(e);
                    return;
                }
                if (code === 'KeyR' || code === 'KeyQ' || code === 'KeyH' || code === 'KeyM') {
                    return;
                }
                if (code === 'KeyV' && !e.shiftKey) {
                    if ('MetaLeft' in this._keyDownList) {
                        this._sendKeyEvent(this._keyDownList.MetaLeft, 'MetaLeft', false);
                    }
                    if ('MetaRight' in this._keyDownList) {
                        this._sendKeyEvent(this._keyDownList.MetaRight, 'MetaRight', false);
                    }
                    if (this._pendingCmdV) clearTimeout(this._pendingCmdV);
                    this._pendingCmdV = setTimeout(() => {
                        this._pendingCmdV = null;
                        this._sendCtrlV();
                    }, 100);
                    return;
                }
                const km = /^Key([A-Z])$/.exec(code);
                if (km) {
                    keysym = km[1].charCodeAt(0) + (e.shiftKey ? 0 : 32);
                }
                sendCombo(keysym, code, true, e.shiftKey);
                stopEvent(e);
                return;
            }

            // 2) Ctrl+<key> (macOS Cocoa / Emacs line editing; Ctrl+C stays untouched for SIGINT)
            if (code !== 'ControlLeft' && code !== 'ControlRight' &&
                e.ctrlKey && !e.metaKey && !e.altKey) {
                if (code === 'KeyA') { sendCombo(KeyTable.XK_Home, 'Home', false, false); stopEvent(e); return; }
                if (code === 'KeyE') { sendCombo(KeyTable.XK_End, 'End', false, false); stopEvent(e); return; }
                if (code === 'KeyB') { sendCombo(KeyTable.XK_Left, 'ArrowLeft', false, false); stopEvent(e); return; }
                if (code === 'KeyF') { sendCombo(KeyTable.XK_Right, 'ArrowRight', false, false); stopEvent(e); return; }
                if (code === 'KeyP') { sendCombo(KeyTable.XK_Up, 'ArrowUp', false, false); stopEvent(e); return; }
                if (code === 'KeyN') { sendCombo(KeyTable.XK_Down, 'ArrowDown', false, false); stopEvent(e); return; }
                if (code === 'KeyD') { sendCombo(KeyTable.XK_Delete, 'Delete', false, false); stopEvent(e); return; }
                if (code === 'KeyH') { sendCombo(KeyTable.XK_BackSpace, 'Backspace', false, false); stopEvent(e); return; }
                if (code === 'KeyK') {
                    sendCombo(KeyTable.XK_End, 'End', false, true);
                    sendCombo(KeyTable.XK_BackSpace, 'Backspace', false, false);
                    stopEvent(e);
                    return;
                }
                if (code === 'KeyU') {
                    sendCombo(KeyTable.XK_Home, 'Home', false, true);
                    sendCombo(KeyTable.XK_BackSpace, 'Backspace', false, false);
                    stopEvent(e);
                    return;
                }
                if (code === 'KeyW') { sendCombo(KeyTable.XK_BackSpace, 'Backspace', true, false); stopEvent(e); return; }
            }

            // 3) Option+<Arrow/Backspace/Delete/Tab> (with Shift word selection & Alt+Tab window switch)
            if (code !== 'AltLeft' && code !== 'AltRight' &&
                e.altKey && !e.metaKey && !e.ctrlKey) {
                if (code === 'Tab') {
                    const ha = 'AltLeft' in this._keyDownList;
                    const har = 'AltRight' in this._keyDownList;
                    const hs = 'ShiftLeft' in this._keyDownList || 'ShiftRight' in this._keyDownList;
                    if (ha) this._sendKeyEvent(KeyTable.XK_Mode_switch, 'AltLeft', false);
                    if (har) this._sendKeyEvent(KeyTable.XK_ISO_Level3_Shift, 'AltRight', false);
                    this._sendKeyEvent(KeyTable.XK_Alt_L, 'AltLeft', true);
                    if (e.shiftKey && !hs) this._sendKeyEvent(KeyTable.XK_Shift_L, 'ShiftLeft', true);
                    this._sendKeyEvent(KeyTable.XK_Tab, 'Tab', true);
                    this._sendKeyEvent(KeyTable.XK_Tab, 'Tab', false);
                    if (e.shiftKey && !hs) this._sendKeyEvent(KeyTable.XK_Shift_L, 'ShiftLeft', false);
                    this._sendKeyEvent(KeyTable.XK_Alt_L, 'AltLeft', false);
                    if (ha) this._sendKeyEvent(KeyTable.XK_Mode_switch, 'AltLeft', true);
                    if (har) this._sendKeyEvent(KeyTable.XK_ISO_Level3_Shift, 'AltRight', true);
                    stopEvent(e);
                    return;
                }
                if (code === 'ArrowLeft') { sendCombo(KeyTable.XK_Left, 'ArrowLeft', true, e.shiftKey); stopEvent(e); return; }
                if (code === 'ArrowRight') { sendCombo(KeyTable.XK_Right, 'ArrowRight', true, e.shiftKey); stopEvent(e); return; }
                if (code === 'Backspace') { sendCombo(KeyTable.XK_BackSpace, 'Backspace', true, false); stopEvent(e); return; }
                if (code === 'Delete') { sendCombo(KeyTable.XK_Delete, 'Delete', true, false); stopEvent(e); return; }
            }
        }

        // Alt behaves more like AltGraph on macOS, so shuffle the
        // keys around a bit to make things more sane for the remote
        // server. This method is used by RealVNC and TigerVNC (and
        // possibly others).
        if (browser.isMac() || browser.isIOS()) {
            switch (keysym) {
                case KeyTable.XK_Super_L:
                    keysym = KeyTable.XK_Alt_L;
                    break;
                case KeyTable.XK_Super_R:
                    keysym = KeyTable.XK_Super_L;
                    break;
                case KeyTable.XK_Alt_L:
                    keysym = KeyTable.XK_Mode_switch;
                    break;
                case KeyTable.XK_Alt_R:
                    keysym = KeyTable.XK_ISO_Level3_Shift;
                    break;
            }
        }

        // Is this key already pressed? If so, then we must use the
        // same keysym or we'll confuse the server
        if (code in this._keyDownList) {
            keysym = this._keyDownList[code];
        }

        // macOS doesn't send proper key events for modifiers, only
        // state change events. That gets extra confusing for CapsLock
        // which toggles on each press, but not on release. So pretend
        // it was a quick press and release of the button.
        if ((browser.isMac() || browser.isIOS()) && (code === 'CapsLock')) {
            this._sendKeyStroke(KeyTable.XK_Caps_Lock, 'CapsLock');
            stopEvent(e);
            return;
        }

        // Windows doesn't send proper key releases for a bunch of
        // Japanese IM keys so we have to fake the release right away
        const jpBadKeys = [ KeyTable.XK_Zenkaku_Hankaku,
                            KeyTable.XK_Eisu_toggle,
                            KeyTable.XK_Katakana,
                            KeyTable.XK_Hiragana,
                            KeyTable.XK_Romaji ];
        if (browser.isWindows() && jpBadKeys.includes(keysym)) {
            this._sendKeyStroke(keysym, code);
            stopEvent(e);
            return;
        }

        stopEvent(e);

        // Possible start of AltGr sequence? (see above)
        if ((code === "ControlLeft") && browser.isWindows() &&
            !("ControlLeft" in this._keyDownList)) {
            this._altGrArmed = true;
            this._altGrTimeout = setTimeout(this._handleAltGrTimeout.bind(this), 100);
            this._altGrCtrlTime = e.timeStamp;
            return;
        }

        this._sendKeyEvent(keysym, code, true);
    }

    _handleKeyUp(e) {
        Log.Debug("Key Up: " + e.keyCode + " Buffer: " + this._touchInput.value);
        if (e.isComposing || e.keyCode === 229) {
            //skip IME related events
            Log.Debug("Skipping keyup, IME interaction, keycode: " + e.keyCode);
            return;
        }
        const code = this._getKeyCode(e);
        stopEvent(e);

        // We can't get a release in the middle of an AltGr sequence, so
        // abort that detection
        if (this._altGrArmed) {
            this._altGrArmed = false;
            clearTimeout(this._altGrTimeout);
            this._sendKeyEvent(KeyTable.XK_Control_L, "ControlLeft", true);
        }

        // See comment in _handleKeyDown()
        if ((browser.isMac() || browser.isIOS()) && (code === 'CapsLock')) {
            this._sendKeyStroke(KeyTable.XK_Caps_Lock, 'CapsLock');
            return;
        }

        this._sendKeyEvent(this._keyDownList[code], code, false);

        // Windows has a rather nasty bug where it won't send key
        // release events for a Shift button if the other Shift is still
        // pressed
        if (browser.isWindows() && ((code === 'ShiftLeft') ||
                                    (code === 'ShiftRight'))) {
            if ('ShiftRight' in this._keyDownList) {
                this._sendKeyEvent(this._keyDownList['ShiftRight'],
                                   'ShiftRight', false);
            }
            if ('ShiftLeft' in this._keyDownList) {
                this._sendKeyEvent(this._keyDownList['ShiftLeft'],
                                   'ShiftLeft', false);
            }
        }
    }

    _handleAltGrTimeout() {
        this._altGrArmed = false;
        clearTimeout(this._altGrTimeout);
        this._sendKeyEvent(KeyTable.XK_Control_L, "ControlLeft", true);
    }

    _allKeysUp() {
        if (this._showImePreedit) {
            this._showImePreedit("");
        }
        Log.Debug(">> Keyboard.allKeysUp");
        for (let code in this._keyDownList) {
            this._sendKeyEvent(this._keyDownList[code], code, false);
        }
        Log.Debug("<< Keyboard.allKeysUp");
    }

    _isIMEInteraction(e) {
        //input must come from touchinput (textarea) and ime must be enabled
        if (e.target !== this._touchInput || !this._enableIME) { return false; }

        //keyCode of 229 is IME composition
        if (e.keyCode === 229) {
            return true;
        }

        //unfortunately, IME interactions can come through as events
        //generally safe to ignore and let them come in as "input" events instead
        //we can't do that with none character keys though
        //Firefox does not seem to fire key events for IME interaction but Chrome does
        //TODO: potentially skip this for Firefox browsers, needs more testing with different IME types
        return e.keyCode in imekeys;
    }

    _getLayoutChar(code) {
        if (this._layoutMap?.get(code)) {
            return this._layoutMap.get(code);
        }
        return null;
    }

    // ===== PUBLIC METHODS =====

    focus(options = {}) {
        if (this._enableIME && options.virtualKeyboard !== false) {
            this._touchInput.focus();
        } else {
            this._screenInput.focus();
        }
    }

    blur() {
        if (this._enableIME) {
            this._touchInput.blur();
        } else {
            this._screenInput.blur();
        }
    }

    grab() {
        //Log.Debug(">> Keyboard.grab");
        this._screenInput.addEventListener('keydown', this._eventHandlers.keydown);
        this._screenInput.addEventListener('keyup', this._eventHandlers.keyup);

        this._touchInput.addEventListener('keydown', this._eventHandlers.keydown);
        this._touchInput.addEventListener('keyup', this._eventHandlers.keyup);
        this._touchInput.addEventListener('compositionstart', this._eventHandlers.compositionstart);
        this._touchInput.addEventListener('compositionupdate', this._eventHandlers.compositionupdate);
        this._touchInput.addEventListener('compositionend', this._eventHandlers.compositionend);
        this._touchInput.addEventListener('input', this._eventHandlers.input);

        // Release (key up) if window loses focus
        window.addEventListener('blur', this._eventHandlers.blur);
        document.addEventListener('paste', this._eventHandlers.paste);

        // Remote GTK3 caret sync (/ime-caret.json) with debounce & cooldown
        this._applyRemoteCaret = (d) => {
            if (!d || typeof d.x !== 'number' || typeof d.y !== 'number') return;
            if (this._caretNudgeUntil && Date.now() < this._caretNudgeUntil && d.ts && d.ts <= (this._lastCaretTs || 0)) {
                return;
            }
            const ti = this._touchInput;
            if (!ti) return;
            const cv = (this._screenInput && this._screenInput.tagName === 'CANVAS')
                ? this._screenInput
                : document.querySelector('#noVNC_container canvas');
            if (!cv || !cv.width || !cv.height) return;
            const rc = cv.getBoundingClientRect();
            if (!rc.width || !rc.height) return;
            const sx = rc.width / cv.width;
            const sy = rc.height / cv.height;
            const x = Math.max(16, Math.min(window.innerWidth - 40, Math.round(rc.left + d.x * sx)));
            const y = Math.max(16, Math.min(window.innerHeight - 28, Math.round(rc.top + d.y * sy)));
            const h = Math.max(14, Math.min(48, Math.round((d.h || 20) * sy)));
            this._lastCaretTs = d.ts || 0;
            this._lastCaretH = h;
            ti.style.position = 'fixed';
            ti.style.left = x + 'px';
            ti.style.top = y + 'px';
            ti.style.height = h + 'px';
            const pe = document.getElementById('noVNC_ime_preedit');
            if (pe && pe.style.display !== 'none') {
                pe.style.left = Math.max(12, Math.min(window.innerWidth - 160, x)) + 'px';
                pe.style.top = Math.max(8, y - 30) + 'px';
            }
        };
        this._nudgeCaretByText = (txt) => {
            if (!txt) return;
            const ti = this._touchInput;
            if (!ti) return;
            const cur = parseFloat(ti.style.left);
            if (!Number.isFinite(cur)) return;
            const h = this._lastCaretH || 18;
            let dx = 0;
            for (const ch of txt) {
                dx += ch.codePointAt(0) > 127 ? h * 0.83 : h * 0.47;
            }
            const nx = Math.max(16, Math.min(window.innerWidth - 40, Math.round(cur + dx)));
            ti.style.left = nx + 'px';
            this._caretNudgeUntil = Date.now() + 400;
        };
        this._fetchRemoteCaret = (force = false) => {
            const now = Date.now();
            if (!force && this._lastCaretFetch && now - this._lastCaretFetch < 1500) return;
            if (this._caretInflight) return;
            this._lastCaretFetch = now;
            this._caretInflight = true;
            fetch('./ime-caret.json', { cache: 'no-store' })
                .then(r => (r.ok ? r.json() : null))
                .then(d => { if (d) this._applyRemoteCaret(d); })
                .catch(() => {})
                .finally(() => { this._caretInflight = false; });
        };
        this._scheduleCaretSync = (ms = 300) => {
            clearTimeout(this._caretTimer);
            this._caretTimer = setTimeout(() => this._fetchRemoteCaret(false), Math.max(250, ms));
        };
        this._onCaretMouseUp = (e) => {
            if (e.button !== 0) return;
            this._scheduleCaretSync(280);
        };
        this._onCaretKeyUp = (e) => {
            if (this._imeStarted) return;
            this._scheduleCaretSync(e.key === 'Meta' ? 350 : 300);
        };
        this._onCaretFocus = () => this._scheduleCaretSync(250);
        this._screenInput.addEventListener('mouseup', this._onCaretMouseUp, true);
        window.addEventListener('keyup', this._onCaretKeyUp, true);
        window.addEventListener('focus', this._onCaretFocus);
        this._scheduleCaretSync(500);

        //Log.Debug("<< Keyboard.grab");
    }

    ungrab() {
        //Log.Debug(">> Keyboard.ungrab");
        this._screenInput.removeEventListener('keydown', this._eventHandlers.keydown);
        this._screenInput.removeEventListener('keyup', this._eventHandlers.keyup);

        this._touchInput.removeEventListener('keydown', this._eventHandlers.keydown);
        this._touchInput.removeEventListener('keyup', this._eventHandlers.keyup);
        this._touchInput.removeEventListener('compositionstart', this._eventHandlers.compositionstart);
        this._touchInput.removeEventListener('compositionupdate', this._eventHandlers.compositionupdate);
        this._touchInput.removeEventListener('compositionend', this._eventHandlers.compositionend);
        this._touchInput.removeEventListener('input', this._eventHandlers.input);

        window.removeEventListener('blur', this._eventHandlers.blur);
        document.removeEventListener('paste', this._eventHandlers.paste);
        clearTimeout(this._caretTimer);
        if (this._pendingCmdV) {
            clearTimeout(this._pendingCmdV);
            this._pendingCmdV = null;
        }
        if (this._clipCommitTimer) {
            clearTimeout(this._clipCommitTimer);
            this._clipCommitTimer = null;
        }
        if (this._clipCommitNextTimer) {
            clearTimeout(this._clipCommitNextTimer);
            this._clipCommitNextTimer = null;
        }
        this._clipCommitQueue = [];
        this._clipCommitInFlight = false;
        if (this._onCaretMouseUp) this._screenInput.removeEventListener('mouseup', this._onCaretMouseUp, true);
        if (this._onCaretKeyUp) window.removeEventListener('keyup', this._onCaretKeyUp, true);
        if (this._onCaretFocus) window.removeEventListener('focus', this._onCaretFocus);

        // Release (key up) all keys that are in a down state
        this._allKeysUp();

        //Log.Debug(">> Keyboard.ungrab");
    }
}

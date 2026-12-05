import test from "node:test";
import assert from "node:assert/strict";
import {bindControls, bindRemoteKeyboard} from "../web/controls.js";

function bindScreen(t, {canKey = () => true, hasEditorFocus = () => false} = {}) {
  t.mock.timers.enable({apis: ["setTimeout"]});
  let now = 100;
  t.mock.method(performance, "now", () => now);
  const animation = new Map();
  let nextAnimation = 0;
  const oldRun = globalThis.requestAnimationFrame;
  const oldCancel = globalThis.cancelAnimationFrame;
  globalThis.requestAnimationFrame = (callback) => {
    animation.set(++nextAnimation, callback);
    return nextAnimation;
  };
  globalThis.cancelAnimationFrame = (id) => animation.delete(id);
  const screen = Object.assign(new EventTarget(), {
    dataset: {},
    focus() {},
    setPointerCapture() {},
    getBoundingClientRect() { return {left: 0, top: 0, right: 100, bottom: 100, width: 100, height: 100}; },
  });
  const sent = [];
  const control = bindControls(screen, {
    getFrame: () => ({width: 100, height: 100, source: {width: 100, height: 100}}),
    canControl: () => true,
    canZoom: () => true,
    canKey,
    hasEditorFocus,
    tap: () => sent.push("tap"),
    send(input) {
      sent.push(input);
      return true;
    },
  });
  t.after(() => {
    control.release();
    globalThis.requestAnimationFrame = oldRun;
    globalThis.cancelAnimationFrame = oldCancel;
  });
  const pointer = (name, x, pointerType = "touch", timeStamp = now, pointerId = 1, y = 50) => {
    now = timeStamp;
    const event = Object.assign(new Event(name, {cancelable: true}), {
      isPrimary: pointerId === 1, pointerType, pointerId, clientX: x, clientY: y,
    });
    Object.defineProperty(event, "timeStamp", {value: timeStamp});
    screen.dispatchEvent(event);
  };
  return {
    control, sent, pointer,
    animations: () => animation.size,
    advance(timestamp) {
      now = timestamp;
      const pending = [...animation.values()];
      animation.clear();
      for (const callback of pending) callback(timestamp);
    },
  };
}

test("a tap sends on release, and quick drag sends the first move without waiting for a repaint", (t) => {
  const {control, sent, pointer} = bindScreen(t);
  pointer("pointerdown", 50);
  pointer("pointerup", 50);
  assert.deepEqual(sent.splice(0), ["tap"]);

  control.setTouchDrag(true);
  pointer("pointerdown", 50);
  pointer("pointermove", 52);
  assert.deepEqual(sent.map(input => input.action), ["down", "move"]);
  assert.equal(sent[1].x, 0.52);
  pointer("pointermove", 54);
  pointer("pointermove", 55);
  assert.equal(sent.length, 2);
  t.mock.timers.tick(3);
  assert.equal(sent.length, 2);
  t.mock.timers.tick(1);
  assert.equal(sent.length, 3);
  assert.equal(sent[2].x, 0.55);
  pointer("pointermove", 57);
  pointer("pointerup", 57);
  assert.deepEqual(sent.map(input => input.action), ["down", "move", "move", "move", "up"]);
  assert.equal(Math.round(sent[3].x * 100), 57);
});

test("cancelling a drag discards its pending move and releases the Windows button", (t) => {
  const {control, sent, pointer} = bindScreen(t);
  control.setTouchDrag(true);
  pointer("pointerdown", 50);
  pointer("pointermove", 52);
  pointer("pointermove", 54);
  pointer("pointercancel", 54);
  pointer("pointerup", 54);
  t.mock.timers.tick(8);
  assert.deepEqual(sent.map(input => input.action ?? input.kind), ["down", "move", "releaseAll"]);
});

test("mouse hover can reach the selected window without acquiring focus and respects text and control boundaries", (t) => {
  let authorized = true;
  let editing = false;
  const {sent, pointer} = bindScreen(t, {canKey: () => authorized, hasEditorFocus: () => editing});
  pointer("pointermove", 105, "mouse");
  editing = true;
  pointer("pointermove", 50, "mouse");
  editing = false;
  authorized = false;
  pointer("pointermove", 60, "mouse");
  assert.equal(sent.length, 0);
  authorized = true;
  pointer("pointermove", 55, "mouse");
  assert.equal(sent.length, 1);
  assert.equal(sent[0].action, "move");
  pointer("pointermove", 56, "mouse");
  editing = true;
  t.mock.timers.tick(8);
  assert.equal(sent.length, 1);
});

test("a brisk swipe continues scrolling and the next tap stops it without clicking Windows", (t) => {
  const {sent, pointer, animations, advance} = bindScreen(t);
  pointer("pointerdown", 22, "touch", 100);
  pointer("pointermove", 43, "touch", 107);
  pointer("pointermove", 61, "touch", 115);
  pointer("pointerup", 61, "touch", 121);
  const initial = sent.length;
  assert.equal(animations(), 1);
  advance(137);
  assert.ok(sent.length > initial);
  assert.ok(sent.at(-1).deltaX < 0);
  pointer("pointerdown", 60, "touch", 140);
  pointer("pointerup", 60, "touch", 145);
  assert.equal(animations(), 0);
  assert.ok(sent.every(input => input.kind === "scroll"));
});

test("slow swipes and swipes after the control owner changes do not send a fling", (t) => {
  let authorized = true;
  const {sent, pointer, animations, advance} = bindScreen(t, {canKey: () => authorized});
  pointer("pointerdown", 20, "touch", 100);
  pointer("pointermove", 30, "touch", 220);
  pointer("pointerup", 30, "touch", 230);
  assert.equal(animations(), 0);

  pointer("pointerdown", 20, "touch", 260);
  pointer("pointermove", 38, "touch", 267);
  pointer("pointermove", 62, "touch", 275);
  pointer("pointerup", 62, "touch", 280);
  assert.equal(animations(), 1);
  const before = sent.length;
  authorized = false;
  advance(296);
  assert.equal(animations(), 0);
  assert.equal(sent.length, before);
});

test("fast vertical swipes scroll substantially farther while slow vertical swipes stay precise", (t) => {
  const {sent, pointer, animations, advance} = bindScreen(t);
  pointer("pointerdown", 50, "touch", 100, 1, 90);
  pointer("pointermove", 50, "touch", 109, 1, 68);
  pointer("pointermove", 50, "touch", 118, 1, 45);
  pointer("pointermove", 50, "touch", 127, 1, 19);
  pointer("pointerup", 50, "touch", 133, 1, 19);
  for (let timestamp = 149; timestamp <= 629 && animations(); timestamp += 16) advance(timestamp);
  assert.equal(animations(), 0);
  const distance = sent.reduce((total, input) => total + input.deltaY, 0);
  assert.ok(distance >= 850, `expected a long vertical scroll, got ${Math.round(distance)}`);
  assert.ok(sent.every(input => input.kind === "scroll" && input.deltaX === 0));

  sent.length = 0;
  pointer("pointerdown", 50, "touch", 700, 1, 80);
  pointer("pointermove", 50, "touch", 770, 1, 68);
  pointer("pointermove", 50, "touch", 840, 1, 56);
  pointer("pointerup", 50, "touch", 850, 1, 56);
  assert.equal(animations(), 0);
  assert.equal(sent.reduce((total, input) => total + input.deltaY, 0), 24);
});

test("adding a second finger to a swipe cancels scrolling without a fling or a click", (t) => {
  const {sent, pointer, animations} = bindScreen(t);
  pointer("pointerdown", 20, "touch", 100);
  pointer("pointermove", 40, "touch", 107);
  assert.ok(sent.some(input => input.kind === "scroll"));
  const before = sent.length;
  pointer("pointerdown", 70, "touch", 110, 2);
  pointer("pointerup", 70, "touch", 118, 2);
  pointer("pointerup", 40, "touch", 123);
  assert.equal(animations(), 0);
  assert.equal(sent.length, before);
  assert.ok(sent.every(input => input.kind === "scroll"));
});

function keyboardFixture(t) {
  t.mock.timers.enable({apis: ["setTimeout"]});
  const oldDocument = globalThis.document;
  globalThis.document = {activeElement: null};
  class Editor extends EventTarget {
    focus() {
      document.activeElement = this;
      this.dispatchEvent(new Event("focus"));
    }
    blur() {
      if (document.activeElement !== this) return;
      document.activeElement = null;
      this.dispatchEvent(new Event("blur"));
    }
    setSelectionRange() {}
  }
  const editor = new Editor();
  const passwordInput = new Editor();
  const transmitted = [];
  const feedback = [];
  const keyboard = bindRemoteKeyboard(editor, {
    passwordInput, available: () => true, change() {},
    feedback: (message) => feedback.push(message),
    send(input) { transmitted.push(input); return String(transmitted.length); },
  });
  t.after(() => {
    keyboard.close();
    globalThis.document = oldDocument;
  });
  const trigger = (field, type, detail, timeStamp) => {
    const event = Object.assign(new Event(type, {cancelable: true}), detail);
    Object.defineProperty(event, "timeStamp", {value: timeStamp});
    field.dispatchEvent(event);
  };
  const confirm = (options = {multiline: true, canSubmit: true}) => {
    keyboard.tap({x: .5, y: .5}, options, true);
    keyboard.result({id: String(transmitted.length), ok: true, editToken: "focus", ...options});
  };
  return {editor, passwordInput, keyboard, transmitted, feedback, confirm, trigger};
}

test("Return is one newline and explicit send waits for editing acknowledgments and IME commits", (t) => {
  const {editor, keyboard, transmitted, confirm, trigger} = keyboardFixture(t);
  confirm();
  assert.equal(keyboard.canSubmit, true);
  trigger(editor, "keydown", {key: "Enter"}, 10);
  trigger(editor, "beforeinput", {inputType: "insertLineBreak"}, 11);
  trigger(editor, "input", {inputType: "insertText", data: "\n"}, 12);
  assert.deepEqual(transmitted.map(input => input.action).filter(Boolean), ["newline"]);
  assert.equal(keyboard.submit(), false);
  keyboard.result({id: "2", ok: true});
  trigger(editor, "compositionstart", {}, 30);
  trigger(editor, "keydown", {key: "Enter", isComposing: true}, 31);
  assert.equal(keyboard.submit(), false);
  trigger(editor, "compositionend", {data: "中文"}, 32);
  assert.equal(keyboard.submit(), false);
  t.mock.timers.tick(0);
  assert.equal(transmitted.at(-1).text, "中文");
  assert.equal(keyboard.submit(), false);
  keyboard.result({id: "3", ok: true});
  assert.equal(keyboard.submit(), true);
  assert.deepEqual(transmitted.map(input => input.action).filter(Boolean), ["newline", "text", "submit"]);
});

test("pasted multiline text is atomic and password fields cannot send or insert newlines", (t) => {
  const {editor, passwordInput, keyboard, transmitted, feedback, confirm, trigger} = keyboardFixture(t);
  confirm();
  trigger(editor, "paste", {clipboardData: {files: [], getData: () => "第一行\r\n第二行"}}, 10);
  assert.deepEqual(transmitted.at(-1), {kind: "edit", token: "focus", action: "multiline", text: "第一行\n第二行"});
  confirm({multiline: true, password: true, canSubmit: true});
  assert.equal(document.activeElement, passwordInput);
  assert.equal(keyboard.password, true);
  assert.equal(keyboard.showSubmit, false);
  const before = transmitted.length;
  trigger(passwordInput, "keydown", {key: "Enter"}, 80);
  assert.equal(transmitted.length, before);
  assert.equal(keyboard.submit(), false);
  assert.match(feedback.at(-1), /不能换行/);
});

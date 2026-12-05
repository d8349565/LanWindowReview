
const TOUCH_SLOP = 8;
const QUICK_DRAG_SLOP = 2;
const MOVE_INTERVAL_MS = 8;
const DRAG_MOVE_INTERVAL_MS = 4;
const HOLD_MS = 260;
const TWO_FINGER_JOIN_MS = 150;
const TWO_FINGER_TAP_MS = 240;
const FLING_FRESH_MS = 75;
const FLING_MIN_SPEED = .48;
const FLING_FRICTION_MS = 150;
const FLING_LIMIT_MS = 480;
const VERTICAL_SCROLL_START_SPEED = .55;
const VERTICAL_SCROLL_FAST_SPEED = 1.65;
const VERTICAL_SCROLL_MAX_GAIN = 3.5;
const MAX_ZOOM = 4;
const neutralView = {scale: 1, x: 0, y: 0};

function verticalScrollGain(velocity) {
  const range = VERTICAL_SCROLL_FAST_SPEED - VERTICAL_SCROLL_START_SPEED;
  const progress = Math.min(1, Math.max(0, (Math.abs(velocity) - VERTICAL_SCROLL_START_SPEED) / range));
  return 1 + progress * (VERTICAL_SCROLL_MAX_GAIN - 1);
}

export function bindControls(screen, {media, getFrame, canZoom, canControl, canKey, hasEditorFocus, tap, otherClick, send, viewChanged,
  allowsMomentum = () => true}) {
  let gesture = null;
  let touchDrag = false;
  let pendingMove = null;
  let pendingHover = false;
  let moveTimer = 0;
  let nextMoveAt = 0;
  let holdTimer = 0;
  let flingFrame = 0;
  let view = neutralView;
  let zoomSuppressed = false;
  let previousArea = null;
  let paintedArea = null;
  let lastZoomed = false;
  const keys = new Set();

  function imageArea() {
    const frame = getFrame();
    if (!frame?.width || !frame.height) return null;
    const rect = screen.getBoundingClientRect();
    const fit = screen.dataset.fit === "cover" ? Math.max : Math.min;
    const baseScale = fit(rect.width / frame.width, rect.height / frame.height);
    if (!(rect.width > 0 && rect.height > 0 && baseScale > 0)) return null;
    return {rect, width: frame.width * baseScale, height: frame.height * baseScale, source: frame.source};
  }

  function pointAt(position, clamp = false) {
    const area = imageArea();
    if (!area) return null;
    const {rect, width, height, source} = area;
    const painted = zoomSuppressed ? neutralView : view;
    const x = 0.5 + (position.clientX - rect.left - rect.width / 2 - painted.x) / (width * painted.scale);
    const y = 0.5 + (position.clientY - rect.top - rect.height / 2 - painted.y) / (height * painted.scale);
    if (!clamp && (x < 0 || x >= 1 || y < 0 || y >= 1 || !within(position, rect))) return null;
    return {
      x: Math.min(1 - Number.EPSILON, Math.max(0, x)),
      y: Math.min(1 - Number.EPSILON, Math.max(0, y)),
      width: source.width, height: source.height,
    };
  }

  function within(position, rect) {
    return position.clientX >= rect.left && position.clientX < rect.right
      && position.clientY >= rect.top && position.clientY < rect.bottom;
  }

  function constrain(next, area) {
    if (!area || next.scale === 1) return neutralView;
    const maxX = Math.max(0, (area.width * next.scale - area.rect.width) / 2);
    const maxY = Math.max(0, (area.height * next.scale - area.rect.height) / 2);
    return {
      scale: next.scale,
      x: Math.min(maxX, Math.max(-maxX, next.x)),
      y: Math.min(maxY, Math.max(-maxY, next.y)),
    };
  }

  function paint(area = imageArea()) {
    const painted = zoomSuppressed ? neutralView : view;
    const zoomed = Boolean(area && painted.scale > 1);
    if (!zoomed) {
      if (paintedArea) {
        for (const property of ["width", "height", "left", "top", "right", "bottom"]) media.style[property] = "";
        paintedArea = null;
      }
      media.style.transform = "";
    } else {
      // Expose the full fitted image before transforming it. Cover would otherwise
      // crop the image to the viewport before the user's pan is applied.
      if (!paintedArea || area.width !== paintedArea.width || area.height !== paintedArea.height
        || area.rect.width !== paintedArea.rect.width || area.rect.height !== paintedArea.rect.height) {
        media.style.width = area.width + "px";
        media.style.height = area.height + "px";
        media.style.left = (area.rect.width - area.width) / 2 + "px";
        media.style.top = (area.rect.height - area.height) / 2 + "px";
        media.style.right = "auto";
        media.style.bottom = "auto";
        paintedArea = area;
      }
      media.style.transform = "translate3d(" + painted.x + "px, " + painted.y + "px, 0) scale(" + painted.scale + ")";
    }
    if (zoomed !== lastZoomed) {
      lastZoomed = zoomed;
      viewChanged?.(zoomed);
    }
  }

  function changeView(next, area = imageArea()) {
    view = constrain(next, area);
    paint(area);
  }

  function syncView(unzoomed = false) {
    const area = imageArea();
    const changed = area && previousArea && (area.rect.width !== previousArea.rect.width || area.rect.height !== previousArea.rect.height
      || area.width !== previousArea.width || area.height !== previousArea.height);
    if (zoomSuppressed !== unzoomed || changed && !unzoomed) release();
    else if (changed) cancelScrollMotion();
    zoomSuppressed = unzoomed;
    if (zoomSuppressed) {
      paint(area);
      return;
    }
    if (changed) {
      view = constrain({
        scale: view.scale,
        x: view.x * area.width / previousArea.width,
        y: view.y * area.height / previousArea.height,
      }, area);
    } else {
      view = constrain(view, area);
    }
    previousArea = area;
    paint(area);
  }

  function clearMove() {
    clearTimeout(moveTimer);
    moveTimer = 0;
    pendingMove = null;
    pendingHover = false;
    nextMoveAt = 0;
  }

  function emitMove() {
    clearTimeout(moveTimer);
    moveTimer = 0;
    const message = pendingMove;
    const hovering = pendingHover;
    pendingMove = null;
    pendingHover = false;
    if (!message || !canControl() || (hovering && (!canKey() || hasEditorFocus()))) return;
    const interval = gesture?.down && message.kind === "pointer" ? DRAG_MOVE_INTERVAL_MS : MOVE_INTERVAL_MS;
    nextMoveAt = performance.now() + interval;
    send(message);
  }

  function queueMove(message, hovering = false) {
    if (message.kind === "scroll" && pendingMove?.kind === "scroll") {
      message.deltaX += pendingMove.deltaX;
      message.deltaY += pendingMove.deltaY;
    }
    pendingMove = message;
    pendingHover = hovering;
    const wait = nextMoveAt - performance.now();
    if (wait <= 0) emitMove();
    else if (!moveTimer) moveTimer = setTimeout(emitMove, wait);
  }

  function releaseHeld(force = false) {
    cancelScrollMotion();
    clearTimeout(holdTimer);
    holdTimer = 0;
    clearMove();
    const held = gesture?.down || keys.size;
    if (gesture) gesture.down = false;
    keys.clear();
    if (held || force) send({kind: "releaseAll"});
  }

  function release(force = false) {
    releaseHeld(force);
    if (gesture) gesture.mode = "blocked";
  }

  function remember(event) {
    return {
      active: true,
      began: event.timeStamp,
      movedAt: event.timeStamp,
      velocityX: 0,
      velocityY: 0,
      originX: event.clientX,
      originY: event.clientY,
      clientX: event.clientX,
      clientY: event.clientY,
    };
  }

  function travel(contact) {
    return Math.hypot(contact.clientX - contact.originX, contact.clientY - contact.originY);
  }

  function centerOf(first, second) {
    return {clientX: (first.clientX + second.clientX) / 2, clientY: (first.clientY + second.clientY) / 2};
  }

  function distanceOf(first, second) {
    return Math.hypot(first.clientX - second.clientX, first.clientY - second.clientY);
  }

  function touchPair() {
    const [first, second] = gesture.contacts.values();
    const rightTap = gesture.mode === "waiting" && second.began - first.began <= TWO_FINGER_JOIN_MS
      && travel(first) < TOUCH_SLOP && gesture.point && pointAt(second);
    releaseHeld();
    gesture.mode = "pair";
    gesture.pair = {mid: centerOf(first, second), distance: distanceOf(first, second), view, rightTap: Boolean(rightTap)};
  }

  function pan(dx, dy) {
    if (zoomSuppressed || view.scale === 1 || !canZoom()) return;
    changeView({scale: view.scale, x: view.x + dx, y: view.y + dy});
  }

  function movePair(dx, dy) {
    if (gesture.mode === "pinch" && gesture.remaining === 1) {
      pan(dx, dy);
      return;
    }
    const [first, second] = gesture.contacts.values();
    const pair = gesture.pair;
    const mid = centerOf(first, second);
    const distance = distanceOf(first, second);
    if (gesture.mode === "pair" && !pairMoved(first, second, pair, mid, distance)) return;
    gesture.mode = "pinch";
    pair.rightTap = false;
    if (gesture.remaining !== 2 || zoomSuppressed || !canZoom()) return;
    const area = imageArea();
    if (!area) return;
    const scale = Math.max(1, Math.min(MAX_ZOOM, pair.view.scale * distance / Math.max(1, pair.distance)));
    const ratio = scale / pair.view.scale;
    const dx0 = pair.mid.clientX - area.rect.left - area.rect.width / 2;
    const dy0 = pair.mid.clientY - area.rect.top - area.rect.height / 2;
    changeView({
      scale,
      x: mid.clientX - pair.mid.clientX + dx0 - (dx0 - pair.view.x) * ratio,
      y: mid.clientY - pair.mid.clientY + dy0 - (dy0 - pair.view.y) * ratio,
    }, area);
  }

  function pairMoved(first, second, pair, mid = centerOf(first, second), distance = distanceOf(first, second)) {
    return Math.abs(distance - pair.distance) >= 4 || distanceOf(mid, pair.mid) >= 5
      || travel(first) >= TOUCH_SLOP || travel(second) >= TOUCH_SLOP;
  }

  function beginDrag(target) {
    target.mode = "remote";
    target.down = Boolean(send({kind: "pointer", action: "down", ...target.point, button: target.button}));
    nextMoveAt = 0;
  }

  function movementThreshold(touch) {
    return touch ? (touchDrag ? QUICK_DRAG_SLOP : TOUCH_SLOP) : 3;
  }

  function scroll(point, dx, dy) {
    if (point && canKey()) queueMove({kind: "scroll", ...point, deltaX: -dx, deltaY: -dy});
  }

  function trackScroll(contact, time, point, dx, dy) {
    if (!point || !canKey() || (!dx && !dy)) return;
    const elapsed = Math.max(1, time - contact.movedAt);
    const weight = 1 - Math.exp(-elapsed / 22);
    contact.velocityX += (dx / elapsed - contact.velocityX) * weight;
    contact.velocityY += (dy / elapsed - contact.velocityY) * weight;
    contact.movedAt = time;
    scroll(point, dx, dy * verticalScrollGain(contact.velocityY));
  }

  function cancelScrollMotion() {
    if (!flingFrame) return false;
    cancelAnimationFrame(flingFrame);
    flingFrame = 0;
    clearMove();
    return true;
  }

  function continueScroll(contact, point, releasedAt) {
    const speed = Math.hypot(contact.velocityX, contact.velocityY);
    if (!point || !canKey() || !allowsMomentum() || speed < FLING_MIN_SPEED || releasedAt - contact.movedAt > FLING_FRESH_MS) return;
    const limit = Math.min(1, 3.2 / speed);
    const verticalVelocity = contact.velocityY * verticalScrollGain(contact.velocityY);
    const start = performance.now();
    let previous = 0;
    const tick = (now) => {
      flingFrame = 0;
      if (gesture || !canKey()) return;
      const elapsed = Math.min(Math.max(0, now - start), FLING_LIMIT_MS);
      const weight = FLING_FRICTION_MS * (Math.exp(-previous / FLING_FRICTION_MS) - Math.exp(-elapsed / FLING_FRICTION_MS));
      if (weight) scroll(point, contact.velocityX * weight * limit, verticalVelocity * weight * limit);
      previous = elapsed;
      if (elapsed < FLING_LIMIT_MS) flingFrame = requestAnimationFrame(tick);
      else emitMove();
    };
    flingFrame = requestAnimationFrame(tick);
  }

  screen.addEventListener("pointerdown", (event) => {
    const stoppingScroll = cancelScrollMotion();
    const touch = event.pointerType === "touch";
    if (!touch && (!canControl() || !event.isPrimary || event.button < 0 || event.button > 2)) return;
    if (touch && !canZoom() && !canControl()) return;
    const point = pointAt(event);
    if (!touch && !point) {
      otherClick();
      return;
    }
    if (gesture?.mode === "blocked" && event.isPrimary) gesture = null;
    if (touch && !gesture && !event.isPrimary) return;
    if (gesture && (!gesture.touch || !touch)) {
      release();
      return;
    }
    event.preventDefault();
    if (!hasEditorFocus() && canControl() && !gesture && point) screen.focus({preventScroll: true});
    if (!gesture) emitMove();
    screen.setPointerCapture(event.pointerId);
    const contact = remember(event);
    if (gesture) {
      gesture.contacts.set(event.pointerId, contact);
      gesture.remaining++;
      if (gesture.contacts.size === 2 && gesture.mode !== "blocked") touchPair();
      else release();
      return;
    }
    const button = touch ? 0 : event.button;
    gesture = {
      touch, button, point, mode: stoppingScroll && touch ? "blocked" : "waiting", down: false,
      contacts: new Map([[event.pointerId, contact]]), remaining: 1,
    };
    if (gesture.mode === "blocked") return;
    if (button) {
      otherClick();
      beginDrag(gesture);
    } else if (touch && point && canControl()) {
      const target = gesture;
      holdTimer = setTimeout(() => {
        holdTimer = 0;
        if (gesture === target && target.mode === "waiting" && target.remaining === 1 && canControl()) beginDrag(target);
      }, HOLD_MS);
    }
  });

  screen.addEventListener("pointermove", (event) => {
    const contact = gesture?.contacts.get(event.pointerId);
    if (!contact?.active) {
      if (!gesture && event.pointerType === "mouse" && canKey() && !hasEditorFocus()) {
        const point = pointAt(event);
        if (point) queueMove({kind: "pointer", action: "move", ...point, button: 0}, true);
      }
      return;
    }
    const dx = event.clientX - contact.clientX;
    const dy = event.clientY - contact.clientY;
    contact.clientX = event.clientX;
    contact.clientY = event.clientY;
    if (gesture.mode === "blocked") return;
    if (gesture.pair) {
      movePair(dx, dy);
      return;
    }
    const point = pointAt(event, true);
    if (gesture.mode === "remote") {
      if (gesture.down && point && canControl()) queueMove({kind: "pointer", action: "move", ...point, button: gesture.button});
      return;
    }
    if (gesture.mode === "pan") {
      pan(dx, dy);
      return;
    }
    if (gesture.mode === "scroll") {
      trackScroll(contact, event.timeStamp, gesture.point ? point : null, dx, dy);
      return;
    }
    if (travel(contact) < movementThreshold(gesture.touch)) return;
    clearTimeout(holdTimer);
    holdTimer = 0;
    const held = event.timeStamp - contact.began >= HOLD_MS;
    if (canControl() && gesture.point && (!gesture.touch || touchDrag || held)) {
      beginDrag(gesture);
      if (gesture.down && point) queueMove({kind: "pointer", action: "move", ...point, button: gesture.button});
    } else if (gesture.touch && canZoom() && !zoomSuppressed && view.scale > 1) {
      gesture.mode = "pan";
      pan(contact.clientX - contact.originX, contact.clientY - contact.originY);
    } else {
      gesture.mode = "scroll";
      trackScroll(contact, event.timeStamp, gesture.point ? point : null, contact.clientX - contact.originX, contact.clientY - contact.originY);
    }
  });

  screen.addEventListener("pointerup", (event) => {
    const contact = gesture?.contacts.get(event.pointerId);
    if (!contact?.active) return;
    contact.active = false;
    contact.clientX = event.clientX;
    contact.clientY = event.clientY;
    gesture.remaining--;
    if (gesture.pair?.rightTap) {
      const [first, second] = gesture.contacts.values();
      if (pairMoved(first, second, gesture.pair) || event.timeStamp - contact.began > TWO_FINGER_TAP_MS) {
        gesture.pair.rightTap = false;
      }
    }
    if (gesture.remaining) return;
    clearTimeout(holdTimer);
    holdTimer = 0;
    const completed = gesture;
    gesture = null;
    emitMove();
    if (completed.down) {
      const point = pointAt(event, true) || completed.point;
      if (!canControl() || !send({kind: "pointer", action: "up", ...point, button: completed.button})) releaseHeld(true);
      return;
    }
    if (completed.touch && completed.mode === "scroll" && completed.point) {
      continueScroll(contact, pointAt(event, true), event.timeStamp);
      return;
    }
    if (completed.mode === "pair" && completed.pair.rightTap
      && event.timeStamp - [...completed.contacts.values()][0].began <= TWO_FINGER_TAP_MS) {
      const [first, second] = completed.contacts.values();
      const point = pointAt(centerOf(first, second));
      if (point && canControl()) {
        releaseHeld();
        tap(point, {button: 2, touch: true, trusted: event.isTrusted});
      }
      return;
    }
    if (completed.mode === "waiting" && travel(contact) < movementThreshold(completed.touch)
      && (!completed.touch || event.timeStamp - contact.began < HOLD_MS)) {
      const point = pointAt(event);
      releaseHeld();
      if (completed.touch && canZoom() && within(event, screen.getBoundingClientRect())) {
        tap(completed.point ? point : null, {button: 0, touch: true, trusted: event.isTrusted});
      } else if (completed.point && point && canControl()) {
        tap(point, {button: 0, touch: completed.touch, trusted: event.isTrusted});
      } else if (canControl()) otherClick();
    }
  });

  for (const eventName of ["pointercancel", "lostpointercapture"]) {
    screen.addEventListener(eventName, (event) => {
      const contact = gesture?.contacts.get(event.pointerId);
      if (!contact?.active) return;
      contact.active = false;
      gesture.remaining--;
      release();
      if (!gesture.remaining) gesture = null;
    });
  }

  screen.addEventListener("contextmenu", (event) => {
    if ((canZoom() || canControl()) && pointAt(event)) event.preventDefault();
  });

  screen.addEventListener("wheel", (event) => {
    cancelScrollMotion();
    const point = pointAt(event);
    if (!point || !canKey() || event.ctrlKey) return;
    event.preventDefault();
    const scale = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? screen.clientHeight : 1;
    queueMove({kind: "scroll", ...point, deltaX: event.deltaX * scale, deltaY: event.deltaY * scale});
  }, {passive: false});

  screen.addEventListener("keydown", (event) => {
    if (event.target !== screen || !canKey() || event.isComposing || event.keyCode === 229
      || ["Tab", "Enter"].includes(event.key) || !event.code) return;
    event.preventDefault();
    keys.add(event.code);
    send({kind: "key", action: "down", code: event.code, key: event.key, repeat: event.repeat});
  });

  screen.addEventListener("keyup", (event) => {
    if (event.target !== screen || !keys.delete(event.code) || !canKey()) return;
    event.preventDefault();
    send({kind: "key", action: "up", code: event.code, key: event.key, repeat: false});
  });

  screen.addEventListener("blur", () => release());
  return {
    release,
    cancelScrollMotion,
    syncView,
    get zoomed() { return lastZoomed; },
    resetView() {
      release();
      view = neutralView;
      paint();
    },
    setTouchDrag(enabled) {
      release();
      touchDrag = enabled;
    },
  };
}


const SENTINEL = "\u2060";
const editingKeys = {Backspace: "backspace", Delete: "delete", Enter: "newline"};
const inputKinds = {deleteContentBackward: "backspace", deleteContentForward: "delete", insertLineBreak: "newline", insertParagraph: "newline"};
const textInsertions = new Set(["insertText", "insertReplacementText", "insertFromPaste", "insertFromComposition"]);

export function bindRemoteKeyboard(editor, {passwordInput, send, available, change, feedback, activity = () => {}, pasteFile = () => {}}) {
  let input = editor;
  let session = null;
  let composing = false;
  let settling = false;
  let tapTimer = 0;
  let commitTimer = 0;
  let lastCommitTime = 0;
  let lastLocalEdit = null;
  const focus = () => document.activeElement === input;
  const fieldFor = target => target.password ? passwordInput : editor;

  function resetInput() {
    input.value = SENTINEL + SENTINEL;
    input.setSelectionRange(1, 1);
  }

  function clearComposition() {
    clearTimeout(commitTimer);
    composing = false;
    settling = false;
    lastCommitTime = 0;
    lastLocalEdit = null;
  }

  function close(blur = true) {
    const hadSession = Boolean(session);
    clearTimeout(tapTimer);
    clearComposition();
    session = null;
    input.value = "";
    if (blur && focus()) input.blur();
    if (hadSession) change();
  }

  function open(target) {
    const field = fieldFor(target);
    if (!field) return;
    if (input !== field) {
      const previous = input;
      input = field;
      previous.value = "";
      previous.hidden = true;
    }
    input.hidden = false;
    resetInput();
    input.focus({preventScroll: true});
    change();
  }

  function dispatch(target, actions) {
    if (session !== target || !available()) return;
    if (actions.some((item) => item.action === "newline" || item.action === "multiline") && (!target.multiline || target.password)) {
      feedback("当前 Windows 输入框不能换行。");
      return;
    }
    for (const edit of actions) {
      const id = target.outstanding.size < 64 && send({kind: "edit", token: target.token, ...edit});
      if (!id) {
        close();
        feedback("操作暂未送达，请重新点一下 Windows 输入框。");
        return;
      }
      target.outstanding.add(id);
    }
    activity();
  }

  function submit(actions) {
    if (!session || !focus() || !available() || !actions.length) return;
    if (session.token) {
      dispatch(session, actions);
      return;
    }
    const size = actions.reduce((total, item) => total + (item.text?.length || 1), 0);
    if (session.size + size > 512 || session.unconfirmed.length >= 12) {
      close();
      feedback("等待焦点确认超时，请重新点一下 Windows 输入框。");
      return;
    }
    session.size += size;
    session.unconfirmed.push(actions);
  }

  function text(value) {
    if (!value) return;
    if (value.length > 8000) {
      feedback("文字太长，请分成较短的几段输入。");
      return;
    }
    const normalized = value.replace(/\r\n?/g, "\n");
    const lines = normalized.split("\n");
    if (lines.length > 128) {
      feedback("行数太多，请分成较短的几段输入。");
      return;
    }
    submit([{action: lines.length > 1 ? "multiline" : "text", text: normalized}]);
  }

  function onInputEvent(name, handle) {
    for (const field of [editor, passwordInput]) {
      field?.addEventListener(name, (event) => { if (field === input) handle(event); });
    }
  }

  function localEdit(event, action, phase) {
    if (event.cancelable) event.preventDefault();
    resetInput();
    const now = event.timeStamp;
    if (lastLocalEdit?.action === action && phase > lastLocalEdit.phase && now >= lastLocalEdit.time && now - lastLocalEdit.time < 45) {
      lastLocalEdit.phase = phase;
      return;
    }
    lastLocalEdit = {action, phase, time: now};
    submit([{action}]);
  }

  function canShowSubmit() {
    return Boolean(session?.token && session.canSubmit && !session.password && available());
  }

  function canSubmit() {
    return canShowSubmit() && !composing && !settling && !session.outstanding.size;
  }

  onInputEvent("focus", change);
  onInputEvent("blur", () => {
    clearComposition();
    input.value = "";
    if (session?.token) session.unconfirmed = [];
    else close(false);
    change();
  });
  onInputEvent("compositionstart", () => {
    clearComposition();
    composing = true;
    activity();
  });
  onInputEvent("compositionend", (event) => {
    if (!composing || !session || !focus()) return;
    composing = false;
    settling = true;
    const target = session;
    const committed = event.data;
    commitTimer = setTimeout(() => {
      if (session !== target || !focus()) return;
      settling = false;
      resetInput();
      lastCommitTime = performance.now();
      text(committed);
      activity();
    }, 0);
  });
  onInputEvent("keydown", (event) => {
    const action = editingKeys[event.key];
    if (!action || event.isComposing || event.keyCode === 229 || composing || settling) return;
    localEdit(event, action, 1);
  });
  onInputEvent("beforeinput", (event) => {
    const action = inputKinds[event.inputType];
    if (!action || !event.cancelable || event.isComposing || composing || settling) return;
    localEdit(event, action, 2);
  });
  onInputEvent("input", (event) => {
    if (composing || settling || event.isComposing || event.inputType === "insertCompositionText") return;
    const value = event.data ?? input.value.replaceAll(SENTINEL, "");
    const action = inputKinds[event.inputType] || (/^(?:\r\n|\r|\n)$/.test(value) ? "newline" : "");
    const repeated = event.inputType === "insertFromComposition" && lastCommitTime && performance.now() - lastCommitTime < 80;
    if (action) {
      localEdit(event, action, 3);
      return;
    }
    resetInput();
    lastLocalEdit = null;
    if (!repeated && (!event.inputType || textInsertions.has(event.inputType))) text(value);
  });
  onInputEvent("paste", (event) => {
    event.preventDefault();
    if (composing || settling) return;
    const files = event.clipboardData?.files;
    if (files?.length) {
      if (input !== passwordInput && event.isTrusted) pasteFile(files[0]);
      return;
    }
    text(event.clipboardData?.getData("text/plain"));
  });

  return {
    focus,
    close,
    get active() { return Boolean(session?.token && focus()); },
    get pending() { return Boolean(session && !session.token && focus()); },
    get password() { return input === passwordInput && Boolean(session); },
    get showSubmit() { return canShowSubmit(); },
    get canSubmit() { return canSubmit(); },
    submit() {
      if (!canSubmit()) return false;
      dispatch(session, [{action: "submit"}]);
      return true;
    },
    tap(point, region, trusted) {
      const keepFocus = Boolean(region && focus() && input === fieldFor(region));
      const id = send({kind: "tap", ...point, wantEdit: true});
      close(!keepFocus);
      if (!id) {
        if (focus()) input.blur();
        return;
      }
      session = {id, region, token: null, size: 0, unconfirmed: [], outstanding: new Set()};
      const target = session;
      tapTimer = setTimeout(() => {
        if (session === target && !target.token) {
          close();
          if (region) feedback("Windows 输入框未确认，请再点一下。");
        }
      }, 2200);
      if (region && trusted) open(region);
      else change();
    },
    toggle(softKeyboardShown) {
      if (focus()) {
        input.blur();
        if (!softKeyboardShown && session?.token && available()) open(session);
      } else if (session?.token && available()) {
        open(session);
      } else {
        feedback("先点一下共享画面里的 Windows 输入框。");
      }
    },
    invalidate(token) {
      if (session && (!token || session.token === token)) close();
    },
    result(result) {
      if (!session) return false;
      const target = session;
      if (result.id === target.id) {
        clearTimeout(tapTimer);
        if (result.ok !== true || typeof result.editToken !== "string" || !result.editToken || !available()) {
          close();
          if (result.reason) feedback(result.reason);
          return true;
        }
        target.token = result.editToken;
        target.multiline = result.multiline === true;
        target.password = result.password === true;
        target.canSubmit = result.canSubmit === true && !target.password;
        if (focus() && input !== fieldFor(target)) {
          target.unconfirmed = [];
          clearComposition();
        }
        if (!focus() || input !== fieldFor(target)) open(target);
        else change();
        const queued = target.unconfirmed.splice(0);
        for (const actions of queued) dispatch(target, actions);
        return true;
      }
      if (!target.outstanding.delete(result.id)) return false;
      if (result.ok !== true) {
        close();
        feedback(result.reason || "Windows 输入焦点已变化，请重新点一下。");
      }
      activity();
      return true;
    },
  };
}

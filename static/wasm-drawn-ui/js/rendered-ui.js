// rendered-ui.js -- The JavaScript half of ui-backend-rendered-html: what a person does on a
// canvas goes to Lisp, and what Lisp says of the cursor, the text field and the clipboard is
// done in the page. Lisp draws the widgets; nothing here knows one.
//
// In the page:
//
//   const ui = renderedUi.attach({ stage, canvas, name: 'main', call });
//   // call(operation, arguments) -> a promise; give each note of the worker to ui.note(note)
//
// In the worker, after js-bridge.js:
//
//   renderedUi.install(jsBridge, (note) => postMessage({ note }));
//
// The messages are in cl-stack's docs/capabilities/ui-backend-rendered-html.md. Lengths are in
// 1/64 of a CSS pixel, the ratio in 1/1024.
//
// A classic script, for a page, a web worker or Node.js. It sets globalThis.renderedUi.
'use strict';

(() => {
  const LINE = 20;               // CSS pixels of a line of the wheel
  const CLICK_MS = 500;          // presses of one click series: this close in time
  const CLICK_DISTANCE = 5;      // and in place, CSS pixels
  const BUTTON_BITS = [1, 4, 2, 8, 16]; // `button` -> its bit in `buttons`
  const COMPOSING = new Set(['insertCompositionText', 'insertFromComposition',
    'deleteCompositionText', 'deleteByComposition']);

  const length64 = (pixels) => Math.round(pixels * 64);
  const characters = (text) => [...text].length;

  // The key that an input of a keyboard without keys stands for, or undefined.
  function inputKey(inputType) {
    if (inputType === 'insertLineBreak' || inputType === 'insertParagraph') return 'Enter';
    const [, direction] = /^delete(?:Content|Word|SoftLine|HardLine)(Backward|Forward)$/.exec(inputType) ?? [];
    return { Backward: 'Backspace', Forward: 'Delete' }[direction];
  }

  // What is queued behind the last key, text or press: how a later one of its type joins it.
  const MERGE = {
    move: (old, event) => event,
    resize: (old, event) => event,
    wheel: (old, event) => ({ ...event, dx: old.dx + event.dx, dy: old.dy + event.dy }),
  };
  const WAITS = new Set(['move', 'wheel']); // for the browser's next frame

  function attach({ stage, canvas, name, call, browserKey, onFrame, onEnded,
    onError = (error) => console.error(error) }) {
    const document = stage.ownerDocument;
    const view = document.defaultView;
    const apple = /mac|iphone|ipad/i.test(view.navigator.userAgentData?.platform || view.navigator.platform || '');
    const listening = new view.AbortController();
    const { signal } = listening;
    const before = { cursor: stage.style.cursor, touchAction: stage.style.touchAction,
      tabindex: stage.getAttribute('tabindex') };
    let over = false;

    // ---- to Lisp: one message under way ----

    let queue = [];
    let busy = false;
    let frame = null; // the animation frame asked for
    let due = false;  // it came, and what waited for it did not go yet

    function send(event) {
      if (over) return;
      const merge = MERGE[event.type];
      let at = -1;
      if (merge) {
        for (let i = queue.length - 1; i >= 0 && MERGE[queue[i].type]; i--) {
          if (queue[i].type === event.type) { at = i; break; }
        }
      }
      queue.push(at < 0 ? event : merge(queue.splice(at, 1)[0], event));
      if (WAITS.has(event.type) && frame === null && !due) {
        frame = view.requestAnimationFrame(() => {
          frame = null;
          due = queue.length > 0;
          flush();
        });
      }
      flush();
    }

    function flush() {
      if (over || busy || !queue.length) return;
      if (!due && queue.every((event) => WAITS.has(event.type))) return;
      const events = queue;
      queue = [];
      due = false;
      transmit('ui.input', { canvas: name, events });
    }

    function transmit(operation, args) {
      busy = true;
      new Promise((resolve) => { resolve(call(operation, args)); })
        .catch((error) => { if (!over) onError(error); })
        .then(() => { busy = false; flush(); });
    }

    // ---- what the page is ----

    const dark = view.matchMedia('(prefers-color-scheme: dark)');
    const appearance = () => (dark.matches ? 'dark' : 'light');

    // BOX has the size in CSS pixels, and DEVICE, where the browser tells it, in the screen's.
    function measure(box, device) {
      const ratio = view.devicePixelRatio || 1;
      return {
        width: length64(box.inlineSize), height: length64(box.blockSize),
        pixelWidth: Math.round(device?.inlineSize ?? box.inlineSize * ratio),
        pixelHeight: Math.round(device?.blockSize ?? box.blockSize * ratio),
        ratio: Math.max(1, Math.round(ratio * 1024)),
      };
    }
    function measureCanvas() {
      const { width, height } = canvas.getBoundingClientRect();
      return measure({ inlineSize: width, blockSize: height });
    }

    let size = measureCanvas(); // the last one Lisp was or will be told
    function resized(next) {
      if (Object.keys(next).every((key) => next[key] === size[key])) return;
      size = next;
      send({ type: 'resize', ...next });
    }

    const observer = new view.ResizeObserver((entries) => {
      const entry = entries.at(-1);
      resized(measure(entry.contentBoxSize[0], entry.devicePixelContentBoxSize?.[0]));
    });

    // Another ratio with the same size in CSS pixels: another screen, or the zoom.
    function watchRatio() {
      view.matchMedia(`(resolution: ${view.devicePixelRatio}dppx)`).addEventListener('change', () => {
        resized(measureCanvas());
        watchRatio();
      }, { once: true, signal });
    }

    // ---- the text field ----

    let field = null;
    let wanted = null;      // what Lisp said of it, { type, multiline }
    let caret = null;       // [x, y, width, height]
    let composition = null; // the number of the one under way
    let compositions = 0;

    function makeField({ type }) {
      const made = document.createElement(type === 'password' ? 'input' : 'textarea');
      if (type === 'password') { made.type = 'password'; made.setAttribute('type', 'password'); }
      for (const [key, value] of Object.entries({ autocomplete: type === 'password' ? 'new-password' : 'off',
        autocapitalize: 'off', autocorrect: 'off', spellcheck: 'false' })) made.setAttribute(key, value);
      Object.assign(made.style, { position: 'absolute', left: '0px', top: '0px', width: '1em', padding: '0',
        margin: '0', border: '0', outline: 'none', resize: 'none', overflow: 'hidden', whiteSpace: 'pre',
        opacity: '0', pointerEvents: 'none' });
      return made;
    }

    function placeField() {
      if (!field || !caret) return;
      const [x, y, , height] = caret.map((length) => length / 64);
      const outer = stage.getBoundingClientRect();
      const inner = canvas.getBoundingClientRect();
      Object.assign(field.style, { left: `${x + inner.left - outer.left}px`, top: `${y + inner.top - outer.top}px`,
        height: `${height}px`, fontSize: `${Math.max(16, height)}px` }); // below 16 iOS zooms in
    }

    const focusInside = () => stage.contains(document.activeElement);

    function setTabindex(value) {
      if (value === null) stage.removeAttribute('tabindex'); else stage.setAttribute('tabindex', value);
    }

    // A new field for what is wanted, or none. What was composed in the old one is gone.
    function renewField() {
      const old = field;
      const inside = focusInside();
      composition = null;
      field = wanted && makeField(wanted);
      if (field) { stage.append(field); placeField(); }
      // Shift+Tab out of the field leaves the stage, and does not stop on it
      setTabindex(field ? '-1' : before.tabindex);
      // the focus first, so that it never leaves the stage
      if (inside && (old || field)) (field ?? stage).focus({ preventScroll: true });
      old?.remove();
    }

    function tellComposition() {
      const { value, selectionStart, selectionEnd } = field;
      const start = selectionStart === null ? null : characters(value.slice(0, selectionStart));
      send({ type: 'composition', id: composition, text: value, start,
        length: start === null ? null : characters(value.slice(selectionStart, selectionEnd)) });
    }

    // ---- keys ----

    let edges = null; // whether the focus is on the first, the last node of the program

    const isCommand = (event) => (apple ? event.metaKey : event.ctrlKey);
    const isAltGraph = (event) => !apple && event.getModifierState('AltGraph'); // a Mac says it for Option

    const ownKey = browserKey ?? ((event) => ['F5', 'F11', 'F12'].includes(event.key)
      || (isCommand(event) && !event.altKey && /^[rltnw+\-0-9]$/.test(event.key.toLowerCase())));

    function leavesStage(event) {
      return event.key === 'Tab' && !event.ctrlKey && !event.altKey && !event.metaKey
        && !!edges?.[event.shiftKey ? 0 : 1];
    }
    function isInputMethods(event) {
      return event.isComposing || event.keyCode === 229
        || ['Process', 'Unidentified', 'Dead'].includes(event.key);
    }
    function isFields(event) {
      if (!field) return false;
      if (characters(event.key) === 1 && (isAltGraph(event)
        || !(event.ctrlKey || event.metaKey || (event.altKey && !apple)))) return true;
      return (isCommand(event) && !event.altKey && event.key.toLowerCase() === 'v')
        || (!apple && event.shiftKey && event.key === 'Insert');
    }

    const mods = (event) => [['control', event.ctrlKey], ['shift', event.shiftKey], ['alt', event.altKey],
      ['meta', event.metaKey]].filter(([, held]) => held).map(([word]) => word);

    // ---- the pointer ----

    let there = false;  // Lisp has the pointer inside
    let held = 0;       // the buttons that are down, as `buttons`
    let press = null;   // the last press: { button, clicks, time, x, y }

    function place(event) {
      const { left, top } = canvas.getBoundingClientRect();
      return { x: length64(event.clientX - left), y: length64(event.clientY - top) };
    }
    function down(event) {
      const { button, timeStamp: time, clientX: x, clientY: y } = event;
      const again = press && press.button === button && time - press.time <= CLICK_MS
        && Math.abs(x - press.x) <= CLICK_DISTANCE && Math.abs(y - press.y) <= CLICK_DISTANCE;
      press = { button, clicks: again ? press.clicks + 1 : 1, time, x, y };
      there = true;
      send({ type: 'down', ...place(event), button, clicks: press.clicks, mods: mods(event) });
    }
    function up(event, where = place(event), button = event.button) {
      send({ type: 'up', ...where, button, clicks: press?.button === button ? press.clicks : 1, mods: mods(event) });
    }
    function leave() {
      if (there) send({ type: 'leave' });
      there = false;
    }

    const listeners = {
      pointerdown(event) {
        if (!event.isPrimary) return;
        held = event.buttons ?? 0;
        stage.setPointerCapture(event.pointerId);
        down(event);
      },
      pointermove(event) {
        if (!event.isPrimary) return;
        // a second button goes down or up in a move, not in an event of its own
        const bit = BUTTON_BITS[event.button] ?? 0;
        if (((event.buttons ?? held) ^ held) & bit) {
          held = event.buttons;
          if (held & bit) down(event); else up(event);
          return;
        }
        there = true;
        send({ type: 'move', ...place(event), mods: mods(event) });
      },
      pointerup(event) {
        if (!event.isPrimary) return;
        held = 0;
        up(event);
        if (event.pointerType === 'touch') leave();
      },
      pointercancel(event) {
        if (!event.isPrimary) return;
        held = 0;
        if (press) up(event, { x: -64, y: -64 }, press.button);
        leave();
      },
      pointerleave(event) { if (event.isPrimary) leave(); },
      wheel(event) {
        if (event.ctrlKey) return; // the zoom
        event.preventDefault();
        const unit = [1, LINE, canvas.clientHeight][event.deltaMode];
        send({ type: 'wheel', ...place(event), dx: length64(event.deltaX * unit),
          dy: length64(event.deltaY * unit), mods: mods(event) });
      },
      contextmenu(event) { event.preventDefault(); },
      // a press gives the focus to the field, where there is one, and not to the stage behind it
      mousedown(event) {
        event.preventDefault();
        (field ?? stage).focus({ preventScroll: true });
      },

      focusin(event) {
        if (!stage.contains(event.relatedTarget)) send({ type: 'focus', focused: true });
        if (event.target === stage && field) field.focus({ preventScroll: true }); // text goes there
      },
      focusout(event) {
        if (!stage.contains(event.relatedTarget)) send({ type: 'focus', focused: false });
      },

      keydown(event) {
        if (!event.key) return; // a browser that fills in a form
        if (isInputMethods(event) || ownKey(event) || leavesStage(event) || isFields(event)) return;
        event.preventDefault();
        send({ type: 'key', key: event.key, mods: mods(event), repeat: !!event.repeat, altGraph: !!isAltGraph(event) });
      },

      // from here on only what happens in the field of now: an old one that goes says nothing
      beforeinput(event) {
        if (event.target !== field || COMPOSING.has(event.inputType)) return;
        event.preventDefault();
        const key = inputKey(event.inputType);
        if (key) send({ type: 'key', key, mods: [], repeat: false, altGraph: false });
        else if (event.inputType === 'insertText' && event.data) send({ type: 'text', text: event.data });
      },
      compositionstart(event) {
        if (event.target === field) composition = ++compositions;
      },
      input(event) {
        if (event.target !== field) return;
        if (composition === null) field.value = ''; // some browsers write once more after the end
        else tellComposition();
      },
      compositionend(event) {
        if (event.target !== field || composition === null) return;
        send({ type: 'commit', id: composition, text: event.data ?? '' });
        composition = null;
        field.value = '';
      },
      paste(event) {
        if (event.target !== field) return;
        event.preventDefault();
        const text = event.clipboardData.getData('text/plain');
        if (text) send({ type: 'paste', text });
      },
    };

    // ---- from Lisp ----

    async function copy(text) {
      try { await view.navigator.clipboard.writeText(text); } catch (error) { if (!over) onError(error); }
    }

    function note(news) {
      if (over || news.canvas !== name) return;
      if ('cursor' in news) stage.style.cursor = news.cursor;
      if ('edges' in news) edges = news.edges;
      if ('caret' in news) caret = news.caret;
      if ('input' in news) { wanted = news.input; renewField(); }
      if ('cancel' in news && news.cancel === composition) renewField();
      placeField();
      if ('clipboard' in news) copy(news.clipboard);
      if ('frame' in news) onFrame?.(news.frame);
      if ('ended' in news) { detach(); onEnded?.(news.ended.error); }
    }

    function detach() {
      if (over) return;
      over = true;
      queue = [];
      listening.abort();
      observer.disconnect();
      if (frame !== null) view.cancelAnimationFrame(frame);
      wanted = null;
      renewField();
      stage.style.cursor = before.cursor;
      stage.style.touchAction = before.touchAction;
    }

    for (const [type, listener] of Object.entries(listeners)) {
      stage.addEventListener(type, listener, { signal, passive: false });
    }
    dark.addEventListener('change', () => send({ type: 'appearance', appearance: appearance() }), { signal });
    stage.style.touchAction = 'none'; // a finger is the program's
    transmit('ui.open', { canvas: name, ...size, appearance: appearance(), platform: apple ? 'apple' : 'other',
      focused: focusInside() && document.hasFocus() });
    observer.observe(canvas);
    watchRatio();
    return { note, detach };
  }

  // In the worker: Lisp's notes go to POST, which brings them to the page.
  function install(bridge, post) {
    bridge.register('ui.note', (note) => {
      post(note);
      return null;
    });
  }

  globalThis.renderedUi = { attach, install };
  if (typeof module === 'object' && module.exports) module.exports = globalThis.renderedUi;
})();

// dom-view.js -- draw the tree of a WireView (wire-view.js) as DOM, and turn what
// the user does into events of the view.
//
//   const dom = WireDom.mount(view, element);   // draws now and after every change
//   dom.unmount();
//
// One element per node, kept while the node lives, so a field keeps its focus and
// caret when a frame changes something else. It draws a part of ui-protocol's
// vocabulary (WireDom.classes lists it). A node of another class is drawn as the
// nearest class above it that the run told of and this file knows (wire 1.2,
// classes), else as a plain box that names its class, with its children inside.
// No layout is solved: stacks are flex boxes, the rest flows.
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.WireDom = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  const kw = (value) => (value && typeof value === 'object' && '$kw' in value ? value.$kw : null);
  const text = (value) => (value === null || value === undefined ? '' : String(value));
  const GAPS = { none: '0', xs: '.2rem', s: '.4rem', m: '.75rem', l: '1.25rem', xl: '2rem' };

  // Each class: make(document, fire) returns the element; update(element, props)
  // shows the props; slot(element) is where children go (default: the element;
  // null for a class that has none and owns what is inside its element).
  // An option of a select or a radio group: a string, or a pair (value . label).
  const optionOf = (o) => (o && typeof o === 'object' && '$cons' in o ? o.$cons : [o, o]);

  function field(doc, input) {
    const label = doc.createElement('label');
    label.className = 'ui-field';
    const caption = doc.createElement('span');
    caption.className = 'ui-label';
    const error = doc.createElement('span');
    error.className = 'ui-error';
    label.append(caption, input, error);
    return label;
  }
  function showField(element, props) {
    element.querySelector('.ui-label').textContent = text(props.get('label'));
    const error = element.querySelector('.ui-error');
    error.textContent = text(props.get('error'));
    error.hidden = !props.get('error');
  }
  function setValue(input, value) {
    if (input.value !== value) input.value = value;
  }

  const CLASSES = {
    'ui-protocol:window': {
      make(doc) {
        const element = doc.createElement('section');
        const title = doc.createElement('div');
        title.className = 'ui-title';
        const body = doc.createElement('div');
        body.className = 'ui-body';
        element.append(title, body);
        return element;
      },
      update(element, props) { element.firstChild.textContent = text(props.get('title')); },
      slot: (element) => element.lastChild,
    },
    'ui-protocol:stack': {
      make: (doc) => doc.createElement('div'),
      update(element, props) {
        element.style.display = 'flex';
        element.style.flexDirection = kw(props.get('direction')) === 'horizontal' ? 'row' : 'column';
        element.style.gap = GAPS[kw(props.get('gap'))] || GAPS.m;
      },
    },
    'ui-protocol:text': {
      make: (doc) => doc.createElement('span'),
      update(element, props) { element.textContent = text(props.get('string')); },
    },
    'ui-protocol:heading': {
      make: (doc) => doc.createElement('div'),
      update(element, props) {
        element.setAttribute('role', 'heading');
        element.setAttribute('aria-level', String(props.get('level') || 2));
        element.dataset.level = String(props.get('level') || 2);
        element.textContent = text(props.get('text'));
      },
    },
    'ui-protocol:code-block': {
      make: (doc) => doc.createElement('pre'),
      update(element, props) { element.textContent = text(props.get('text')); },
    },
    'ui-protocol:separator': { make: (doc) => doc.createElement('hr'), update() {} },
    'ui-protocol:item-list': {
      make: (doc) => doc.createElement('div'),
      update(element, props) { element.setAttribute('role', 'list'); element.dataset.ordered = props.get('ordered') ? 'true' : 'false'; },
    },
    'ui-protocol:button': {
      make(doc, fire) {
        const element = doc.createElement('button');
        element.type = 'button';
        element.addEventListener('click', () => fire('click'));
        return element;
      },
      update(element, props) {
        element.textContent = text(props.get('label'));
        if (props.get('busy')) element.setAttribute('aria-busy', 'true'); else element.removeAttribute('aria-busy');
      },
      disabled: (props) => !props.get('enabled') || !!props.get('busy'),
    },
    'ui-protocol:link': {
      make(doc, fire) {
        const element = doc.createElement('a');
        element.addEventListener('click', (event) => { if (fire('click')) event.preventDefault(); });
        return element;
      },
      update(element, props) {
        element.textContent = text(props.get('label'));
        const href = text(props.get('href'));
        if (/^https?:\/\//.test(href)) { element.href = href; element.rel = 'noopener'; } else element.removeAttribute('href');
      },
    },
    'ui-protocol:text-input': {
      make(doc, fire) {
        const input = doc.createElement('input');
        input.type = 'text';
        input.addEventListener('input', () => fire('change', [input.value]));
        input.addEventListener('keydown', (event) => { if (event.key === 'Enter' && fire('submit', [input.value])) event.preventDefault(); });
        return field(doc, input);
      },
      update(element, props) {
        showField(element, props);
        const input = element.querySelector('input');
        setValue(input, text(props.get('value')));
        input.placeholder = text(props.get('placeholder'));
        input.readOnly = !!props.get('read-only');
        input.required = !!props.get('required');
      },
      control: (element) => element.querySelector('input'),
      slot: () => null,
    },
    'ui-protocol:number-input': {
      make(doc, fire) {
        const input = doc.createElement('input');
        input.type = 'number';
        input.addEventListener('input', () => fire('change', [input.value === '' ? null : Number(input.value)]));
        return field(doc, input);
      },
      update(element, props) {
        showField(element, props);
        const input = element.querySelector('input');
        setValue(input, text(props.get('value')));
        for (const name of ['min', 'max', 'step']) {
          if (props.get(name) === null || props.get(name) === undefined) input.removeAttribute(name);
          else input.setAttribute(name, String(props.get(name)));
        }
      },
      control: (element) => element.querySelector('input'),
      slot: () => null,
    },
    'ui-protocol:slider': {
      make(doc, fire) {
        const input = doc.createElement('input');
        input.type = 'range';
        input.addEventListener('input', () => fire('change', [Number(input.value)]));
        return field(doc, input);
      },
      update(element, props) {
        showField(element, props);
        const input = element.querySelector('input');
        for (const name of ['min', 'max', 'step']) if (props.get(name) !== null && props.get(name) !== undefined) input.setAttribute(name, String(props.get(name)));
        setValue(input, text(props.get('value')));
      },
      control: (element) => element.querySelector('input'),
      slot: () => null,
    },
    'ui-protocol:checkbox': {
      make(doc, fire) {
        const input = doc.createElement('input');
        input.type = 'checkbox';
        input.addEventListener('change', () => fire('change', [input.checked]));
        const element = field(doc, input);
        element.classList.add('ui-check');
        element.insertBefore(input, element.firstChild);
        return element;
      },
      update(element, props) {
        showField(element, props);
        const input = element.querySelector('input');
        const checked = !!props.get('checked');
        if (input.checked !== checked) input.checked = checked;
      },
      control: (element) => element.querySelector('input'),
      slot: () => null,
    },
    'ui-protocol:select-input': {
      make(doc, fire) {
        const select = doc.createElement('select');
        select.addEventListener('change', () => fire('change', [select.value]));
        return field(doc, select);
      },
      update(element, props) {
        showField(element, props);
        const select = element.querySelector('select');
        const options = (props.get('options') || []).map(optionOf);
        if (select.dataset.options !== JSON.stringify(options)) {
          select.dataset.options = JSON.stringify(options);
          select.replaceChildren(...options.map(([value, label]) => {
            const option = select.ownerDocument.createElement('option');
            option.value = text(value);
            option.textContent = text(label);
            return option;
          }));
        }
        setValue(select, text(props.get('value')));
      },
      control: (element) => element.querySelector('select'),
      slot: () => null,
    },
    'ui-protocol:progress': {
      make(doc) {
        const element = doc.createElement('label');
        element.className = 'ui-field';
        const caption = doc.createElement('span');
        caption.className = 'ui-label';
        element.append(caption, doc.createElement('progress'));
        return element;
      },
      update(element, props) {
        element.firstChild.textContent = text(props.get('label'));
        const bar = element.lastChild;
        bar.max = Number(props.get('max') || 1);
        if (props.get('value') === null || props.get('value') === undefined) bar.removeAttribute('value');
        else bar.value = Number(props.get('value'));
      },
      slot: () => null,
    },
    'ui-protocol:details': {
      make(doc, fire) {
        const element = doc.createElement('details');
        element.append(doc.createElement('summary'), doc.createElement('div'));
        element.addEventListener('toggle', () => { if (element.open !== element.shown) fire('toggle', [element.open]); });
        return element;
      },
      update(element, props) {
        element.firstChild.textContent = text(props.get('summary'));
        element.shown = !!props.get('open');
        if (element.open !== element.shown) element.open = element.shown;
      },
      slot: (element) => element.lastChild,
    },
  };
  CLASSES['ui-protocol:switch'] = {
    ...CLASSES['ui-protocol:checkbox'],
    make(doc, fire) {
      const element = CLASSES['ui-protocol:checkbox'].make(doc, fire);
      element.querySelector('input').setAttribute('role', 'switch');
      return element;
    },
  };

  const UNKNOWN = {
    make(doc) {
      const element = doc.createElement('div');
      const tag = doc.createElement('span');
      tag.className = 'ui-unknown-class';
      const body = doc.createElement('div');
      element.append(tag, body);
      element.classList.add('ui-unknown');
      return element;
    },
    update(element, props, node) { element.firstChild.textContent = node.class; },
    slot: (element) => element.lastChild,
  };

  function drawerOf(view, cls) {
    if (CLASSES[cls]) return CLASSES[cls];
    for (const ancestor of view.ancestors.get(cls) || []) if (CLASSES[ancestor]) return CLASSES[ancestor];
    return UNKNOWN;
  }

  function mount(view, container) {
    const doc = container.ownerDocument;
    const elements = new Map();     // handle -> {element, drawer, node}

    function entryOf(node) {
      const drawer = drawerOf(view, node.class);
      let entry = elements.get(node.handle);
      if (entry && (entry.drawer !== drawer || entry.class !== node.class)) {
        entry.element.remove();
        entry = null;
      }
      if (!entry) {
        entry = { drawer, class: node.class, node };
        // What the user does, as an event of the view. False when the node has no
        // handler for it: nothing is sent, and the browser does what it would.
        const fire = (event, payload = []) => {
          const live = entry.node;
          if (live.props.get('on-' + event) === null || live.props.get('on-' + event) === undefined) return false;
          if (!live.props.get('enabled') && live.props.has('enabled')) return false;
          try { view.fire(view.pathOf(live), event, payload); } catch (error) { if (!(error instanceof view.constructor.WireError)) throw error; }
          return true;
        };
        entry.element = drawer.make(doc, fire);
        entry.element.classList.add('ui-node', 'ui-' + node.class.replace(/^.*:/, ''));
        entry.element.dataset.handle = String(node.handle);
        elements.set(node.handle, entry);
      }
      entry.node = node;
      return entry;
    }

    function draw(node) {
      const entry = entryOf(node);
      const { element, drawer } = entry;
      const props = node.props;
      drawer.update(element, props, node);
      element.hidden = props.has('visible') && !props.get('visible');
      const control = drawer.control ? drawer.control(element) : element;
      const disabled = drawer.disabled ? drawer.disabled(props) : (props.has('enabled') && !props.get('enabled'));
      if ('disabled' in control) control.disabled = disabled;
      else if (disabled) control.setAttribute('aria-disabled', 'true'); else control.removeAttribute('aria-disabled');
      const a11y = props.get('a11y') || [];
      let label = null;
      for (let i = 0; i < a11y.length; i += 2) if (kw(a11y[i]) === 'label') label = a11y[i + 1];
      if (label) control.setAttribute('aria-label', text(label)); else control.removeAttribute('aria-label');
      if (props.get('tooltip')) element.title = text(props.get('tooltip')); else element.removeAttribute('title');
      const slot = drawer.slot ? drawer.slot(element) : element;
      if (slot) place(slot, node.children);
      return element;
    }

    // The children of SLOT are the elements of NODES, in order.
    function place(slot, nodes) {
      const wanted = nodes.map(draw);
      wanted.forEach((element, index) => {
        if (slot.children[index] !== element) slot.insertBefore(element, slot.children[index] || null);
      });
      while (slot.children.length > wanted.length) slot.lastChild.remove();
    }

    function render() {
      const live = new Set();
      (function walk(node) { for (const child of node.children) { live.add(child.handle); walk(child); } })(view.tree.root);
      for (const [handle, entry] of elements) if (!live.has(handle)) { entry.element.remove(); elements.delete(handle); }
      place(container, view.tree.root.children);
      container.dataset.link = view.link;
    }

    const before = view.onchange;
    view.onchange = (v) => { if (before) before(v); render(); };
    render();
    return { render, unmount() { view.onchange = before; container.replaceChildren(); } };
  }

  return { mount, classes: Object.keys(CLASSES).concat('ui-protocol:switch').filter((c, i, a) => a.indexOf(c) === i).sort() };
});

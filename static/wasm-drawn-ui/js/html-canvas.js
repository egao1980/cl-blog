// html-canvas.js -- The JavaScript half of canvas-backend-html: draws the batches that Lisp
// sends on the 2D context of a canvas, measures text, and answers about canvases.
//
// In a web worker, after js-bridge.js:
//
//   importScripts('miser-worker.js', 'js/js-bridge.js', 'js/html-canvas.js');
//   onmessage = ({ data }) => {
//     if (data.canvas) htmlCanvas.attach('main', data.canvas, { pixelRatio: data.pixelRatio });
//   };
//
// where the page sent `canvas.transferControlToOffscreen()`. Lisp then draws on "main".
// A page that draws itself loads this file too and calls htmlCanvas.run(context, ops, scale)
// with the batch a worker posted (htmlCanvas.attachRemote in the worker).
//
// The functions Lisp calls: canvas.draw, canvas.measure, canvas.info, canvas.resize,
// canvas.pixels, canvas.image, canvas.releaseImage, canvas.loadFont, canvas.frame.
//
// A classic script, for a web worker, a page or Node.js. It sets globalThis.htmlCanvas.
'use strict';

(() => {
  const canvases = new Map(); // name -> { canvas, context, pixelRatio } or { remote, width, height, pixelRatio }
  const images = new Map();   // name -> a canvas with the image
  let measuring = null;       // the context that measures

  const named = (name, message) => Object.assign(new Error(message), { name });
  const radians = (degrees) => degrees * Math.PI / 180;

  const api = {
    // How a canvas is made that no page shows: a layer, an image, the one that measures.
    createCanvas: (width, height) => new OffscreenCanvas(width, height),

    // Give Lisp the canvas CANVAS (an OffscreenCanvas, or a canvas element) under NAME.
    attach(name, canvas, { pixelRatio = 1 } = {}) {
      canvases.set(name, { canvas, context: canvas.getContext('2d'), pixelRatio });
      return name;
    },

    // A canvas that somebody else draws: POST gets { canvas, scale, clear, ops } for each
    // picture. WIDTH and HEIGHT are its pixels.
    attachRemote(name, post, { width, height, pixelRatio = 1 }) {
      canvases.set(name, { remote: post, width, height, pixelRatio });
      return name;
    },

    detach(name) {
      return canvases.delete(name);
    },

    // The page says that the canvas is shown at another device pixel ratio now.
    setPixelRatio(name, pixelRatio) {
      entry(name).pixelRatio = pixelRatio;
    },

    run,
  };

  function entry(name) {
    const found = canvases.get(name);
    if (!found) throw named('CanvasMissing', `no canvas ${name}`);
    return found;
  }

  // ---- shapes and paints

  function segment(ctx, [kind, ...n]) {
    switch (kind) {
      case 'M': ctx.moveTo(n[0], n[1]); break;
      case 'L': ctx.lineTo(n[0], n[1]); break;
      case 'Q': ctx.quadraticCurveTo(n[0], n[1], n[2], n[3]); break;
      case 'C': ctx.bezierCurveTo(n[0], n[1], n[2], n[3], n[4], n[5]); break;
      case 'A': { // the oval in the box, from an angle through a sweep, in degrees
        const [x, y, width, height, start, sweep] = n;
        ctx.ellipse(x + width / 2, y + height / 2, width / 2, height / 2, 0,
                    radians(start), radians(start + sweep), sweep < 0);
        break;
      }
      case 'Z': ctx.closePath(); break;
      default: throw named('BadBatch', `no path segment ${kind}`);
    }
  }

  // Add the outline of SHAPE, [name, ...geometry], to the current path.
  function trace(ctx, shape) {
    switch (shape[0]) {
      case 'rect': ctx.rect(shape[1], shape[2], shape[3], shape[4]); break;
      case 'rrect': ctx.roundRect(shape[1], shape[2], shape[3], shape[4], shape[5]); break;
      case 'oval':
        ctx.ellipse(shape[1] + shape[3] / 2, shape[2] + shape[4] / 2, shape[3] / 2, shape[4] / 2, 0, 0, 2 * Math.PI);
        break;
      case 'path': for (const part of shape[1]) segment(ctx, part); break;
      default: throw named('BadBatch', `no shape ${shape[0]}`);
    }
  }

  function source(ctx, s) {
    if (typeof s === 'string') return s;
    const gradient = s[0] === 'l'
      ? ctx.createLinearGradient(s[1], s[2], s[3], s[4])
      : ctx.createRadialGradient(s[1], s[2], 0, s[1], s[2], s[3]);
    for (const [offset, color] of s[s.length - 1]) gradient.addColorStop(offset, color);
    return gradient;
  }

  // A blur is given in units; the canvas wants pixels.
  function blurred(ctx, blur, draw) {
    if (!(blur > 0)) return draw();
    const { a, b, c, d } = ctx.getTransform();
    ctx.filter = `blur(${blur * Math.sqrt(Math.abs(a * d - b * c))}px)`;
    try { draw(); } finally { ctx.filter = 'none'; }
  }

  // Fill or stroke the current path with PAINT, ["f" source blur] or
  // ["s" source width cap join miterLimit dashes dashOffset blur].
  function paint(ctx, p, rule) {
    if (p[0] === 'f') {
      ctx.fillStyle = source(ctx, p[1]);
      blurred(ctx, p[2], () => ctx.fill(rule || 'nonzero'));
    } else if (p[2] > 0) {
      ctx.strokeStyle = source(ctx, p[1]);
      ctx.lineWidth = p[2];
      ctx.lineCap = p[3];
      ctx.lineJoin = p[4];
      ctx.miterLimit = p[5];
      ctx.setLineDash(p[6]);
      ctx.lineDashOffset = p[7];
      blurred(ctx, p[8], () => ctx.stroke());
    }
  }

  function text(ctx, [, font, color, size, decoration, lines]) {
    ctx.font = font;
    ctx.fillStyle = color;
    ctx.textAlign = 'left';
    ctx.textBaseline = 'alphabetic';
    const thickness = Math.max(1, size / 14);
    const offsets = { underline: size * 0.12, 'line-through': -size * 0.3, overline: -size * 0.9 };
    for (const [string, x, baseline, width] of lines) {
      ctx.fillText(string, x, baseline);
      for (const kind of decoration) ctx.fillRect(x, baseline + offsets[kind], width, thickness);
    }
  }

  function image(ctx, [, name, x, y, width, height, part]) {
    const found = images.get(name);
    if (!found) throw named('ImageMissing', `no image ${name}`);
    if (!part) {
      ctx.drawImage(found, x, y, width, height);
      return;
    }
    // A part is copied out first, pixel for pixel: scaled straight from the image, a
    // browser blends in the pixels next to the part (Chromium does, by 5 in 255).
    const [left, top, right, bottom] = [Math.floor(part[0]), Math.floor(part[1]), Math.ceil(part[0] + part[2]), Math.ceil(part[1] + part[3])];
    const copy = api.createCanvas(Math.max(1, right - left), Math.max(1, bottom - top));
    copy.getContext('2d').drawImage(found, left, top, right - left, bottom - top, 0, 0, right - left, bottom - top);
    ctx.drawImage(copy, part[0] - left, part[1] - top, part[2], part[3], x, y, width, height);
  }

  // ---- a batch

  // Draw OPS on CTX, SCALE pixels a unit, after clearing it unless CLEAR is false.
  // Every number of a batch is an integer, in 1/1024ths: here they become units again.
  const UNIT = 1024;
  const units = (x) => (typeof x === 'number' ? x / UNIT : Array.isArray(x) ? x.map(units) : x);

  function run(ctx, packed, scale = 1, clear = true) {
    const ops = units(packed);
    const base = ctx;
    const open = []; // 'save', or the layer { parent, opacity } that CTX is drawn for
    base.save();
    try {
      ctx.setTransform(1, 0, 0, 1, 0, 0);
      if (clear) ctx.clearRect(0, 0, ctx.canvas.width, ctx.canvas.height);
      ctx.scale(scale, scale);
      for (const op of ops) {
        switch (op[0]) {
          case 'rect': case 'rrect': case 'oval':
            ctx.beginPath(); trace(ctx, op); paint(ctx, op[op.length - 1]); break;
          case 'path':
            ctx.beginPath(); trace(ctx, op); paint(ctx, op[3], op[2]); break;
          case 'line':
            ctx.beginPath(); ctx.moveTo(op[1], op[2]); ctx.lineTo(op[3], op[4]); paint(ctx, op[5]); break;
          case 'text': text(ctx, op); break;
          case 'image': image(ctx, op); break;
          case 'shadow': { // the shape in one colour, blurred and moved
            const [, shape, color, blur, dx, dy] = op;
            ctx.save();
            ctx.translate(dx, dy);
            ctx.beginPath(); trace(ctx, shape);
            paint(ctx, ['f', color, blur], shape[0] === 'path' ? shape[2] : undefined);
            ctx.restore();
            break;
          }
          case 'save': ctx.save(); open.push('save'); break;
          case 'layer': { // what follows is one picture, put down at an opacity
            const layer = api.createCanvas(ctx.canvas.width, ctx.canvas.height).getContext('2d');
            layer.setTransform(ctx.getTransform());
            open.push({ parent: ctx, opacity: op[1] });
            ctx = layer;
            break;
          }
          case 'restore': {
            const last = open.pop();
            if (last === 'save') {
              ctx.restore();
            } else if (last) {
              const picture = ctx.canvas;
              ctx = last.parent;
              ctx.save();
              ctx.setTransform(1, 0, 0, 1, 0, 0);
              ctx.globalAlpha = last.opacity;
              ctx.drawImage(picture, 0, 0);
              ctx.restore();
            }
            break;
          }
          case 'translate': ctx.translate(op[1], op[2]); break;
          case 'scale': ctx.scale(op[1], op[2]); break;
          case 'rotate': ctx.rotate(radians(op[1])); break;
          case 'transform': ctx.transform(op[1], op[2], op[3], op[4], op[5], op[6]); break;
          case 'clip-rect': ctx.beginPath(); ctx.rect(op[1], op[2], op[3], op[4]); ctx.clip(); break;
          case 'clip-rrect': ctx.beginPath(); ctx.roundRect(op[1], op[2], op[3], op[4], op[5]); ctx.clip(); break;
          case 'clip-path': ctx.beginPath(); for (const part of op[1]) segment(ctx, part); ctx.clip(op[2]); break;
          default: throw named('BadBatch', `no operation ${op[0]}`);
        }
      }
    } finally {
      // what an error left open on the canvas itself
      for (const last of open) if (last === 'save' || last.parent === base) base.restore();
      base.restore();
    }
  }

  // ---- what Lisp calls

  function draw({ canvas: name, scale, clear, ops }) {
    const target = entry(name);
    if (target.remote) target.remote({ canvas: name, scale, clear, ops });
    else run(target.context, ops, scale, clear);
    return null;
  }

  // Where the grapheme clusters of STRING end, as offsets in UTF-16 code units. The browser
  // that draws the text says what its clusters are; without Intl.Segmenter, code points.
  let segmenter = null;
  function clusterEnds(string) {
    const ends = [];
    if (typeof Intl === 'object' && Intl.Segmenter) {
      segmenter ??= new Intl.Segmenter(undefined, { granularity: 'grapheme' });
      for (const { index, segment } of segmenter.segment(string)) ends.push(index + segment.length);
    } else {
      let offset = 0;
      for (const point of string) ends.push(offset += point.length);
    }
    return ends;
  }

  // For each { font, text }: the font's ascent and descent, the ends of TEXT's grapheme
  // clusters (cuts, in UTF-16 code units), and the width of TEXT up to each of them.
  function measure(requests) {
    measuring ??= api.createCanvas(1, 1).getContext('2d');
    return requests.map(({ font, text: string }) => {
      measuring.font = font;
      const whole = measuring.measureText(string);
      const cuts = clusterEnds(string);
      return {
        ascent: whole.fontBoundingBoxAscent,
        descent: whole.fontBoundingBoxDescent,
        cuts,
        widths: cuts.map((cut) => (cut === string.length ? whole : measuring.measureText(string.slice(0, cut))).width),
      };
    });
  }

  function info({ canvas: name }) {
    const { canvas, width, height, pixelRatio } = entry(name);
    return { width: canvas ? canvas.width : width, height: canvas ? canvas.height : height, pixelRatio };
  }

  function resize({ canvas: name, width, height }) {
    const target = entry(name);
    if (target.remote) throw named('CanvasRemote', `the canvas ${name} is drawn elsewhere`);
    target.canvas.width = width;
    target.canvas.height = height;
    return null;
  }

  function pixels({ canvas: name, x, y, width, height }) {
    const target = entry(name);
    if (target.remote) throw named('CanvasRemote', `the canvas ${name} is drawn elsewhere`);
    const data = target.context.getImageData(x, y, width ?? target.canvas.width - x, height ?? target.canvas.height - y);
    return bridge.withOctets({ width: data.width, height: data.height }, [new Uint8Array(data.data.buffer)]);
  }

  // The pixels are the octets of the call: red, green, blue, alpha.
  function makeImage({ name, width, height }, { octets: [pixels] }) {
    const canvas = api.createCanvas(width, height);
    canvas.getContext('2d').putImageData(new ImageData(new Uint8ClampedArray(pixels.buffer, pixels.byteOffset, pixels.length), width, height), 0, 0);
    images.set(name, canvas);
    return null;
  }

  async function loadFont({ family, url, weight, style }) {
    const face = new FontFace(family, `url(${JSON.stringify(url)})`, { weight, style });
    await face.load();
    (globalThis.fonts ?? globalThis.document.fonts).add(face);
    return family;
  }

  function frame(_, call) {
    if (typeof requestAnimationFrame === 'function') {
      const id = requestAnimationFrame((time) => call.emit(time));
      call.signal.addEventListener('abort', () => cancelAnimationFrame(id));
    } else {
      const id = setTimeout(() => call.emit(performance.now()), 16);
      call.signal.addEventListener('abort', () => clearTimeout(id));
    }
  }

  globalThis.htmlCanvas = api;
  const bridge = globalThis.jsBridge;
  if (bridge) {
    bridge.register('canvas.draw', draw);
    bridge.register('canvas.measure', measure);
    bridge.register('canvas.info', info);
    bridge.register('canvas.resize', resize);
    bridge.register('canvas.pixels', pixels);
    bridge.register('canvas.image', makeImage);
    bridge.register('canvas.releaseImage', ({ name }) => { images.delete(name); return null; });
    bridge.register('canvas.loadFont', loadFont, { async: true });
    bridge.register('canvas.frame', frame, { async: true });
  }
})();

// ============================================================================
// tiles.js — The DOM pieces for tiles: one place that knows how a tile looks.
//
// A tile is a flat rounded square in its colour with a glyph on it, so a
// colour is never the only cue: each of the five has its own shape, and the
// lightness steps (see --c0..--c4 in css/styles.css) keep them apart even for
// a colour-blind player. They are deliberately abstract.
//
// The glyphs live in a 20x20 space. If you change one, change it in
// scripts/gen-icons.js and icons/icon.svg too.
//
// Colours and inks are CSS variables, never literals here, so the light and
// dark themes (and the tile edge in light mode) are the stylesheet's business.
// ============================================================================

import { el } from './util.js';
import { LAMP, COLOUR_NAMES } from './rules.js';

const SVG_NS = 'http://www.w3.org/2000/svg';

function svg(tag, attrs = {}) {
  const node = document.createElementNS(SVG_NS, tag);
  for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, String(v));
  return node;
}

// Shape builders for each code. Fill is currentColor, set by the tile's ink.
const SHAPES = {
  0: () => [svg('path', { d: 'M10 4 L16 15 H4 Z', fill: 'currentColor' })],
  1: () => [svg('circle', { cx: 10, cy: 10, r: 4.5, fill: 'currentColor' })],
  2: () => [svg('path', { d: 'M10 3.5 L16.5 10 L10 16.5 L3.5 10 Z', fill: 'currentColor' })],
  3: () => [
    svg('rect', { x: 8.7, y: 4, width: 2.6, height: 12, rx: 0.6, fill: 'currentColor' }),
    svg('rect', { x: 4, y: 8.7, width: 12, height: 2.6, rx: 0.6, fill: 'currentColor' }),
  ],
  4: () => [svg('rect', {
    x: 5.5, y: 5.5, width: 9, height: 9, fill: 'none', stroke: 'currentColor', 'stroke-width': 2.2,
  })],
  [LAMP]: () => {
    const out = [svg('circle', { cx: 10, cy: 10, r: 3, fill: 'currentColor' })];
    for (let i = 0; i < 8; i++) {
      const a = (i * Math.PI) / 4;
      out.push(svg('line', {
        x1: 10 + Math.cos(a) * 5.2, y1: 10 + Math.sin(a) * 5.2,
        x2: 10 + Math.cos(a) * 8, y2: 10 + Math.sin(a) * 8,
        stroke: 'currentColor', 'stroke-width': 1.6, 'stroke-linecap': 'round',
      }));
    }
    return out;
  },
};

/** The glyph for a code (0..4, or LAMP) as an <svg>, `size` px square. */
export function glyphSvg(code, size = 20) {
  const root = svg('svg', {
    viewBox: '0 0 20 20', width: size, height: size, 'aria-hidden': 'true', focusable: 'false',
  });
  for (const n of (SHAPES[code] || SHAPES[0])()) root.appendChild(n);
  return root;
}

/**
 * A tile: <span class="tile" data-c="2"> holding the glyph. `opts`:
 *   ghost  an empty slot showing the colour it expects (faint) instead of a tile
 *   key    data-k, to force the patcher to replace the node (arrival animation)
 *   label  an aria-label (otherwise the tile is decoration inside a labelled parent)
 */
export function tileEl(code, { ghost = false, key = null, label = null, cls = '' } = {}) {
  return el('span', {
    class: `tile${ghost ? ' ghost' : ''}${cls ? ' ' + cls : ''}`,
    'data-c': code,
    'data-k': key,
    role: label ? 'img' : null,
    'aria-label': label,
  }, glyphSvg(code, 20));
}

/** An empty slot with no colour at all (a rack or Breakage space). */
export function slotEl({ cls = '', key = null } = {}) {
  return el('span', { class: `tile slot${cls ? ' ' + cls : ''}`, 'data-k': key });
}

/** The Lamp token, in the accent colour. */
export function lampEl({ label = true } = {}) {
  return el('span', {
    class: 'tile lamp', 'data-c': LAMP, role: label ? 'img' : null, 'aria-label': label ? 'the Lamp' : null,
  }, glyphSvg(LAMP, 20));
}

export function colourLabel(code) {
  return code === LAMP ? 'Lamp' : COLOUR_NAMES[code];
}

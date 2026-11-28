// ============================================================================
// howto.js — The "How to play" sheet. Built from the constants in rules.js, so
// the numbers it quotes can never drift from the numbers the engine enforces.
// ============================================================================

import { el } from './util.js';
import { tileEl } from './tiles.js';
import {
  COLOUR_NAMES, TOTAL_TILES, PER_COLOUR, KILN_SIZE, KILNS_FOR, BREAKAGE, BREAKAGE_CUM,
  ROW_BONUS, COL_BONUS, SET_BONUS, MIN_PLAYERS, MAX_PLAYERS,
} from './rules.js';

const h3 = (t) => el('h3', {}, t);

export function howToPlay() {
  const colourRows = COLOUR_NAMES.map((name, c) => el('tr', {},
    el('td', {}, tileEl(c, { cls: 'inline-tile' }), name),
    el('td', {}, ['a triangle', 'a disc', 'a diamond', 'a cross', 'a square ring'][c])));

  const kilns = Object.entries(KILNS_FOR).map(([n, k]) => `${n} players: ${k} kilns`).join(', ');

  return el('div', { class: 'how' },
    el('p', {}, `Tessera is for ${MIN_PLAYERS} to ${MAX_PLAYERS} players. Draft tiles into your racks, set full racks into your mosaic to score, and avoid breakage. The game ends after the round in which someone completes a row of their mosaic.`),

    h3('The tiles'),
    el('p', {}, `There are ${TOTAL_TILES} tiles, ${PER_COLOUR} in each of five colours. Every colour also has its own shape, so you never have to rely on colour alone.`),
    el('table', {}, el('tbody', {}, colourRows)),

    h3('A round'),
    el('ol', {},
      el('li', {}, el('b', {}, 'Draft. '), `Each round the kilns are fired: filled with ${KILN_SIZE} tiles each (${kilns}). On your turn take every tile of one colour from one kiln, or from the Pool. The other tiles in that kiln go to the Pool.`),
      el('li', {}, el('b', {}, 'Rack them. '), 'Put what you took into one rack, or straight into Breakage. Rack n holds n tiles of a single colour. Tiles that do not fit break. You cannot use a rack that holds a different colour, or whose mosaic row already has that colour.'),
      el('li', {}, el('b', {}, 'Set. '), 'When every kiln and the Pool are empty, each full rack sets one tile into the matching row of your mosaic, top to bottom. The rest of that rack goes to the Scrap. Racks that are not full stay as they are.'),
      el('li', {}, el('b', {}, 'Fire. '), 'The kilns are refilled from the Bag. When the Bag runs out, the Scrap is shuffled back in.')),

    h3('The Pool and the Lamp'),
    el('p', {}, 'Tiles left behind by a kiln gather in the Pool. The first player to take from the Pool also takes the Lamp. It goes into your Breakage, and you lead the next round.'),

    h3('Scoring a tile'),
    el('p', {}, 'A tile you set scores 1 if it touches nothing. Otherwise it scores the length of the unbroken line of tiles it joins across its row, plus the length of the line it joins down its column. A tile in both counts in both.'),

    h3('Breakage'),
    el('p', {}, `Breakage has ${BREAKAGE.length} slots costing ${BREAKAGE.map((n) => `−${n}`).join(' ')}. At the end of the round you lose ${BREAKAGE.length ? BREAKAGE_CUM.slice(1).join(', ') : ''} points for 1 to ${BREAKAGE.length} pieces. The Lamp counts as a piece. Your score never drops below zero.`),

    h3('The mosaic'),
    el('p', {}, el('b', {}, 'Patterned: '), 'each colour has a fixed place in every row, so a full rack sets itself. ', el('b', {}, 'Free: '), 'you choose the column, but a colour may appear only once in each row and each column.'),

    h3('Ending and bonuses'),
    el('p', {}, `When a round ends with at least one completed row, the game ends and bonuses are added: +${ROW_BONUS} per full row, +${COL_BONUS} per full column, and +${SET_BONUS} for each colour you have placed all five of. The highest total wins; a tie goes to whoever completed more rows, and if that is level too the win is shared.`),

    h3('Keyboard'),
    el('p', {}, 'Tab to a group of tiles and press Enter to select it. Then press 1 to 5 for a rack, 0 or B for Breakage, or Esc to cancel. When setting in the free mosaic, 1 to 5 chooses a column.'));
}

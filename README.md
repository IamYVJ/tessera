# Tessera

Draft coloured tiles from the kilns, set them into your mosaic, and score the patterns you build. Two to four players, on one screen, against bots, or peer-to-peer over the internet. No accounts, no server, no build step.

Play live: https://iamyvj.github.io/tessera/

## How the game works

There are 100 tiles, 20 in each of five colours. Every colour has its own shape, so colour is never the only cue.

| Colour  | Glyph         |
| ------- | ------------- |
| Clay    | triangle      |
| Saffron | disc          |
| Jade    | diamond       |
| Ink     | cross         |
| Bone    | square ring   |

A round has three steps.

1. **Draft.** The kilns are fired (filled with four tiles each from the Bag): 5 kilns for 2 players, 7 for 3, 9 for 4. On your turn, take every tile of one colour from one kiln, or from the Pool. Whatever else was in that kiln goes to the Pool.
2. **Rack.** Put what you took into one of your five racks (rack *n* holds *n* tiles of a single colour) or straight into Breakage. Tiles that do not fit break. A rack is closed to a colour if it holds another colour, or if that colour is already in its mosaic row.
3. **Set.** When every kiln and the Pool are empty, each full rack sets one tile into the matching row of your mosaic, top to bottom, and scores it. The other tiles of that rack go to the Scrap. Racks that are not full stay as they are.

Then the kilns are fired again from the Bag. When the Bag runs out, the Scrap is shuffled back in.

**Scoring a tile:** 1 if it touches nothing; otherwise the length of the unbroken line it joins across its row plus the length of the line it joins down its column (a tile in both counts in both).

**Breakage** has seven slots costing 1, 1, 2, 2, 2, 3, 3 (cumulatively 1, 2, 4, 6, 8, 11, 14). Your score never drops below zero.

**The Lamp** sits in the Pool at the start of each round. The first player to take from the Pool also takes the Lamp, which goes into the leftmost free Breakage slot and costs like any other piece. That player leads the next round.

**The end:** the game ends after the round in which any player completes a full row. Then bonuses: +2 per full row, +7 per full column, +10 for each colour with all five placed. Highest total wins; a tie goes to the player with more completed rows, and a tie there is shared. If the supply runs out entirely, the game also ends.

## Ways to play

| Mode        | What it is                                                                  |
| ----------- | --------------------------------------------------------------------------- |
| Pass & play | 2 to 4 people on one screen. Each turn shows the player on the move.        |
| Against bots | You plus up to three bots at Easy, Medium or Hard.                         |
| Online      | One player hosts and shares a four-letter code (or a link); others join.    |

You can mix bots into any lobby, including an online one.

### Settings

| Setting  | Options              | Meaning                                                                                              |
| -------- | -------------------- | ---------------------------------------------------------------------------------------------------- |
| Mosaic   | Patterned (default)  | Each colour has a fixed place in every row, so a full rack sets itself.                              |
|          | Free                 | You choose the column when a rack is set. A colour may appear once per row and once per column.      |
| Previews | On (default) / Off   | Shows what a rack would score and what the round is worth so far. It only changes what is drawn.     |

### Bots

| Level  | Plays                                                                  |
| ------ | ---------------------------------------------------------------------- |
| Easy   | Loosely; often settles for a tidy rack over a smart one.               |
| Medium | Weighs points, breakage and the patterns it is building.               |
| Hard   | Also looks at what its move leaves the next player.                    |

Bots run in the tab that hosts the game, with short pauses so you can follow what they do.

### Online play and hosting

Online mode uses [PeerJS](https://peerjs.com) (WebRTC) for peer-to-peer connections; the free public broker only introduces the players. The host's tab is the game: it runs the rules and sends everyone the same public state (the game has no hidden information). If the host closes the tab, the game stops. A guest who reloads or drops is seated again automatically; a host who reloads reopens the same room code and the guests dial back in. Keep the host's screen awake (the page asks the browser to).

Some guest Wi-Fi and corporate networks block WebRTC; if a join keeps failing, try another network.

## Controls

- Click or tap a group of tiles to select it, then a rack (or Breakage). Esc cancels.
- Keyboard: Tab to a group and press Enter; then 1 to 5 chooses a rack, 0 or B chooses Breakage. In the free mosaic, 1 to 5 chooses the column when you set a tile.
- Every tile has a shape as well as a colour, every control has a text label for screen readers, and turns and results are announced through a live region. Motion respects `prefers-reduced-motion`; light and dark themes follow the system.

## Project layout

```
index.html               page shell, PeerJS tag (pinned, with SRI), module entry
manifest.webmanifest     PWA manifest
sw.js                    service worker: precaches the app shell for offline play
css/styles.css           all styling (light and dark tokens, layout, game)
icons/                   app icons (generated by scripts/gen-icons.js)
js/main.js               controller: app state, modes, networking, keyboard, boot
js/ui.js                 rendering (builds DOM and patches it in place)
js/tiles.js, howto.js    tile glyphs; the rules sheet (built from the engine's constants)
js/state.js              the game engine: rules, turn order, serialisation
js/rules.js              constants, mosaic maths, scoring, legality, rng
js/intents.js            the single dispatcher every move goes through
js/bot.js                the three bot levels and the pacing driver
js/net.js, guards.js     PeerJS host and guest; validation of everything from the wire
js/util.js, config.js    helpers and storage; the (unused) server seam
js/wakelock.js           keeps the screen awake in a room
js/site-footer.js        visitor counter and the cache-reset button
scripts/test-engine.mjs  the test suite
scripts/gen-icons.js     renders the PNG icons
```

The engine has no timers and takes its random source as a parameter, so every shuffle can be seeded in tests.

## License

MIT. See `LICENSE`.

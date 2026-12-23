# One line: the intent and the plan (23 Dec 2026)

The owner, on 3.2.18: "you created a bar that has a text field up above ... but you don't use the text on the same line to make it
ultra lean and thin"; "that blue line could easily be the text or subtitle"; Ctrl+Alt+Z "has no control over the screen, it
should". Pictures: `_remove/image copy 2.png`, `image copy 3.png`. Drawing: `../mockups/one-line.png`.

## Intent
**One line of subtitles for your voice.** Talk, and see the words on the line. It answers three questions, left to right:
*Is it hearing me?* (state and voice line) *What did it hear?* (the words) *How do I stop?* (Stop). Nothing else is on it.

## Rules
1. **The words are the line.** They sit beside the app name and take all the room there is. Never a separate box, never an empty line.
2. **One line, two keys.** Ctrl+Alt+X and Ctrl+Alt+Z use the same line, in the same place and size.
3. **It is as tall as its text.** One line by default. Pulled taller, the same band shows two or three lines or larger text; there is
   no header and no second area.
4. **It ends where it was.** Stopping never changes its size. The last words stay with "Copied" or "Done", then it leaves.
5. **It speaks only when needed.** Problems are said on the line in a few words, not in the tray only.

## The story, beat by beat
| Beat | Ctrl+Alt+X, live | Ctrl+Alt+Z, record |
|---|---|---|
| Key pressed | Live, app name, "Starting..." | Rec, "Starting..." |
| Microphone heard | "Listening..." | "Listening..." and the time, 0:07 |
| Speaking | Words run along the line; unsettled ones lighter | Voice line moves, time counts; this mode has no words until the stop |
| Another window in front | Amber, "5 waiting", "Type in Chrome" | No change: nothing is being typed |
| Stop | "Finishing..." keeps the words | "Transcribing..." |
| End | Last words, "Done"; or "4 words copied" | The words, "Copied" |
| Problem | Said on the line, for example "Microphone is muted" | The same |

When narrow, the app name shrinks to its icon first; the words, the state and Stop stay.

## What goes
The text box above, the arrow, A+ and A- (Ctrl + wheel stays), "Live typing is off". The side column stays: the same parts, stacked.

## Build order (tests first)
1. **Page:** one band: state, app, words, Stop. Words wrap to as many lines as the height holds, newest always visible.
2. **Sizes** (`panel-bounds.js`): heights become line counts (1 to 6); no card, no toggle. Saved card sizes become one line.
3. **Record mode** (`live-panel-state.js`): a second kind of session, fed by what main already receives: start and stop of a recording, the
   tray states with their texts, and the finished text. Stop does what Ctrl+Alt+Z does. The capture page only adds the voice level.
4. **Never both:** the app already refuses one mode while the other runs; the line says why.
5. Real-window check for every beat of both keys at 200, 340, 900 and 1700 px, then a test exe.

Not touched: the taskbar methods, pausing, "Type in", leftover words to the clipboard.

## Decided by the owner (23 Dec)
B, the quiet line. The toolbar's own microphone icon and its colours carry the state, for both keys: red recording, orange working, green
done, grey problem; pause bars in orange when paused. No words for the state, none for the app (its icon), none on Stop.

## Built in 3.2.19, as planned, with these choices
Icon always left, Stop always right. Default 420 px wide, one line. In the taskbar two lines fit. When narrow, gives way in this
order: chip, the words of "Type in", the fact, "Type in", the app icon.

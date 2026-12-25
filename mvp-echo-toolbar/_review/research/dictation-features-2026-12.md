# Dictation features: what users want, and what we decided (25 Dec 2026)

One file for the whole study: competitor evidence, the pod's debate, and the filler-word decision.

## Decided and built
**"uh" and "um" are removed, always, with no setting** (owner, 25 Dec: "use deepgrams.. keep it simple. and we don't need flag").
- Code: `app/stt/filler-words.mjs`; called from `engine-manager.js` (CPU, server), `recording-job.ts` (GPU) and `live-session.ts` (live). Tests: `test/filler-words.test.mjs`.
- Kept: uh-huh, uh-uh, uh-oh, mhm, hmm, ah, er, stammers ("I I"), "UM" in capitals.
- Recordings: skipped when the server names a language other than English. Live has no language and always removes them.
- Known limit: in live typing the full stop on a removed "um." is lost, because typed words cannot change.
- Not measured: how often our models write "um". Our test clips are read speech and contain none.

What others remove (vendor documentation):

| Service | Removes | Default |
|---|---|---|
| [Deepgram](https://developers.deepgram.com/docs/filler-words) | uh, um | On |
| [AssemblyAI](https://www.assemblyai.com/docs/pre-recorded-audio/include-filler-words) | Universal-2: um, uh, hmm, mhm, uh-huh, ah, huh, hm, m (list from a search result, not seen on the page) | Depends on the model; the newest keeps them |
| [Speechmatics](https://docs.speechmatics.com/speech-to-text/formatting) | 41 sounds, also erm, err, ah, eh, hmm, mhm, uh-huh | Off |
| [Microsoft Speech](https://learn.microsoft.com/en-us/azure/ai-services/speech-service/display-text-format) | uhm, uh, stutters, doubled words | Not stated |
| [Handy](https://github.com/cjpais/Handy/blob/main/src-tauri/src/audio_toolkit/text.rs) | uh, um, uhm, hmm, hm, mmm, ah, eh and more; words said 3 or more times | Not checked |

If more is wanted later: ah, er, eh, hm, hmm, mm only in mid-sentence ("Ah, I see" stays); doubled words only for I, the, a, an, and, we. "Like" and "you know" need judgement, so no fixed list.

## The 25 features users like or ask for
Ranked by breadth of evidence, then volume. "Size" is a reading of our code, not a measurement.

| # | Feature | Evidence | We have | Size |
|---|---|---|---|---|
| 1 | Private, local, offline | Strong | Yes | |
| 2 | Accuracy, also on jargon and accents | Strong | Yes; jargon partly | |
| 3 | Text within about a second | Strong | Yes | |
| 4 | Text lands in the right app, or safely on the clipboard | Strong | Yes | |
| 5 | Clean-up: fillers, grammar, formatting | Strong | uh and um only | S rules, L with AI |
| 6 | Custom words and replacements | Strong | No | S-M |
| 7 | No subscription, no account | Strong | Yes | |
| 8 | Hold to talk, toggle, double-tap | Strong | Toggle only | S-M |
| 9 | Choice of models, working GPU | Strong | Yes | |
| 10 | Other languages, quick switching | Strong | English only | M |
| 11 | Punctuation and numbers, under control | Strong | Partly, no control | S |
| 12 | Transcribe an audio file ([62 upvotes](https://github.com/cjpais/Handy/discussions/299)) | Medium | No | M |
| 13 | Words appear while you speak | Medium | Yes | |
| 14 | Change the hotkey | Medium | Config file only | S-M |
| 15 | First words never cut off | Medium | Yes; one open case in GO.md | S |
| 16 | History, paste the last one again | Medium | Last text only | S |
| 17 | Own server | Medium | Yes | |
| 18 | Meetings, speaker names | Medium | No, and not planned | L |
| 19 | Tray only, start with Windows | Medium | No start with Windows | S |
| 20 | Mute or lower other audio | Medium | No | M |
| 21 | Voice commands | Medium | No | S-L |
| 22 | Per-app modes | Weak-medium | Terminals only | M |
| 23 | Long dictation without loss | Weak-medium | Yes | |
| 24 | Clear recording signal | Weak-medium | Yes | |
| 25 | Space or Enter after the text | Weak | Partly | S |

**What users complain about elsewhere:** AI clean-up that [answers instead of cleaning](https://news.ycombinator.com/item?id=47669179) or [rewords](https://learn.microsoft.com/en-us/answers/questions/5839746/voice-typing-is-rewording); [the old clipboard pasted instead of the words](https://github.com/cjpais/Handy/issues/502); [first words cut off](https://github.com/cjpais/Handy/issues/1283); subscriptions and cloud-only apps; no custom spelling in Win+H.

## Not built: ideas in order, if the owner asks
1. **My words:** exact "heard = write" rules, no fuzzy matching (it can swap a right word for a wrong one).
2. **Hold to talk** on the record key: tap stays a toggle, over about 0.6 s stops on release.
3. **Last five texts,** in memory only. 4. **Start with Windows.** 5. **Change a hotkey in the app.**
6. **AI rewrite on request,** through the user's own server, never automatic.

Mock-up of 1-3: `../full-scan/mockups/polish-simple.html`.
Hotwords inside the recogniser: sherpa-onnx supports them only for transducer models with `modified_beam_search`, so not the bundled model or the GPU rows; [upstream fix still open](https://github.com/k2-fsa/sherpa-onnx/pull/4193).

## Two likely faults found on the way (not fixed)
- **Holding Ctrl+Alt+Z probably stops and restarts the recording:** the release gate is on the live key only (`main-simple.js`, the hotkey handler). Read in the code, not seen on Windows.
- **The welcome screen is wrong:** it offers "Multilingual models" (every model is English) and never names Ctrl+Alt+X (`WelcomeScreen.tsx`).

## Limits
No Reddit (blocked), G2, Capterra or Trustpilot; little on Dragon and paid Windows apps. The evidence leans to developers, Mac and open-source users. No accuracy or speed comparison with competitors was made. The pod's design check in MM3 came back unsure (MM3-0035).

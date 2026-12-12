---
name: builder-demo
description: Write a Builder Hub demo video as one demo.json shot list, generate per-step 5s Gemini Omni clips with native audio pinned by real browse UI screenshots (or record locally with browse), and render a branded MP4 with rsvg-convert and ffmpeg. Use when asked for a demo, walkthrough, promo or feature video of Builder Hub or another internal tool.
---

# Builder demo

## Asking

When you need a decision from Alex, ask through the `question` tool, not prose. One call
carries the whole round. The recommended option goes first, and its description carries the
why. Do not add a "type your own answer" option: the tool adds it. A decision with one
plausible answer is not a question, so decide it and say why. If the host has no question
tool, use `❓ **Q1 - <title>**: ...` and `➡️ <answer and why>` in the same place.

A demo is written as one file, `demo.json`. It is a shot list, in order, and every
scene is either an SVG `card`, a per-step Gemini Omni clip pinned with real UI
screenshots, or a raw screen recording. The renderer turns it into an MP4. Nothing is
edited by hand.

## The one rule

**Never ask a video model for one long (15s) UI walkthrough.** Long single-shot UI
generations drift off-layout, invent dark panels and fake buttons, and garble URLs and
CLI commands.

Instead, build demos from **per-step 5-second Gemini Omni 1.2 Flash clips
(`opencode/gemini-omni-1.2-flash`)** pinned with real `start` and `end` UI screenshots.
Pinning both endpoints locks the real Builder Hub pixels while Gemini Omni supplies
cursor motion, clicks, smooth transitions, and native voiceover + UI SFX (`sound: true`).
Measured on the 2026-12-11 bake-off, Gemini Omni 1.2 Flash was the only model that held
on-screen names without mangling them (Seedance 2.5 rendered "Getbuh" and "Datadok" and
duplicated tiles; Veo 3.1 Fast dropped three of four labels).

Text-only titles, chapters, and outros go in `card` scenes, rendered from SVG.
Third-party logos are never generated: every image model in the bake-off invented them.
Composite the real SVG assets.

## Brand and theme

These videos use `ops-console-design` with the `chamberlain` preset, which is the blue
`desk` already uses. Dark theme by default: signal `#5CA2F0`, signal ink `#69AFFE`,
ground `#0D0E0F`, surface `#151719`, dot grid `#25272A` at 22px pitch, text `#E3E5E8`,
muted `#8D939B`, line `#454A52`. For a paper or slide export, switch to the light
values: signal `#00539B` on ground `#EAEAE7`. Any token can be overridden per demo
under `brand` in `demo.json`.

A `card` is a Console hero: mono 500 display prefixed `> ` with a signal block cursor,
an optional uppercase eyebrow with a signal LED, and an Inter sub line. A caption is a
panel: 3px radius, 1px solid line, 3px signal bar at the left, mono uppercase label,
Inter sentence-case body. Flat means no gradients and no blurred shadows, and only 3px
or pill radii.

## Write it

```json
{
  "demo": "artifacts-in-90s",
  "fps": 30,
  "size": [1920, 1080],
  "scenes": [
    { "id": "open", "kind": "card", "label": "BUILDER HUB", "title": "Artifacts",
      "sub": "Publish and share one link", "seconds": 2.5 },

    { "id": "step1", "kind": "clip", "source": "clips/01-create.mp4" },
    { "id": "step2", "kind": "clip", "source": "clips/02-share.mp4" },

    { "id": "close", "kind": "card", "title": "builder.tools", "sub": "", "seconds": 2.0 }
  ]
}
```

- `card` — a title, an end card, or a chapter break. Rendered to PNG and held for `seconds`.
- `clip` — a generated per-step clip or a screen recording. Omit `dur` to play the clip's
  exact probed duration without truncation or silence padding. Leave `speed` at `1`
  (default) to preserve native Gemini Omni audio; `speed` above `1` drops audio to tighten
  silent recordings. `in` trims the start in seconds; `label` and `caption` burn a lower
  third over the clip.

Scene order in the file is scene order on screen. Aim for one idea per scene and
15-90 s total. A caption states the outcome ("Artifacts is live"), not the click
("Clicked Save").

## Capture and generate clips

Default workflow: **Per-step Gemini Omni**.

1. **Capture real start and end screenshots** for each step on a demo account in a clean
   state (never on a personal session, never with a real customer name or secret on
   screen). Emulate a `1280x720` viewport with `deviceScaleFactor: 1.5` and take PNGs
   with `browse screenshot`:

   ```bash
   browse emulate --json '{"tab":<id>,"viewport":{"width":1280,"height":720,"deviceScaleFactor":1.5}}'
   browse screenshot --tab <id> --output frames/01-start.png
   # perform the step (click, fill, navigate)
   browse screenshot --tab <id> --output frames/01-end.png
   ```

   `browse screenshot --output` streams the PNG over the remote relay (Mac browser to Linux
   agent), whereas `browse recording` and `--path` write on the browser host.

2. **Generate one 5-second clip per step in parallel** with `generate_video`:
   - `model`: `"opencode/gemini-omni-1.2-flash"`
   - `duration`: `5`
   - `aspect`: `"16:9"`
   - `resolution`: `"1080p"`
   - `sound`: `true`
   - `start`: path to `<step-start.png>`
   - `end`: path to `<step-end.png>`
   - `references`: optional extra UI PNGs (for example a zoomed panel or modal)
   - `prompt`: describe the exact UI transition and cursor action, give the short spoken
     voiceover line in quotes, ask for subtle click/UI SFX, and instruct the model to
     stay strictly faithful to the start and end UI pixels without inventing panels or
     altering text.

   Launch all step clips in parallel and wait for `<background-result>` notifications;
   never poll or sleep. Save the outputs as `clips/01-<step>.mp4`, `clips/02-<step>.mp4`,
   and so on.

3. **Optional local recording alternative:** when you need 100% raw screen capture with
   zero AI distortion and are running locally on the browser host, record directly with
   `browse recording`:

   ```bash
   browse recording start --tab <id> --path recordings/create.mp4
   browse click    e12 --tab <id>
   browse fill     e5 "my-bundle" --tab <id>
   browse wait_for "Bundle created" --tab <id>
   browse recording stop --tab <id>
   ```

   Re-generate or re-record only the step that changed; the renderer never assumes the
   scenes share one take.

## Render it

```bash
node ~/.agents/skills/builder-demo/bin/render.mjs demo.json
# writes out/<demo>.mp4, out/<demo>-poster.png, out/scenes/*.mp4
```

`rsvg-convert` and `ffmpeg` must be on PATH. The renderer normalises every scene to
the same size, fps, pixel format and audio so the concat is a stream copy.

## Check it before you hand it over

1. Extract QA frames from each generated clip (for example at 1s, 2.5s, and 4s with
   `ffmpeg`) and inspect them to catch garbled URLs, mangled commands, or invented
   buttons. Re-generate only the bad step clip if needed.
2. Watch the whole MP4, not only individual scenes, and listen to the audio levels and
   transitions.
3. Read every card and caption at 100% on a laptop.
4. Confirm no token, email, customer name or internal URL is visible even for one frame.
5. Keep `demo.json`, `frames/`, and `clips/` beside the export. The video is a build
   artifact.
6. Publish where the audience can open it: use `bt artifact upload` for Builder Hub prod,
   or OpenCode `artifact_create` with a relative `<video controls playsinline>` embed for
   off-VPN mobile review.

## What this is not

Narration and UI sound come natively from Gemini Omni (`sound: true`) per step, so every
demo stays reproducible from `demo.json` and its prompts. Do not bolt on external
hand-recorded voiceovers or unrepeatable TTS tracks.

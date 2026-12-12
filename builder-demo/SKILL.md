---
name: builder-demo
description: Write a Builder Hub demo video as one demo.json shot list, record the real UI with the browse CLI, and render a branded MP4 with rsvg-convert and ffmpeg. Use when asked for a demo, walkthrough, promo or feature video of Builder Hub or another internal tool.
---

# Builder demo

## Asking

When you need a decision from Alex, ask through the `question` tool, not prose. One call
carries the whole round. The recommended option goes first, and its description carries the
why. Do not add a "type your own answer" option: the tool adds it. A decision with one
plausible answer is not a question, so decide it and say why. If the host has no question
tool, use `❓ **Q1 - <title>**: ...` and `➡️ <answer and why>` in the same place.

A demo is written as one file, `demo.json`. It is a shot list, in order, and every
scene is either a real capture or a clip produced by a video model. The renderer
turns it into an MP4. Nothing is edited by hand.

## The one rule

**Video models never put text on screen.** Measured on the 2026-12-11 bake-off:
Seedance 2.5 rendered "Getbuh" and "Datadok" and duplicated the Jira tile three
times. Veo 3.1 Fast kept only "Slack". Gemini Omni 1.2 Flash held all four labels,
so it is the only video model safe for a frame that carries a name — and even then,
keep it to one short line.

Text, labels and logos go in `card` scenes, rendered from SVG. Third-party logos
are never generated: every image model in the bake-off invented them. Composite
the real SVG assets.

## Write it

```json
{
  "demo": "artifacts-in-90s",
  "fps": 30,
  "size": [1920, 1080],
  "scenes": [
    { "id": "open",  "kind": "card", "title": "Builder Hub",
      "sub": "One endpoint for every engineering system", "seconds": 2.5 },

    { "id": "create", "kind": "clip", "source": "recordings/create.mp4",
      "in": 1.2, "dur": 7.0, "speed": 1.5,
      "label": "STEP 01 // ARTIFACTS", "caption": "Create a bundle from the CLI" },

    { "id": "close", "kind": "card", "title": "builder.tools", "sub": "", "seconds": 2.0 }
  ]
}
```

- `card` — a title, an end card, or a chapter break. Rendered to PNG and held for `seconds`.
- `clip` — a recording or a generated clip. `in` and `dur` are seconds in the source,
  `speed` above 1 tightens dead air, `label` and `caption` burn a lower third over the clip.
- A generated opener is just a `clip` whose `source` is a file from `generate_video`.

Scene order in the file is scene order on screen. Aim for one idea per scene and
15-90 s total. A caption states the outcome ("Artifacts is live"), not the click
("Clicked Save").

## Record it

Record on a demo account with demo data. Never on a personal session, never with a
real customer name on screen.

```bash
browse recording start --tab <id> --path recordings/create.mp4
browse click    e12 --tab <id>
browse fill     e5 "my-bundle" --tab <id>
browse wait_for "Bundle created" --tab <id>
browse recording stop --tab <id>
```

Drive the tab with `browse` verbs from `demo.json`, or execute them live and write
down each step. Re-record only the scene that changed; the renderer never assumes
the scenes share one take.

## Render it

```bash
node ~/.agents/skills/builder-demo/bin/render.mjs demo.json
# writes out/<demo>.mp4, out/<demo>-poster.png, out/scenes/*.mp4
```

`rsvg-convert` and `ffmpeg` must be on PATH. The renderer normalises every scene to
the same size, fps, pixel format and audio so the concat is a stream copy.

## Check it before you hand it over

1. Watch the whole MP4, not the scenes.
2. Read every caption at 100% on a laptop.
3. Confirm no token, email, customer name or internal URL is visible even for one frame.
4. Confirm no generated frame could be mistaken for a real screen.
5. Keep `demo.json` and `recordings/` beside the export. The video is a build artifact.

## What this is not

No narration. OpenCode has no text-to-speech tool, so a demo is silent with captions,
or the opener carries its own generated audio. Do not add a voice track the pipeline
cannot reproduce.

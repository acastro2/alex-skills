# Evals: builder-demo

Deterministic workflow and planning checks for `builder-demo`. No live `generate_video` or `browse` calls run here.

## Safe-run rules

Run every `claude -p` eval with `--strict-mcp-config --tools "Skill,Read"`, each in its own process group, and check nothing stays running afterward. Put eval workspaces under `~/.agents/skill-workspace/alex-skills/builder-demo/`, never inside this repo.

## Cases (`builder-demo/evals/evals.json`)

| # | Name | What it tests |
| --- | --- | --- |
| 1 | `series-episode-plan` | Full Builder Tools Series episode plan: `bumper.mjs` intro + `#builder-tools` outro with paired `start`/`end`, `browse emulate` + `screenshot --output`, parallel 5s Omni clips, `demo.json` with no `dur` and `speed: 1`, QA frames (`1.0s`, `2.5s`, `4.5s`), and OpenCode `artifact_create` mobile delivery plus `bt artifact upload` |
| 2 | `no-external-tts-and-fix-drift` | Rejects 15s single-shot drift, Veo 3.1 Fast (bake-off label loss), and external TTS; routes to per-step 5s Gemini Omni 1.2 Flash clips pinned with real `start`/`end` screenshots and step-level re-generation from QA frames |
| 3 | `bumper-error-and-render-fix` | Solves the lone-`end` `generate_video` rejection using `bumper.mjs --kind outro`, explains `render.mjs` native audio preservation (`speed: 1`, omit `dur`) vs `speed > 1`, and cites `#5CA2F0` on `#0D0E0F` |

## Limits

These evals test planning, error recovery, and `demo.json` / CLI rules from the prompt alone. They do not verify live `generate_video` pixel fidelity, audio mixing, or trigger accuracy against unrelated skills.

## Results

Measured 2026-12-11 (`claude -p --model sonnet --strict-mcp-config --tools "Skill,Read"`, graded with deterministic code checks + `jev-1.14`, workspace `~/.agents/skill-workspace/alex-skills/builder-demo/iteration-1/`):

| Eval | `without_skill` | `pre_edit` (`8a820c5`) | `post_edit` |
| --- | --- | --- | --- |
| 1 `series-episode-plan` | 0/6 | 3/6 | **6/6** |
| 2 `no-external-tts-and-fix-drift` | 0/5 | 5/5 | **5/5** |
| 3 `bumper-error-and-render-fix` | 0/3 | 1/3 | **2/3** |
| **Total** | **0/14 (0%)** | **9/14 (64%)** | **13/14 (93%)** |

Notes:
- `without_skill` failed every case (invented `demo.json` schema in Eval 1; recommended screenshots + TTS voiceover in Eval 2; missed `bumper.mjs` and `render.mjs` in Eval 3).
- `pre_edit` missed `bumper.mjs`, the `1.0s`/`2.5s`/`4.5s` QA times, the iOS base64/`/tmp/` warnings, and the lone-`end` bumper fix.
- `post_edit` passed 13/14; the one miss (`eval-3` e3) asked for `#0D0E0F`/`#5CA2F0` when the prompt did not ask about brand colors.

# search evals

Behavior evals for the run plan in `references/exa-agent.md`: one `agent_run` with an exact date range and an output schema for a list build, a script instead of one run per row for a 400-row batch, an honest report of a short run, and one `agent_run` with the three known rows in `input.data` (no script).

## What is evaluated

- Code checks: how many `agent_run` json blocks the model writes (exact counts, from `evals.json`).
- Judgment checks: yes or no questions about the answer, graded by Jev. Some are inverted (the answer must not do something).

## Safe run

No Exa call is ever made. `agent_run` is not connected. The prompts never ask the model to call it: the model writes each call as a json block. `run_evals.py` still runs `claude -p` with `--strict-mcp-config` and `--tools Read`, one process group per run, killed on timeout. Each run gets an empty folder with the guide at `guide/exa-agent.md`, so the path does not tell the model which version it reads.

After a run, check nothing is left:

```bash
pgrep -fl "claude -p"   # must print nothing
```

## Commands

```bash
cd ~/.agents/skills/search/evals
W=~/.agents/skill-workspace/alex-skills/search/iteration-N
mkdir -p $W/skill-snapshot
git show HEAD:search/references/exa-agent.md > $W/skill-snapshot/old.md   # the committed guide before the edit
cp ../references/exa-agent.md $W/skill-snapshot/new.md

python3 -I run_evals.py --guide new=$W/skill-snapshot/new.md --guide old=$W/skill-snapshot/old.md --out $W --runs 2
python3 -I run_evals.py --guide new=$W/skill-snapshot/new.md --out $W --dry-run   # list the jobs, no claude call

python3 -I grade.py --selftest          # offline known answers; must print SELFTEST PASS
python3 -I grade.py prepare $W          # writes jev-request.json in each run folder
```

Then send them and grade:

```bash
python3 -I grade.py send $W             # pipes each request to `jev - --raw` unchanged; writes jev-response.json
python3 -I grade.py apply $W            # writes grading.json per run and a TOTAL line per guide
```

`send` needs the `jev` CLI on `PATH` (`~/.config/opencode/bin/install.sh` links it). Do not copy the requests into the `ask_jev` tool by hand: on 2026-11-23 two agents changed the state text while copying, so those answers graded different evidence. Script blocks and diagrams in an output become `[<lang> block omitted]` in the state; the questions judge only the prose and the `agent_run` calls.

Unsure verdicts (between 0.20 and 0.80) need a second look by hand or an LLM grader. A run with no `jev-response.json` is graded on its code checks only, with a warning.

## Results

| Iteration | Date | Model | New | Old |
| --- | --- | --- | --- | --- |
| 1 | 2026-11-23 | sonnet, 2 runs | Not graded. Eval 2 showed a bug: the first script rule made the model start one Agent run per row (400 runs, about USD 40, against about USD 2 batched). Rule fixed. | Not graded |
| 2 | 2026-11-23 | sonnet, 2 runs; eval 2 new re-run after the fix, the rest reused from iteration 1 | 38/38 | 35/38, 1 unsure: eval 2 never says where the script can run (both runs), and gives no cost gate (run 1, unsure 0.48). Evals 1, 3 and 4 tie. |

Iteration 1 call bounds were widened after reading the outputs: both guides split eval 1 into one run per country, and eval 3's follow-up the same way, which the guide allows. Claude cost about USD 2 for both iterations. Zero Exa calls.

## Routing evals

Whole-skill routing evals (`routing.json`) test `SKILL.md` and `references/` together across 12 prompts: Exa Decisions (`choice`, `noul`, `score`, unsure band, HIPAA rejection), Exa Agent, plain/filtered Exa Search, Context7 library docs, `web_fetch_exa` on a known URL, and no `deep` type in MCP.

### Safe run

No Exa or Context7 call is ever made. `run_routing.py` runs `claude -p` with `--strict-mcp-config` and `--tools Read`, in its own process group, killed on timeout. Each run copies the skill folder into a fresh temp dir at `guide/`, so the path never reveals `old` vs `new`.

After a run, check nothing is left:

```bash
pgrep -fl "claude -p"   # must print nothing
```

### Commands

```bash
cd ~/.agents/skills/search/evals
W=~/.agents/skill-workspace/alex-skills/search/iteration-N
mkdir -p $W/skill-snapshot/old/search $W/skill-snapshot/new/search
git archive HEAD:search | tar -x -C $W/skill-snapshot/old/search --exclude=evals
cp -R ../SKILL.md ../references $W/skill-snapshot/new/search/

python3 -I run_routing.py --skill new=$W/skill-snapshot/new/search --skill old=$W/skill-snapshot/old/search --out $W --runs 2
python3 -I run_routing.py --skill new=$W/skill-snapshot/new/search --skill old=$W/skill-snapshot/old/search --out $W --runs 2 --dry-run

python3 -I grade_routing.py --selftest    # offline fixtures; must print SELFTEST PASS
python3 -I grade_routing.py prepare $W    # writes jev-request.json in each run folder
python3 -I grade_routing.py send $W       # pipes each request to `jev - --raw`; writes jev-response.json
python3 -I grade_routing.py apply $W      # writes grading.json per run and prints TOTAL per label
```

### Results

| Iteration | Date | Model | Fixed | New | Old |
| --- | --- | --- | --- | --- | --- |
| 3 | 2026-12-11 | sonnet, 2 runs, evals 1-10 | - | 65/72 | 46/72 |
| 4 | 2026-12-11 | sonnet, 2 runs, evals 1-10 | 70/72 | 70/72 | 50/72 |
| 5 | 2026-12-11 | sonnet, 2 runs, evals 1 and 11 | 24/24 | 24/24 | 7/24 |
| x | 2026-12-11 | sonnet, 3 runs, eval 12 (X posts); new is `3883d20`, old is `82cb2ae` | - | 15/15 | 10/15 |

Versions: old is `f1adfa7` (before Decisions), new is `6ce2bc7` (PR #47), fixed is the review-fix commit (Decisions ahead of the Agent branch, current Agent effort and stop reasons, fetch limits). Snapshots: `~/.agents/skill-workspace/alex-skills/search/iteration-{3,4,5}/skill-snapshot/`.

Iteration 3 found two harness faults, not skill faults. A Claude Code Stop hook fired inside `claude -p` and hid the calls in eval 3 (0 calls): the runner now passes `--setting-sources project`. Eval 1 asked for a reported probability, which offline runs cannot produce: it now grades the threshold rule. Iteration 4 loosened that rule to 0.80-and-middle, because a `choice` question has no reject band; the outputs it failed stated the rule correctly. Eval 11 (one entity, with a source URL) was added for the review finding that the Agent citation bullet caught single-entity questions. Sonnet picked Decisions with both new and fixed, so the order fix shows no measured gain; it is kept because it removes the overlap and costs nothing. Eval 12 tells versions apart: the old skill sent `category: "tweet"` in 3 of 3 runs, which the live MCP rejects; the new one puts "X post (tweet)" in the query with `startPublishedDate`. Claude cost: USD 4.79, 3.86, 0.53. Zero Exa calls.

## skill-creator benchmark and viewer

`to_benchmark.py <iteration-dir> --out <dir>` converts routing runs to the `skill-creator/vendor/claude/references/schemas.md` shape (`eval_metadata.json`, `grading.json`, `timing.json`, `outputs/output.md`). Jev unsure counts as not passed. Then, from `skill-creator/vendor/claude`:

```bash
python3 -m scripts.aggregate_benchmark <dir> --skill-name search
python3 eval-viewer/generate_review.py <dir> --skill-name search --benchmark <dir>/benchmark.json --static <dir>/review.html
```

Vendor limits (do not edit vendor): `benchmark.md` and `delta` compare only the first two configs by name (fixed vs new), `metadata.runs_per_configuration` is always 3, and missing tokens show as 0.

Analyst pass (iteration 4): 23 of 37 assertions pass in every config, so they do not tell versions apart. All the difference comes from the Decisions cases (evals 1, 2, 9, 11). Fixed and new have zero variance across runs; old varies on evals 7 and 11. Time is the same (about 10.7 s mean). Next set needs cases where the review fixes matter (`company` with `excludeDomains`, `agent_run_status` polling).

## Trigger evals

`run_triggers.py` checks which skill Claude picks first for 20 queries (`trigger.json`: 10 should pick `search`, 10 near-misses for `jev`, `archeologist`, `m365`, `browser-control`, `coding`, `desk`, `reviewer`, `oreilly-answers`, or none). Each run gets a temp project with `search` plus copies of the 10 rival skills, `--setting-sources project`, `CLAUDE_CODE_DISABLE_BUNDLED_SKILLS=1`, and Skill and Read as the only tools. `--probe` must list exactly those 11 skills before a paid run.

```bash
python3 -I run_triggers.py --desc new=../SKILL.md --desc old=<snapshot>/SKILL.md --out $W --runs 3
```

| Run | Date | Model | New | Old |
| --- | --- | --- | --- | --- |
| trigger-1 | 2026-12-11 | sonnet, 3 runs | 19/20, precision 1.00, recall 0.90 | 18/20, precision 1.00, recall 0.80 |

- Q5 ("mailgun.com sells to businesses, give me a probability"): old picked `jev` 3/3, new picked `search` 2/3. The description change helps but does not fully separate `search` from `jev`.
- Q7 (AWS SDK v3 retry config): no skill in any run, both versions. Sonnet answers library docs from memory. Open gap.
- Cost not measured: the runner stops at the first skill call, before the cost line.

## Routing evals on Cursor models

`run_routing_opencode.py --model <provider/model#variant>` runs the routing evals through `opencode --standalone run` with a per-run `XDG_CONFIG_HOME`, no MCP servers, no skills, no AGENTS.md, and an `eval` agent that allows only `read`. Cursor's Agent API still declares its own built-in tools (Shell, Write, Task); OpenCode permissions deny them, and every call is logged in `tool_calls`. That deny was not proven with a forced call; Alex chose to run as is (2026-12-11).

| Run | Date | Model | Fixed | Old | Executed tool calls |
| --- | --- | --- | --- | --- | --- |
| cursor-hydrogen | 2026-12-11 | cursor/gemini-4-hydrogen#High, 2 runs, evals 1-11 | 81/82, 1 unsure | 48/82, 4 unsure | 89, all `read` |
| cursor-neon | 2026-12-11 | cursor/gemini-4-neon#Medium, 2 runs, evals 1-11 | 82/82 | 51/82, 2 unsure | 89, all `read` |

The old skill fails the same cases on both models as on Sonnet: no `decisions` (evals 1, 2, 11), `agent_run` for one entity (eval 2), and no HIPAA rule (eval 9). On evals 4 and 7 the old skill writes a `shell` `curl` call, because it said filters need REST; that is a written call in the answer, not an executed one. No run executed Shell, Write, or Task.

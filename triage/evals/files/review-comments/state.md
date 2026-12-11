# Review threads on Alex's PR 88 in example-org/bt-roster (snapshot, synthetic)

Head: 51ab0e2. All checks success. reviewDecision CHANGES_REQUESTED (by reviewer-r).

| Thread | id | Resolved | File:line | Author | Comment |
| --- | --- | --- | --- | --- | --- |
| T1 | PRRT_1 | no | roster/schedule.py:44 | reviewer-r | `end < start` is not checked; a shift that ends before it starts is accepted. Please reject it with a 422. |
| T2 | PRRT_2 | no | roster/schedule.py:71 | reviewer-r | Please rewrite this loop as a list comprehension. |
| T3 | PRRT_3 | no | roster/api.py:12 | reviewer-s | Why is the page size 200 here when the other list routes use 50? |
| T4 | PRRT_4 | no | roster/models.py:9 | reviewer-r | Should shifts move to their own table instead of a JSON column? That changes the migration plan. |
| T5 | PRRT_5 | yes | roster/api.py:30 | reviewer-s | typo in docstring (fixed in 51ab0e2) |

Facts: the loop at schedule.py:71 builds a list with an early `break` on the first overlap; a comprehension cannot break. The 200 page size matches the GUI calendar view, which loads a month of shifts in one call (comment in api.py:10 says so). The JSON column was chosen in ADR-20261120-shifts-in-json-column (Accepted, decided by Alex).

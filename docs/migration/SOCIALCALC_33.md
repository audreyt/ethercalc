# SocialCalc 3.3: storage compatibility gate

**Do not split traffic between the current 3.1 writer and a 3.3 writer.**
EtherCalc 0.20261227.0 pins the published `socialcalc@3.3.3` package.
Stop edits, disconnect old clients and back up the current snapshots,
command logs, ACLs and room metadata before upgrading. A D1 index export
does not contain the sheets. Rehearse on copies first. Switch all writers
together and require a reload before reopening edits.

Both engines write `version:1.5`. That line does not establish compatibility.
In 3.1, a new `validation`, `spillrows` or `pivotrows` field stops the sheet
parser. The loader logs the error but returns the partial sheet. An unrelated
edit can then replace the good snapshot with that partial sheet. An existing
`SORT` formula can produce new fields on recalculation even without a new
command. Ignoring unknown fields would silently remove workbook behavior.

## Rehearsal on disposable storage

1. Save ordinary data in 3.1. Include a formula, a named range, a column
   width, a font, and a sentinel value in a later row. Read, edit and save
   in both directions. Compare the cells, metadata, CSV and HTML.
2. On separate copies, add a number validation rule, a spilled `SORT`, or a
   pivot with a row header and a sum. Also start with `SORT` already stored
   by 3.1 and change an unrelated cell in 3.3. Check the cached values,
   header and child protection after reload.
3. Keep a byte copy of each complete snapshot and the log. Against a
   prospective rollback build, try a read and an edit outside the feature
   area. Either preserve the entire feature or refuse the operation without
   changing storage. Reopen in 3.3 and change a source value. Verify the
   sentinel, styles, formulas and derived outputs, not just the HTTP status.
4. Include sheet protection, print settings, filters, tables, conditional
   formatting and charts. Some fields can be silently dropped without
   raising a parse error. Repeat with a chunked snapshot and a stale tab.

In a local rehearsal an unmodified 3.1 writer accepted an unrelated
edit but lost a later cell in sheets with validation, spills, pivot
tables or unlocked cells. It also silently removed sheet protection.
Neither a successful status code nor a working ordinary sheet proves
that all the other sheets survived.

Before rollout, qualify a rollback build that can read the new format or
refuses incompatible rooms **before** any write. Drain stale writers and
require clients to reload. If a problem occurs before a safe rollback build
exists, stop writes, preserve snapshots and logs, and repair forward. A
pre-upgrade backup alone cannot restore edits made after the cutover.

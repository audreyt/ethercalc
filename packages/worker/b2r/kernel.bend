import Base

# SocialCalc numbers columns from 1. A missing leading letter is zero.
# The host checks the spelling; the same arithmetic serves saves and commands.
def column(prefix: Nat, letter: Nat) -> Nat:
  Nat.add(Nat.mul(prefix, 26n), Nat.sub(letter, 64n))

# Pack the two ASCII bytes of a SocialCalc column (A..ZZ). A leading
# zero means a single letter. SheetJS passes a zero-based index.
def pack(q: Nat, r: Nat) -> Nat:
  match q:
    case 0n:
      Nat.add(65n, r)
    case 1n+p:
      Nat.add(Nat.mul(Nat.add(65n, p), 256n), Nat.add(65n, r))

def letters(+index: Nat) -> Nat:
  pack(Nat.div(index, 26n), Nat.mod(index, 26n))

# Closed intervals include both endpoints even when selected backwards.
def span(+a: Nat, +b: Nat) -> Nat:
  Nat.add(1n, Nat.add(Nat.sub(a, b), Nat.sub(b, a)))

def rectangle(r1: Nat, c1: Nat, r2: Nat, c2: Nat) -> Nat:
  Nat.mul(span(r1, r2), span(c1, c2))

def tiled(a: Nat, b: Nat, c: Nat, d: Nat) -> Nat:
  Nat.max(span(a, b), span(c, d))

# Older rooms may already be too large. Replacing a save or resizing
# a sheet can keep the old size, but cannot increase it past the cap.
def fits(previous: Nat, proposed: Nat, cap: Nat) -> Bool:
  Nat.is_le(proposed, Nat.max(previous, cap))

# End of one half-open storage batch. Capping before advancing also
# makes the last partial batch end at exactly the length.
def batchEnd(start: Nat, total: Nat, limit: Nat) -> Nat:
  Nat.min(total, Nat.add(start, limit))

# Text imports. The host finds special bytes in bulk, and only passes
# delimiters, quotes and newlines. A tab is special only in TSV mode.
# The result is the event, not a character count:
#   0 content, 1 toggle quote, 2 escaped quote, 3 field, 4 row, 5 CRLF.
def choose(condition: Bool, yes: Nat, no: Nat) -> Nat:
  match condition:
    case True{}:
      yes
    case False{}:
      no

def delimiter(+quoted: Nat, +code: Nat, +next: Nat) -> Nat:
  choose(Nat.is_eq(code, 34n),
    choose(Bool.and(Nat.is_eq(quoted, 1n), Nat.is_eq(next, 34n)), 2n, 1n),
    choose(Nat.is_eq(quoted, 1n), 0n,
      choose(Nat.is_eq(code, 13n),
        choose(Nat.is_eq(next, 10n), 5n, 4n),
        choose(Nat.is_eq(code, 10n), 4n, 3n))))

# One event then moves the scanner. An escaped quote and CRLF take both of
# their bytes; every other event takes only the byte that was classified.
def consumed(+event: Nat) -> Nat:
  choose(Bool.or(Nat.is_eq(event, 2n), Nat.is_eq(event, 5n)), 2n, 1n)

def quotedAfter(+quoted: Nat, event: Nat) -> Nat:
  choose(Nat.is_eq(event, 1n), Nat.sub(1n, quoted), quoted)

# Columns in the current record. A new record starts with one.
def columnsAfter(+columns: Nat, +event: Nat) -> Nat:
  choose(Nat.is_eq(event, 3n), Nat.add(columns, 1n),
    choose(Nat.is_gt(event, 3n), 1n, columns))

# Bytes charged to the current field. An escaped quote is one byte of data.
def fieldAfter(size: Nat, event: Nat) -> Nat:
  choose(Nat.is_le(event, 2n), Nat.add(size, 1n), 0n)

def finalRow(size: Nat, quoted: Nat, +last: Nat) -> Bool:
  Bool.and(Nat.is_gt(size, 0n),
    Bool.or(Nat.is_eq(quoted, 1n),
      Bool.not(Bool.or(Nat.is_eq(last, 10n), Nat.is_eq(last, 13n)))))

# The import cost is the materialised rectangle, not the populated cells.
def gridFits(+rows: Nat, +cols: Nat, rowCap: Nat, colCap: Nat, areaCap: Nat) -> Bool:
  Bool.and(Bool.and(Nat.is_le(rows, rowCap), Nat.is_le(cols, colCap)),
    Nat.is_le(Nat.mul(rows, cols), areaCap))

# A paste always runs forward from the destination's first corner, even
# when either range was selected backwards. Its extent is never zero.
def pasteEnd(start: Nat, extent: Nat) -> Nat:
  Nat.sub(Nat.add(start, extent), 1n)

# Charge all of the work or none of it. Real work is at least one cell,
# so zero can only mean that the remaining budget refused it.
def admit(+work: Nat, remaining: Nat) -> Nat:
  choose(Nat.is_le(work, remaining), work, 0n)

def pasteCharge(rows: Nat, cols: Nat, remaining: Nat) -> Nat:
  admit(Nat.mul(rows, cols), remaining)

# Add work to a running total. One past the cap means refused, and that
# total stays refused: nothing charged later can bring it back under.
def charge(spent: Nat, work: Nat, cap: Nat) -> Nat:
  Nat.min(Nat.add(spent, work), Nat.add(cap, 1n))

# Whole-sheet work follows the largest size seen, not the current one.
# Shrinking the declared area leaves the stored cells in place.
def highWater(previous: Nat, size: Nat) -> Nat:
  Nat.max(previous, size)

# Reading an ODS file copies each repeated row. A row without cells still
# occupies a position, so blank repetition is never free.
def repeated(spent: Nat, rows: Nat, cols: Nat) -> Nat:
  Nat.add(spent, Nat.mul(rows, Nat.max(1n, cols)))

# Admit a whole workbook before replaying any sheet. Each count is a sum over
# all sheets; overlapping merges pay their full area each time. The first
# exhausted budget names the refusal:
#   0 accepted, 1 cells, 2 merged cells, 3 text, 4 grid positions.
def workbookRefusal(cells: Nat, merged: Nat, text: Nat, grid: Nat, +cellCap: Nat, textCap: Nat, gridCap: Nat) -> Nat:
  choose(Nat.is_le(cells, cellCap),
    choose(Nat.is_le(merged, cellCap),
      choose(Nat.is_le(text, textCap),
        choose(Nat.is_le(grid, gridCap), 0n, 4n), 3n), 2n), 1n)

# Room wipe mode for RoomDO.#deleteAllAndUnindex:
#   accessKind: 0 absent, 1 public, 2 private, 3+ other/malformed
#   hasAcl:     0 absent, 1+ present
#   hasParent:  0 absent, 1+ present
# Returns 0 to permit storage.deleteAll() (unparented public room with no ACL),
# or 1 to require crash-safe tombstone-preserving deletion (NEVER deleteAll()).
def roomWipeMode(accessKind: Nat, hasAcl: Nat, hasParent: Nat) -> Nat:
  choose(
    Bool.and(Nat.is_le(accessKind, 1n),
      Bool.and(Nat.is_eq(hasAcl, 0n), Nat.is_eq(hasParent, 0n))),
    0n,
    1n)

# Per-key wipe deletion rule:
#   wipeMode: 0 public (deleteAll), 1+ protected tombstone-preserving wipe
#   keyKind:  0 data key (snapshot, chunks, log, audit, chat, ecell, other)
#             1 tombstone metadata (meta:access, meta:acl, meta:parent,
#               meta:next_child_index, meta:group)
#             2 meta:updated_at (kept stale until wipe finishes so crash retries)
# Returns 1 iff this key may be deleted during the wipe scan.
def wipeDeletesKey(wipeMode: Nat, keyKind: Nat) -> Nat:
  choose(Nat.is_eq(wipeMode, 0n), 1n,
    choose(Nat.is_eq(keyKind, 0n), 1n, 0n))

# Image-destination request gate (ANT-2026-5S7H8BK6):
#   isImageDest: 0 other Sec-Fetch-Dest, 1+ Sec-Fetch-Dest == "image"
#   assetOk:     0 missing/error asset, 1+ 2xx static asset
#   isImageMime: 0 non-image Content-Type, 1+ Content-Type starts with "image/"
# Returns 0 pass-through, 1 serve static image asset, 2 deny (403 Forbidden).
def imageRequestAction(isImageDest: Nat, assetOk: Nat, isImageMime: Nat) -> Nat:
  choose(Nat.is_eq(isImageDest, 0n), 0n,
    choose(Bool.and(Nat.is_ge(assetOk, 1n), Nat.is_ge(isImageMime, 1n)), 1n, 2n))

# Template copy formula-sanitization gate (ANT-2026-YTCUADOW):
#   sourceIsPrivate: 0 public/unknown source room, 1+ private source room
#   targetIsPrivate: 0 public destination, 1+ private destination
# Returns 1 when an untrusted public/unknown template is copied to a private
# room (must flatten vtf/vtc formulas and drop names/condfmt), 0 otherwise.
def privateCopySanitizeMode(sourceIsPrivate: Nat, targetIsPrivate: Nat) -> Nat:
  choose(Bool.and(Nat.is_eq(sourceIsPrivate, 0n), Nat.is_ge(targetIsPrivate, 1n)), 1n, 0n)

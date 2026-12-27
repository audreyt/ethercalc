import Base
import ./kernel.bend as K

# Proof-only folds. The Worker passes scalars, never lists, across the ABI.
def total(works: List<&2, Nat>) -> Nat:
  match works:
    case Nil{}:
      0n
    case w <> rest:
      Nat.add(w, total(rest))

def chargeAll(works: List<&2, Nat>, spent: Nat, +cap: Nat) -> Nat:
  match works:
    case Nil{}:
      K.charge(spent, 0n, cap)
    case w <> rest:
      chargeAll(rest, K.charge(spent, w, cap), cap)

# The high-water mark changes on every command. Only a whole-sheet
# operation pays for it. Count names before taking the maximum, as in
# advanceBudget. Sizes remain unbounded here; charge saturates the total.
type CommandCost is Data:
  Step{names: Nat, area: Nat, whole: Bool}

def sheetCosts(commands: List<&2, CommandCost>, size: Nat) -> List<&2, Nat>:
  match commands:
    case Nil{}:
      Nil{}
    case Con{Step{names, area, whole}, rest}:
      +peak = K.highWater(Nat.add(size, names), area)
      K.choose(whole, peak, 0n) <> sheetCosts(rest, peak)

def cellsInRow(cols: Nat) -> Nat:
  match cols:
    case 0n:
      0n
    case 1n+p:
      1n+cellsInRow(p)

def cellsVisited(rows: Nat, +cols: Nat) -> Nat:
  match rows:
    case 0n:
      0n
    case 1n+p:
      Nat.add(cellsInRow(cols), cellsVisited(p, cols))

# A run with no cells still occupies one position per row. Padded grid
# extent and expanded text have their own, independent import limits.
type Run is Data:
  Rows{copies: Nat, width: Nat}

def chargeRuns(runs: List<&2, Run>, spent: Nat) -> Nat:
  match runs:
    case Nil{}:
      spent
    case Con{Rows{n, width}, rest}:
      chargeRuns(rest, K.repeated(spent, n, width))

def expanded(runs: List<&2, Run>) -> Nat:
  match runs:
    case Nil{}:
      0n
    case Con{Rows{n, width}, rest}:
      Nat.add(cellsVisited(n, Nat.max(1n, width)), expanded(rest))

# Consecutive events classified while inside quotes, not a parser: the
# caller determines where the quoted run ends and supplies each lookahead.
type QuotedInput is Data:
  Lookahead{code: Nat, next: Nat}

def quotedRun(codes: List<&2, QuotedInput>, columns: Nat) -> Nat:
  match codes:
    case Nil{}:
      columns
    case Con{Lookahead{c, next}, rest}:
      quotedRun(rest, K.columnsAfter(columns, K.delimiter(1n, c, next)))

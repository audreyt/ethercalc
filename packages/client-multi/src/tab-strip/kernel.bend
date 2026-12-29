import Base

# What the tab strip does with one row of the table of contents. A blank or
# foreign row costs nothing: deleting a sheet leaves its row behind, blank.
type RowStep is Data:
  RsSkip{}
  RsReplace{}
  RsAppend{}

def choose_step(cond: Bool, yes: RowStep, no: RowStep) -> RowStep:
  match cond:
    case True{}: yes
    case False{}: no

# valid: the row links a sheet of this workbook; known: that sheet has a tab.
def row_step(valid: Bool, known: Bool, shown: Nat, cap: Nat) -> RowStep:
  match valid:
    case False{}: RsSkip{}
    case True{}:
      match known:
        case True{}: RsReplace{}
        case False{}: choose_step(Nat.is_lt(shown, cap), RsAppend{}, RsSkip{})

# The tab to show: the selected sheet's wherever it is now, or the one in its
# old place once it is gone. `selected` marks the selected sheet in each entry.
def tab_of(selected: List<&2, Bool>) -> Nat:
  match selected:
    case Nil{}: 0n
    case Con{True{}, rest}: 0n
    case Con{False{}, rest}: 1n+tab_of(rest)

def listed(selected: List<&2, Bool>) -> Bool:
  match selected:
    case Nil{}: False{}
    case Con{True{}, rest}: True{}
    case Con{False{}, rest}: listed(rest)

def size(selected: List<&2, Bool>) -> Nat:
  match selected:
    case Nil{}: 0n
    case Con{hit, rest}: 1n+size(rest)

def choose_nat(cond: Bool, yes: Nat, no: Nat) -> Nat:
  match cond:
    case True{}: yes
    case False{}: no

def selected_tab(+selected: List<&2, Bool>, old: Nat) -> Nat:
  choose_nat(listed(selected), tab_of(selected), Nat.min(old, Nat.sub(size(selected), 1n)))

# For the laws: entry `at`, and the tabs shown after a run of rows.
def is_selected(at: Nat, selected: List<&2, Bool>) -> Bool:
  match at selected:
    case _ Nil{}: False{}
    case 0n Con{hit, rest}: hit
    case 1n+p Con{hit, rest}: is_selected(p, rest)

def shown_after(step: RowStep, shown: Nat) -> Nat:
  match step:
    case RsSkip{}: shown
    case RsReplace{}: shown
    case RsAppend{}: 1n+shown

type TocRow is Data:
  Row{valid: Bool, known: Bool}

def tabs(rows: List<&2, TocRow>, +shown: Nat, +cap: Nat) -> Nat:
  match rows:
    case Nil{}: shown
    case Con{Row{valid, known}, rest}: tabs(rest, shown_after(row_step(valid, known, shown, cap), shown), cap)

# For the cases, which pass numbers: bit i of `bits` is entry i.
def flags(length: Nat, +bits: Nat) -> List<&2, Bool>:
  match length:
    case 0n: Nil{}
    case 1n+p: Con{Nat.is_eq(Nat.mod(bits, 2n), 1n), flags(p, Nat.div(bits, 2n))}

def enc_step(step: RowStep) -> Nat:
  match step:
    case RsSkip{}: 0n
    case RsReplace{}: 1n
    case RsAppend{}: 2n

def probe_row_step(valid: Bool, known: Bool, shown: Nat, cap: Nat) -> Nat:
  enc_step(row_step(valid, known, shown, cap))

def probe_selected_tab(length: Nat, bits: Nat, old: Nat) -> Nat:
  selected_tab(flags(length, bits), old)

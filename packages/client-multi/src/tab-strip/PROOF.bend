import Base
import ./kernel.bend as K
import ./LAWS.bend as L

# For refuting `False == True`: the claim if b holds, otherwise nothing to show.
def Claim(b: Bool, A: Type) -> Type:
  match b:
    case True{}: A
    case False{}: Unit

def L.blank_row_costs_nothing(known, shown, cap): {==}
def L.known_sheet_is_updated(shown, cap): {==}

def lt_add(a: Nat, +b: Nat) -> {Nat.is_lt(a, Nat.add(a, 1n+b)) == True{} : Bool}:
  match a:
    case 0n: {==}
    case 1n+p: lt_add(p, b)

def L.new_sheet_gets_a_free_place(shown, spare):
  %Equal.sym(Bool, Nat.is_lt(shown, Nat.add(shown, 1n+spare)), True{}, lt_add(shown, spare)) : {K.choose_step(_, K.RsAppend{}, K.RsSkip{}) == K.RsAppend{} : K.RowStep}
  {==}

def not_lt(a: Nat, +b: Nat) -> {Nat.is_lt(Nat.add(a, b), a) == False{} : Bool}:
  match a:
    case 0n:
      match b:
        case 0n: {==}
        case 1n+q: {==}
    case 1n+p: not_lt(p, b)

def L.full_strip_takes_no_new_sheet(cap, over):
  %Equal.sym(Bool, Nat.is_lt(Nat.add(cap, over), cap), False{}, not_lt(cap, over)) : {K.choose_step(_, K.RsAppend{}, K.RsSkip{}) == K.RsSkip{} : K.RowStep}
  {==}

def lt_is_le(+a: Nat, +b: Nat, h: {Nat.is_lt(a, b) == True{} : Bool}) -> {Nat.is_le(1n+a, b) == True{} : Bool}:
  match a b:
    case 0n 0n:
      %h : Claim(_, {Nat.is_le(1n, 0n) == True{} : Bool})
      Unit{}
    case 0n 1n+q:
      match q:
        case 0n: {==}
        case 1n+r: {==}
    case 1n+p 0n:
      %h : Claim(_, {Nat.is_le(2n+p, 0n) == True{} : Bool})
      Unit{}
    case 1n+p 1n+q: lt_is_le(p, q, h)

# One row never takes the strip past the cap.
def append_fits(room: Bool, +shown: Nat, +cap: Nat, h: {Nat.is_le(shown, cap) == True{} : Bool}, e: {Nat.is_lt(shown, cap) == room : Bool}) -> {Nat.is_le(K.shown_after(K.choose_step(room, K.RsAppend{}, K.RsSkip{}), shown), cap) == True{} : Bool}:
  match room:
    case True{}: lt_is_le(shown, cap, e)
    case False{}: h

def row_fits(valid: Bool, known: Bool, +shown: Nat, +cap: Nat, h: {Nat.is_le(shown, cap) == True{} : Bool}) -> {Nat.is_le(K.shown_after(K.row_step(valid, known, shown, cap), shown), cap) == True{} : Bool}:
  match valid:
    case False{}: h
    case True{}:
      match known:
        case True{}: h
        case False{}: append_fits(Nat.is_lt(shown, cap), shown, cap, h, {==})

def L.tabs_never_exceed_the_cap(rows, shown, cap, h):
  match rows:
    case Nil{}: h
    case Con{K.Row{valid, known}, rest}:
      L.tabs_never_exceed_the_cap(rest, K.shown_after(K.row_step(valid, known, shown, cap), shown), cap, row_fits(valid, known, shown, cap, h))

def L.selection_follows_the_sheet(selected, h):
  match selected:
    case Nil{}: h
    case Con{True{}, rest}: {==}
    case Con{False{}, rest}: L.selection_follows_the_sheet(rest, h)

def L.listed_sheet_is_shown(selected, old, h):
  %Equal.sym(Bool, K.listed(selected), True{}, h) : {K.choose_nat(_, K.tab_of(selected), Nat.min(old, Nat.sub(K.size(selected), 1n))) == K.tab_of(selected) : Nat}
  {==}

def sub_none(a: Nat) -> {Nat.sub(a, 0n) == a : Nat}:
  match a:
    case 0n: {==}
    case 1n+p: {==}

def min_of(+b: Nat, +a: Nat, h: {Nat.is_lt(a, 1n+b) == True{} : Bool}) -> {Nat.min(a, b) == a : Nat}:
  match b:
    case 0n:
      match a:
        case 0n: {==}
        case 1n+p:
          match p:
            case 0n:
              %h : Claim(_, {Nat.min(1n, 0n) == 1n : Nat})
              Unit{}
            case 1n+r:
              %h : Claim(_, {Nat.min(2n+r, 0n) == 2n+r : Nat})
              Unit{}
    case 1n+q:
      match a:
        case 0n: {==}
        case 1n+p:
          %Equal.sym(Nat, Nat.min(p, q), p, min_of(q, p, h)) : {1n+_ == 1n+p : Nat}
          {==}

def in_range(+n: Nat, +old: Nat, h: {Nat.is_lt(old, n) == True{} : Bool}) -> {Nat.min(old, Nat.sub(n, 1n)) == old : Nat}:
  match n:
    case 0n:
      match old:
        case 0n:
          %h : Claim(_, {Nat.min(0n, 0n) == 0n : Nat})
          Unit{}
        case 1n+p:
          %h : Claim(_, {Nat.min(1n+p, 0n) == 1n+p : Nat})
          Unit{}
    case 1n+m:
      %Equal.sym(Nat, Nat.sub(m, 0n), m, sub_none(m)) : {Nat.min(old, _) == old : Nat}
      min_of(m, old, h)

def L.missing_sheet_leaves_its_place(selected, old, h, p):
  %Equal.sym(Bool, K.listed(selected), False{}, h) : {K.choose_nat(_, K.tab_of(selected), Nat.min(old, Nat.sub(K.size(selected), 1n))) == old : Nat}
  in_range(K.size(selected), old, p)

def L.shown_tab_exists(selected, h):
  match selected:
    case Nil{}: h
    case Con{True{}, rest}: {==}
    case Con{False{}, rest}: L.shown_tab_exists(rest, h)

def min_past(+n: Nat, +over: Nat) -> {Nat.min(1n+Nat.add(n, over), n) == n : Nat}:
  match n:
    case 0n: {==}
    case 1n+m:
      %Equal.sym(Nat, Nat.min(1n+Nat.add(m, over), m), m, min_past(m, over)) : {1n+_ == 1n+m : Nat}
      {==}

def past_end(+n: Nat, +over: Nat) -> {Nat.min(Nat.add(n, over), Nat.sub(n, 1n)) == Nat.sub(n, 1n) : Nat}:
  match n:
    case 0n:
      match over:
        case 0n: {==}
        case 1n+r: {==}
    case 1n+m:
      %Equal.sym(Nat, Nat.sub(m, 0n), m, sub_none(m)) : {Nat.min(1n+Nat.add(m, over), _) == _ : Nat}
      min_past(m, over)

def L.place_past_the_end_is_the_last_tab(selected, over, h):
  %Equal.sym(Bool, K.listed(selected), False{}, h) : {K.choose_nat(_, K.tab_of(selected), Nat.min(Nat.add(K.size(selected), over), Nat.sub(K.size(selected), 1n))) == Nat.sub(K.size(selected), 1n) : Nat}
  past_end(K.size(selected), over)

def L.selected_first_tab_is_shown(rest): {==}
def L.tab_added_in_front_moves_it_by_one(rest): {==}
def L.sheet_moved_to_the_front_is_shown_there(next, rest, old): {==}
def L.next_sheet_takes_the_place_of_a_deleted_one(): {==}

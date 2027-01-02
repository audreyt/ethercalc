import Base
import ./kernel.bend as K

law blank_row_costs_nothing:
  for +known: Bool
  for +shown: Nat
  for +cap: Nat
  {K.row_step(False{}, known, shown, cap) == K.RsSkip{} : K.RowStep}

# The last row for a sheet counts, also when the strip is full.
law known_sheet_is_updated:
  for +shown: Nat
  for +cap: Nat
  {K.row_step(True{}, True{}, shown, cap) == K.RsReplace{} : K.RowStep}

law new_sheet_gets_a_free_place:
  for +shown: Nat
  for +spare: Nat
  {K.row_step(True{}, False{}, shown, Nat.add(shown, 1n+spare)) == K.RsAppend{} : K.RowStep}

law full_strip_takes_no_new_sheet:
  for +cap: Nat
  for +over: Nat
  {K.row_step(True{}, False{}, Nat.add(cap, over), cap) == K.RsSkip{} : K.RowStep}

law tabs_never_exceed_the_cap:
  for +rows: List<&2, K.TocRow>
  for +shown: Nat
  for +cap: Nat
  for h: {Nat.is_le(shown, cap) == True{} : Bool}
  {Nat.is_le(K.tabs(rows, shown, cap), cap) == True{} : Bool}

# However the rows moved, the tab shown is the selected sheet's.
law selection_follows_the_sheet:
  for +selected: List<&2, Bool>
  for h: {K.listed(selected) == True{} : Bool}
  {K.is_selected(K.tab_of(selected), selected) == True{} : Bool}

law listed_sheet_is_shown:
  for +selected: List<&2, Bool>
  for +old: Nat
  for h: {K.listed(selected) == True{} : Bool}
  {K.selected_tab(selected, old) == K.tab_of(selected) : Nat}

law missing_sheet_leaves_its_place:
  for +selected: List<&2, Bool>
  for +old: Nat
  for h: {K.listed(selected) == False{} : Bool}
  for p: {Nat.is_lt(old, K.size(selected)) == True{} : Bool}
  {K.selected_tab(selected, old) == old : Nat}

law shown_tab_exists:
  for +selected: List<&2, Bool>
  for h: {K.listed(selected) == True{} : Bool}
  {Nat.is_lt(K.tab_of(selected), K.size(selected)) == True{} : Bool}

law place_past_the_end_is_the_last_tab:
  for +selected: List<&2, Bool>
  for +over: Nat
  for h: {K.listed(selected) == False{} : Bool}
  {K.selected_tab(selected, Nat.add(K.size(selected), over)) == Nat.sub(K.size(selected), 1n) : Nat}

# The same in single steps, where the prover can also refute a wrong kernel.
law selected_first_tab_is_shown:
  for +rest: List<&2, Bool>
  {K.tab_of(Con{True{}, rest}) == 0n : Nat}

law tab_added_in_front_moves_it_by_one:
  for +rest: List<&2, Bool>
  {K.tab_of(Con{False{}, rest}) == Nat.add(1n, K.tab_of(rest)) : Nat}

law sheet_moved_to_the_front_is_shown_there:
  for +next: Bool
  for +rest: List<&2, Bool>
  for +old: Nat
  {K.selected_tab(Con{True{}, Con{next, rest}}, Nat.add(1n, old)) == 0n : Nat}

law next_sheet_takes_the_place_of_a_deleted_one:
  {K.selected_tab(Con{False{}, Con{False{}, Nil{}}}, 1n) == 1n : Nat}

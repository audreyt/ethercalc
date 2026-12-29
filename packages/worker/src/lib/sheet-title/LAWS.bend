import Base
import ./kernel.bend as K

# Never a title that another sheet has.
law pick_is_free:
  for +taken: List<&2, Bool>
  {K.is_taken(K.first_free(taken), taken) == False{} : Bool}

# Nothing earlier is passed over, so a free title is kept as it is.
law pick_is_first:
  for +taken: List<&2, Bool>
  for +at: Nat
  for h: {Nat.is_lt(at, K.first_free(taken)) == True{} : Bool}
  {K.is_taken(at, taken) == True{} : Bool}

law free_title_is_kept:
  for +rest: List<&2, Bool>
  {K.first_free(Con{False{}, rest}) == 0n : Nat}

# With more entries than titles in the way, the pick is one of the entries.
law one_spare_is_enough:
  for +taken: List<&2, Bool>
  for h: {Nat.is_lt(K.hits(taken), K.size(taken)) == True{} : Bool}
  {Nat.is_lt(K.first_free(taken), K.size(taken)) == True{} : Bool}

# The same in one step, where the prover can also refute a wrong kernel.
law title_in_use_moves_on_by_one:
  for +rest: List<&2, Bool>
  {K.first_free(Con{True{}, rest}) == Nat.add(1n, K.first_free(rest)) : Nat}

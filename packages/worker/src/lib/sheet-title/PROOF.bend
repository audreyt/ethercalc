import Base
import ./kernel.bend as K
import ./LAWS.bend as L

def L.pick_is_free(taken):
  match taken:
    case Nil{}: {==}
    case Con{True{}, rest}: L.pick_is_free(rest)
    case Con{False{}, rest}: {==}

# For refuting `False == True`: the claim if b holds, otherwise nothing to show.
def Claim(b: Bool, A: Type) -> Type:
  match b:
    case True{}: A
    case False{}: Unit

def L.pick_is_first(taken, at, h):
  match taken at:
    case Nil{} 0n:
      %h : Claim(_, {K.is_taken(0n, Nil{}) == True{} : Bool})
      Unit{}
    case Nil{} 1n+p:
      %h : Claim(_, {K.is_taken(1n+p, Nil{}) == True{} : Bool})
      Unit{}
    case Con{True{}, rest} 0n: {==}
    case Con{True{}, rest} 1n+p: L.pick_is_first(rest, p, h)
    case Con{False{}, rest} 0n:
      %h : Claim(_, {K.is_taken(0n, Con{False{}, rest}) == True{} : Bool})
      Unit{}
    case Con{False{}, rest} 1n+p:
      %h : Claim(_, {K.is_taken(1n+p, Con{False{}, rest}) == True{} : Bool})
      Unit{}

def L.free_title_is_kept(rest): {==}

def L.one_spare_is_enough(taken, h):
  match taken:
    case Nil{}: h
    case Con{True{}, rest}: L.one_spare_is_enough(rest, h)
    case Con{False{}, rest}: {==}

def L.title_in_use_moves_on_by_one(rest): {==}

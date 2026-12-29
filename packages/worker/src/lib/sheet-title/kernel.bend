import Base

# A new sheet may take its own title, else `<title>_<n>` with n = its number or
# the next ones up. `taken` tells, in that order, which of these a sheet has.
def first_free(taken: List<&2, Bool>) -> Nat:
  match taken:
    case Nil{}: 0n
    case Con{True{}, rest}: 1n+first_free(rest)
    case Con{False{}, rest}: 0n

# For the laws: entry `at`, the length, and how many entries are taken.
def is_taken(at: Nat, taken: List<&2, Bool>) -> Bool:
  match at taken:
    case _ Nil{}: False{}
    case 0n Con{hit, rest}: hit
    case 1n+p Con{hit, rest}: is_taken(p, rest)

def size(taken: List<&2, Bool>) -> Nat:
  match taken:
    case Nil{}: 0n
    case Con{hit, rest}: 1n+size(rest)

def hits(taken: List<&2, Bool>) -> Nat:
  match taken:
    case Nil{}: 0n
    case Con{True{}, rest}: 1n+hits(rest)
    case Con{False{}, rest}: hits(rest)

# For the cases, which pass numbers: bit i of `bits` is entry i.
def flags(length: Nat, +bits: Nat) -> List<&2, Bool>:
  match length:
    case 0n: Nil{}
    case 1n+p: Con{Nat.is_eq(Nat.mod(bits, 2n), 1n), flags(p, Nat.div(bits, 2n))}

def probe_first_free(length: Nat, bits: Nat) -> Nat:
  first_free(flags(length, bits))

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

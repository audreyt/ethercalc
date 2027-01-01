import Base

# CLI bind, port, warning, and room-index default policy for bin/ethercalc.
# Compiled with `bend kernel.bend -o kernel.mjs` and verified with b2r-0.5.0.

def choose(condition: Bool, yes: Nat, no: Nat) -> Nat:
  match condition:
    case True{}:
      yes
    case False{}:
      no

# Precedence for listening host and port:
#   2 = explicit CLI flag (always wins when present, including --port 0)
#   1 = inherited environment variable (non-empty ETHERCALC_HOST / ETHERCALC_PORT)
#   0 = built-in default (0.0.0.0 / 8000)
def bindSource(hasFlag: Nat, hasEnv: Nat) -> Nat:
  choose(Nat.is_ge(hasFlag, 1n), 2n,
    choose(Nat.is_ge(hasEnv, 1n), 1n, 0n))

# Valid TCP port range: 0..65535 (0 asks the OS for an ephemeral port).
def portValid(port: Nat) -> Nat:
  choose(Nat.is_le(port, 65535n), 1n, 0n)

# Warn when starting without ETHERCALC_KEY on a non-loopback address.
def shouldWarnKeyless(hasKey: Nat, isLoopback: Nat) -> Nat:
  choose(Bool.and(Nat.is_eq(hasKey, 0n), Nat.is_eq(isLoopback, 0n)), 1n, 0n)

# Under standalone workerd, close the cross-room index by default unless the
# operator already configured ETHERCALC_DISABLE_ROOM_INDEX or ETHERCALC_CORS / --cors.
def roomIndexDefault(hasDisableEnv: Nat, hasCors: Nat) -> Nat:
  choose(Bool.and(Nat.is_eq(hasDisableEnv, 0n), Nat.is_eq(hasCors, 0n)), 1n, 0n)

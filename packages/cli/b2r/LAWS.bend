import Base
import ./kernel.bend as K

# Explicit CLI flags always override inherited environment variables and defaults.
law flag_overrides_env:
  for +hasFlag: Nat
  for +hasEnv: Nat
  for hf: {Nat.is_ge(hasFlag, 1n) == True{} : Bool}
  {K.bindSource(hasFlag, hasEnv) == 2n : Nat}

# Inherited ETHERCALC_HOST / ETHERCALC_PORT must take effect when the flag is absent.
# Directly refutes the old ANT-2026-3ZZ63ODR bug that widened loopback binds to 0.0.0.0.
law env_overrides_default:
  for +hasEnv: Nat
  for he: {Nat.is_ge(hasEnv, 1n) == True{} : Bool}
  {K.bindSource(0n, hasEnv) == 1n : Nat}

# Built-in default is used only when both flag and env var are absent.
law absent_uses_default:
  {K.bindSource(0n, 0n) == 0n : Nat}

# TCP ports 0..65535 are accepted; anything above 65535 is rejected.
law port_within_u16_valid:
  for +port: Nat
  for h: {Nat.is_le(port, 65535n) == True{} : Bool}
  {K.portValid(port) == 1n : Nat}

law port_above_u16_rejected:
  for +port: Nat
  for h: {Nat.is_ge(port, 65536n) == True{} : Bool}
  {K.portValid(port) == 0n : Nat}

# Keyless warning fires iff neither key nor loopback bind is active.
law keyless_public_warns:
  {K.shouldWarnKeyless(0n, 0n) == 1n : Nat}

law keyed_never_warns:
  for +hasKey: Nat
  for +isLoopback: Nat
  for hk: {Nat.is_ge(hasKey, 1n) == True{} : Bool}
  {K.shouldWarnKeyless(hasKey, isLoopback) == 0n : Nat}

law loopback_never_warns:
  for +hasKey: Nat
  for +isLoopback: Nat
  for hl: {Nat.is_ge(isLoopback, 1n) == True{} : Bool}
  {K.shouldWarnKeyless(hasKey, isLoopback) == 0n : Nat}

# Room index defaults closed unless explicitly configured by the operator.
law room_index_closed_by_default:
  {K.roomIndexDefault(0n, 0n) == 1n : Nat}

law room_index_respects_disable_env:
  for +hasDisableEnv: Nat
  for +hasCors: Nat
  for hd: {Nat.is_ge(hasDisableEnv, 1n) == True{} : Bool}
  {K.roomIndexDefault(hasDisableEnv, hasCors) == 0n : Nat}

law room_index_respects_cors:
  for +hasDisableEnv: Nat
  for +hasCors: Nat
  for hc: {Nat.is_ge(hasCors, 1n) == True{} : Bool}
  {K.roomIndexDefault(hasDisableEnv, hasCors) == 0n : Nat}

import Base

# A resolved CONCAT operand, before any host conversion to text.
type Action is Data:
  Expand{}
  Reject{}
  Skip{}
  Append{}

def scalar_action(ignored: Bool) -> Action:
  match ignored:
    case True{}: Skip{}
    case False{}: Append{}

def concat_action(array: Bool, lambda: Bool, blank: Bool, error: Bool) -> Action:
  match array:
    case True{}: Expand{}
    case False{}:
      match lambda:
        case True{}: Reject{}
        case False{}: scalar_action(Bool.or(blank, error))

def encode(action: Action) -> Nat:
  match action:
    case Expand{}: 0n
    case Reject{}: 1n
    case Skip{}: 2n
    case Append{}: 3n

def probe_action(array: Bool, lambda: Bool, blank: Bool, error: Bool) -> Nat:
  encode(concat_action(array, lambda, blank, error))

import Base

type IntFlagVerdict is Data:
  IfvAccept{}
  IfvMissing{}
  IfvEmpty{}
  IfvBadFormat{}
  IfvUnsafeInt{}

type DigitOrd is Data:
  DoLess{}
  DoEqual{}
  DoGreater{}

type SigLenClass is Data:
  SlShort{}
  SlSixteen{}
  SlTooLong{}

def choose_bool(cond: Bool, yes: Bool, no: Bool) -> Bool:
  match cond:
    case True{}: yes
    case False{}: no

def choose_nat(cond: Bool, yes: Nat, no: Nat) -> Nat:
  match cond:
    case True{}: yes
    case False{}: no

def choose_ord(cond: Bool, yes: DigitOrd, no: DigitOrd) -> DigitOrd:
  match cond:
    case True{}: yes
    case False{}: no

def choose_len(cond: Bool, yes: SigLenClass, no: SigLenClass) -> SigLenClass:
  match cond:
    case True{}: yes
    case False{}: no

def choose_verdict(cond: Bool, yes: IntFlagVerdict, no: IntFlagVerdict) -> IntFlagVerdict:
  match cond:
    case True{}: yes
    case False{}: no

def is_ascii_space(+c: Nat) -> Bool:
  choose_bool(Nat.is_eq(c, 32n), True{},
    choose_bool(Nat.is_eq(c, 9n), True{},
      choose_bool(Nat.is_eq(c, 10n), True{},
        choose_bool(Nat.is_eq(c, 13n), True{},
          choose_bool(Nat.is_eq(c, 11n), True{},
            Nat.is_eq(c, 12n))))))

def is_ascii_digit(+c: Nat) -> Bool:
  choose_bool(Nat.is_le(48n, c), Nat.is_le(c, 57n), False{})

def max_safe_digit(+pos: Nat) -> Nat:
  choose_nat(Nat.is_eq(pos, 0n), 9n,
    choose_nat(Nat.is_eq(pos, 1n), 0n,
      choose_nat(Nat.is_eq(pos, 2n), 0n,
        choose_nat(Nat.is_eq(pos, 3n), 7n,
          choose_nat(Nat.is_eq(pos, 4n), 1n,
            choose_nat(Nat.is_eq(pos, 5n), 9n,
              choose_nat(Nat.is_eq(pos, 6n), 9n,
                choose_nat(Nat.is_eq(pos, 7n), 2n,
                  choose_nat(Nat.is_eq(pos, 8n), 5n,
                    choose_nat(Nat.is_eq(pos, 9n), 4n,
                      choose_nat(Nat.is_eq(pos, 10n), 7n,
                        choose_nat(Nat.is_eq(pos, 11n), 4n,
                          choose_nat(Nat.is_eq(pos, 12n), 0n,
                            choose_nat(Nat.is_eq(pos, 13n), 9n,
                              choose_nat(Nat.is_eq(pos, 14n), 9n,
                                choose_nat(Nat.is_eq(pos, 15n), 1n, 0n))))))))))))))))

def classify_sig_len(+sig_len: Nat) -> SigLenClass:
  choose_len(Nat.is_lt(sig_len, 16n), SlShort{},
    choose_len(Nat.is_eq(sig_len, 16n), SlSixteen{}, SlTooLong{}))

def step_ord(prev: DigitOrd, +digit: Nat, +limit: Nat) -> DigitOrd:
  match prev:
    case DoLess{}: DoLess{}
    case DoGreater{}: DoGreater{}
    case DoEqual{}:
      choose_ord(Nat.is_lt(digit, limit), DoLess{},
        choose_ord(Nat.is_eq(digit, limit), DoEqual{}, DoGreater{}))

def step_safe_digit(prev: DigitOrd, pos: Nat, digit: Nat) -> DigitOrd:
  step_ord(prev, digit, max_safe_digit(pos))

def within_safe_int(len_class: SigLenClass, ord: DigitOrd) -> Bool:
  match len_class:
    case SlShort{}: True{}
    case SlTooLong{}: False{}
    case SlSixteen{}:
      match ord:
        case DoLess{}: True{}
        case DoEqual{}: True{}
        case DoGreater{}: False{}

def decide_int_flag(present: Bool, bad_char: Bool, has_digits: Bool, len_class: SigLenClass, ord: DigitOrd) -> IntFlagVerdict:
  match present:
    case False{}: IfvMissing{}
    case True{}:
      match bad_char:
        case True{}: IfvBadFormat{}
        case False{}:
          match has_digits:
            case False{}: IfvEmpty{}
            case True{}:
              choose_verdict(within_safe_int(len_class, ord), IfvAccept{}, IfvUnsafeInt{})

def enc_verdict(v: IntFlagVerdict) -> Nat:
  match v:
    case IfvAccept{}: 0n
    case IfvMissing{}: 1n
    case IfvEmpty{}: 2n
    case IfvBadFormat{}: 3n
    case IfvUnsafeInt{}: 4n

def enc_ord(c: DigitOrd) -> Nat:
  match c:
    case DoLess{}: 0n
    case DoEqual{}: 1n
    case DoGreater{}: 2n

def enc_len(l: SigLenClass) -> Nat:
  match l:
    case SlShort{}: 0n
    case SlSixteen{}: 1n
    case SlTooLong{}: 2n

def decode_ord(+ord_code: Nat) -> DigitOrd:
  choose_ord(Nat.is_eq(ord_code, 0n), DoLess{},
    choose_ord(Nat.is_eq(ord_code, 1n), DoEqual{}, DoGreater{}))

def probe_decide(present: Bool, bad_char: Bool, has_digits: Bool, sig_len: Nat, ord_code: Nat) -> Nat:
  enc_verdict(decide_int_flag(present, bad_char, has_digits, classify_sig_len(sig_len), decode_ord(ord_code)))

def probe_step_safe(ord_code: Nat, pos: Nat, digit: Nat) -> Nat:
  enc_ord(step_safe_digit(decode_ord(ord_code), pos, digit))

def probe_sig_len(sig_len: Nat) -> Nat:
  enc_len(classify_sig_len(sig_len))

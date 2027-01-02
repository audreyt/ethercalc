import Base
import ./kernel.bend as K

law missing_value_rejected:
  for +bad_char: Bool
  for +has_digits: Bool
  for +len_class: K.SigLenClass
  for +ord: K.DigitOrd
  {K.decide_int_flag(False{}, bad_char, has_digits, len_class, ord) == K.IfvMissing{} : K.IntFlagVerdict}

law bad_char_rejected:
  for +has_digits: Bool
  for +len_class: K.SigLenClass
  for +ord: K.DigitOrd
  {K.decide_int_flag(True{}, True{}, has_digits, len_class, ord) == K.IfvBadFormat{} : K.IntFlagVerdict}

law empty_value_rejected:
  for +len_class: K.SigLenClass
  for +ord: K.DigitOrd
  {K.decide_int_flag(True{}, False{}, False{}, len_class, ord) == K.IfvEmpty{} : K.IntFlagVerdict}

law short_digits_always_accepted:
  for +ord: K.DigitOrd
  {K.decide_int_flag(True{}, False{}, True{}, K.SlShort{}, ord) == K.IfvAccept{} : K.IntFlagVerdict}

law too_long_always_rejected:
  for +ord: K.DigitOrd
  {K.decide_int_flag(True{}, False{}, True{}, K.SlTooLong{}, ord) == K.IfvUnsafeInt{} : K.IntFlagVerdict}

law sixteen_less_accepted:
  {K.decide_int_flag(True{}, False{}, True{}, K.SlSixteen{}, K.DoLess{}) == K.IfvAccept{} : K.IntFlagVerdict}

law sixteen_equal_accepted:
  {K.decide_int_flag(True{}, False{}, True{}, K.SlSixteen{}, K.DoEqual{}) == K.IfvAccept{} : K.IntFlagVerdict}

law sixteen_greater_rejected:
  {K.decide_int_flag(True{}, False{}, True{}, K.SlSixteen{}, K.DoGreater{}) == K.IfvUnsafeInt{} : K.IntFlagVerdict}

law cmp_less_sticky:
  for +d: Nat
  for +lim: Nat
  {K.step_ord(K.DoLess{}, d, lim) == K.DoLess{} : K.DigitOrd}

law cmp_greater_sticky:
  for +d: Nat
  for +lim: Nat
  {K.step_ord(K.DoGreater{}, d, lim) == K.DoGreater{} : K.DigitOrd}

law last_safe_digit_equal_passes:
  {K.step_safe_digit(K.DoEqual{}, 15n, 1n) == K.DoEqual{} : K.DigitOrd}

law last_safe_digit_plus_one_fails:
  {K.step_safe_digit(K.DoEqual{}, 15n, 2n) == K.DoGreater{} : K.DigitOrd}

law last_safe_digit_plus_two_fails:
  {K.step_safe_digit(K.DoEqual{}, 15n, 3n) == K.DoGreater{} : K.DigitOrd}

law first_safe_digit_eight_is_less:
  {K.step_safe_digit(K.DoEqual{}, 0n, 8n) == K.DoLess{} : K.DigitOrd}

law first_safe_digit_nine_is_equal:
  {K.step_safe_digit(K.DoEqual{}, 0n, 9n) == K.DoEqual{} : K.DigitOrd}

law len_15_is_short:
  {K.classify_sig_len(15n) == K.SlShort{} : K.SigLenClass}

law len_16_is_sixteen:
  {K.classify_sig_len(16n) == K.SlSixteen{} : K.SigLenClass}

law len_17_is_too_long:
  {K.classify_sig_len(17n) == K.SlTooLong{} : K.SigLenClass}

law space_char_recognized:
  {K.is_ascii_space(32n) == True{} : Bool}

law tab_char_recognized:
  {K.is_ascii_space(9n) == True{} : Bool}

law digit_is_not_space:
  {K.is_ascii_space(48n) == False{} : Bool}

law digit_lower_bound_ok:
  {K.is_ascii_digit(48n) == True{} : Bool}

law digit_upper_bound_ok:
  {K.is_ascii_digit(57n) == True{} : Bool}

law below_zero_not_digit:
  {K.is_ascii_digit(47n) == False{} : Bool}

law above_nine_not_digit:
  {K.is_ascii_digit(58n) == False{} : Bool}

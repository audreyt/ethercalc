import Base
import ./kernel.bend as K
import ./LAWS.bend as L

def L.missing_value_rejected(bad_char, has_digits, len_class, cmp): {==}
def L.bad_char_rejected(has_digits, len_class, cmp): {==}
def L.empty_value_rejected(len_class, cmp): {==}
def L.short_digits_always_accepted(cmp): {==}
def L.too_long_always_rejected(cmp): {==}
def L.sixteen_less_accepted(): {==}
def L.sixteen_equal_accepted(): {==}
def L.sixteen_greater_rejected(): {==}
def L.cmp_less_sticky(d, lim): {==}
def L.cmp_greater_sticky(d, lim): {==}
def L.last_safe_digit_equal_passes(): {==}
def L.last_safe_digit_plus_one_fails(): {==}
def L.last_safe_digit_plus_two_fails(): {==}
def L.first_safe_digit_eight_is_less(): {==}
def L.first_safe_digit_nine_is_equal(): {==}
def L.len_15_is_short(): {==}
def L.len_16_is_sixteen(): {==}
def L.len_17_is_too_long(): {==}
def L.space_char_recognized(): {==}
def L.tab_char_recognized(): {==}
def L.digit_is_not_space(): {==}
def L.digit_lower_bound_ok(): {==}
def L.digit_upper_bound_ok(): {==}
def L.below_zero_not_digit(): {==}
def L.above_nine_not_digit(): {==}

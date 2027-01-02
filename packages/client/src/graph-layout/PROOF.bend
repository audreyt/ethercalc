import Base
import ./kernel.bend as K
import ./LAWS.bend as L

def L.empty_count_is_empty(total):
  match total:
    case 0n: {==}
    case 1n+t: {==}

def L.empty_total_is_empty(count): {==}
def L.sparse_400_3_is_legacy(): {==}
def L.sparse_400_3_step_is_129(): {==}
def L.sparse_500_3_is_legacy(): {==}
def L.sparse_500_3_step_is_162(): {==}
def L.legacy_boundary_400_80_is_legacy_1(): {==}
def L.legacy_boundary_400_80_step_is_1(): {==}
def L.dense_400_81_is_proportional(): {==}
def L.dense_400_100_is_proportional(): {==}
def L.dense_400_101_is_proportional(): {==}
def L.dense_500_125_is_proportional(): {==}
def L.dense_500_126_is_proportional(): {==}
def L.over_pixel_400_501_is_proportional(): {==}
def L.axis_zero_when_all_zero(): {==}
def L.axis_positive_only(): {==}
def L.axis_negative_only(): {==}
def L.axis_mixed(): {==}
def L.zero_regime_always_at_zero(sign): {==}
def L.negative_only_places_neg_left_of_zero(): {==}
def L.mixed_places_neg_left_of_zero(): {==}
def L.mixed_places_zero_at_zero(): {==}
def L.mixed_places_pos_right_of_zero(): {==}
def L.positive_only_places_pos_right_of_zero(): {==}
def L.positive_only_hides_extra_zero_axis(): {==}
def L.negative_only_shows_zero_axis(): {==}
def L.mixed_shows_zero_axis(): {==}
def L.values_that_fit_keep_one_pixel_per_unit(): {==}
def L.negative_values_are_fitted(too_high): {==}
def L.high_values_are_fitted(has_neg):
  match has_neg:
    case True{}: {==}
    case False{}: {==}
def L.negative_value_gets_a_slice(): {==}
def L.positive_value_gets_a_slice(): {==}
def L.zero_gets_no_slice(): {==}

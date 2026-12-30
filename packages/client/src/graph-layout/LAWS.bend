import Base
import ./kernel.bend as K

law empty_count_is_empty:
  for +total: Nat
  {K.slot_mode(total, 0n) == K.SmEmpty{} : K.SlotMode}

law empty_total_is_empty:
  for +count: Nat
  {K.slot_mode(0n, count) == K.SmEmpty{} : K.SlotMode}

law sparse_400_3_is_legacy:
  {K.slot_mode(400n, 3n) == K.SmLegacy{} : K.SlotMode}

law sparse_400_3_step_is_129:
  {K.legacy_bar_step(400n, 3n) == 129n : Nat}

law sparse_500_3_is_legacy:
  {K.slot_mode(500n, 3n) == K.SmLegacy{} : K.SlotMode}

law sparse_500_3_step_is_162:
  {K.legacy_bar_step(500n, 3n) == 162n : Nat}

law legacy_boundary_400_80_is_legacy_1:
  {K.slot_mode(400n, 80n) == K.SmLegacy{} : K.SlotMode}

law legacy_boundary_400_80_step_is_1:
  {K.legacy_bar_step(400n, 80n) == 1n : Nat}

law dense_400_81_is_proportional:
  {K.slot_mode(400n, 81n) == K.SmProportional{} : K.SlotMode}

law dense_400_100_is_proportional:
  {K.slot_mode(400n, 100n) == K.SmProportional{} : K.SlotMode}

law dense_400_101_is_proportional:
  {K.slot_mode(400n, 101n) == K.SmProportional{} : K.SlotMode}

law dense_500_125_is_proportional:
  {K.slot_mode(500n, 125n) == K.SmProportional{} : K.SlotMode}

law dense_500_126_is_proportional:
  {K.slot_mode(500n, 126n) == K.SmProportional{} : K.SlotMode}

law over_pixel_400_501_is_proportional:
  {K.slot_mode(400n, 501n) == K.SmProportional{} : K.SlotMode}

law axis_zero_when_all_zero:
  {K.axis_regime(False{}, False{}) == K.ArZero{} : K.AxisRegime}

law axis_positive_only:
  {K.axis_regime(False{}, True{}) == K.ArPositiveOnly{} : K.AxisRegime}

law axis_negative_only:
  {K.axis_regime(True{}, False{}) == K.ArNegativeOnly{} : K.AxisRegime}

law axis_mixed:
  {K.axis_regime(True{}, True{}) == K.ArMixed{} : K.AxisRegime}

law zero_regime_always_at_zero:
  for +sign: K.ValueSign
  {K.bar_placement(K.ArZero{}, sign) == K.BpAtZero{} : K.BarPlacement}

law negative_only_places_neg_left_of_zero:
  {K.bar_placement(K.ArNegativeOnly{}, K.VsNeg{}) == K.BpLeftOfZero{} : K.BarPlacement}

law mixed_places_neg_left_of_zero:
  {K.bar_placement(K.ArMixed{}, K.VsNeg{}) == K.BpLeftOfZero{} : K.BarPlacement}

law mixed_places_zero_at_zero:
  {K.bar_placement(K.ArMixed{}, K.VsZero{}) == K.BpAtZero{} : K.BarPlacement}

law mixed_places_pos_right_of_zero:
  {K.bar_placement(K.ArMixed{}, K.VsPos{}) == K.BpRightOfZero{} : K.BarPlacement}

law positive_only_places_pos_right_of_zero:
  {K.bar_placement(K.ArPositiveOnly{}, K.VsPos{}) == K.BpRightOfZero{} : K.BarPlacement}

law positive_only_hides_extra_zero_axis:
  {K.show_zero_axis(K.ArPositiveOnly{}) == False{} : Bool}

law negative_only_shows_zero_axis:
  {K.show_zero_axis(K.ArNegativeOnly{}) == True{} : Bool}

law mixed_shows_zero_axis:
  {K.show_zero_axis(K.ArMixed{}) == True{} : Bool}

law values_that_fit_keep_one_pixel_per_unit:
  {K.plot_scale(False{}, False{}) == K.PsPixels{} : K.PlotScale}

law negative_values_are_fitted:
  for +too_high: Bool
  {K.plot_scale(True{}, too_high) == K.PsFitted{} : K.PlotScale}

law high_values_are_fitted:
  for +has_neg: Bool
  {K.plot_scale(has_neg, True{}) == K.PsFitted{} : K.PlotScale}

law negative_value_gets_a_slice:
  {K.pie_slice(K.VsNeg{}) == True{} : Bool}

law positive_value_gets_a_slice:
  {K.pie_slice(K.VsPos{}) == True{} : Bool}

law zero_gets_no_slice:
  {K.pie_slice(K.VsZero{}) == False{} : Bool}

// not Bend: TypeScript declaration for the module emitted by Bend.
export type SlotMode = { $: 'SmEmpty' | 'SmLegacy' | 'SmProportional' };
export type AxisRegime = {
  $: 'ArZero' | 'ArPositiveOnly' | 'ArNegativeOnly' | 'ArMixed';
};
export type ValueSign = { $: 'VsNeg' | 'VsZero' | 'VsPos' };
export type BarPlacement = {
  $: 'BpAtZero' | 'BpRightOfZero' | 'BpLeftOfZero';
};

declare const graphLayoutKernel: {
  slot_mode(total: number, count: number): SlotMode;
  legacy_bar_step(total: number, count: number): number;
  axis_regime(has_neg: boolean, has_pos: boolean): AxisRegime;
  bar_placement(regime: AxisRegime, sign: ValueSign): BarPlacement;
  show_zero_axis(regime: AxisRegime): boolean;
};

export default graphLayoutKernel;

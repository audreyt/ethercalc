// not Bend: TypeScript declaration for the module emitted by Bend.
export type IntFlagVerdict = {
  $: 'IfvAccept' | 'IfvMissing' | 'IfvEmpty' | 'IfvBadFormat' | 'IfvUnsafeInt';
};
export type DigitOrd = {
  $: 'DoLess' | 'DoEqual' | 'DoGreater';
};
export type SigLenClass = {
  $: 'SlShort' | 'SlSixteen' | 'SlTooLong';
};

declare const intFlagKernel: {
  is_ascii_space(c: number): boolean;
  is_ascii_digit(c: number): boolean;
  max_safe_digit(pos: number): number;
  classify_sig_len(sig_len: number): SigLenClass;
  step_ord(prev: DigitOrd, digit: number, limit: number): DigitOrd;
  step_safe_digit(prev: DigitOrd, pos: number, digit: number): DigitOrd;
  within_safe_int(len_class: SigLenClass, ord: DigitOrd): boolean;
  decide_int_flag(
    present: boolean,
    bad_char: boolean,
    has_digits: boolean,
    len_class: SigLenClass,
    ord: DigitOrd,
  ): IntFlagVerdict;
};

export default intFlagKernel;

// not Bend: TypeScript declaration for the module emitted by Bend.
export type Date1904Kind = {
  $: 'D1904Absent' | 'D1904False' | 'D1904True' | 'D1904Other';
};
export type Date1904Action = {
  $: 'D1904Drop' | 'D1904SetTrue' | 'D1904KeepRaw';
};
export type SheetLinkAction = {
  $: 'SlaKeepRaw' | 'SlaResolveTarget' | 'SlaMarkUnresolved';
};
export type CellTypeKind = {
  $: 'CtkAbsent' | 'CtkNumeric' | 'CtkSharedString' | 'CtkDirectString' | 'CtkOther';
};
export type CellTypeAction = {
  $: 'CtaNumeric' | 'CtaString' | 'CtaKeep';
};
export type EntryKind = {
  $: 'EkRequired' | 'EkOptionalOneSided' | 'EkResolvedSharedStrings';
};
export type EntryCompareDecision = {
  $: 'EcdCompare' | 'EcdSkip' | 'EcdMissingDiff';
};

declare const xlsxPolicyKernel: {
  keep_structure(text_only: boolean): boolean;
  compare_unused(same_layout: boolean, structured: boolean): boolean;
  shared_table_kind(expected_complete: boolean, actual_complete: boolean): EntryKind;
  date1904_action(k: Date1904Kind): Date1904Action;
  sheet_link_action(has_rid: boolean, has_rels: boolean, target_found: boolean): SheetLinkAction;
  cell_type_action(k: CellTypeKind): CellTypeAction;
  preserve_cell_spaces(act: CellTypeAction): boolean;
  entry_compare_decision(kind: EntryKind, in_e: boolean, in_a: boolean): EntryCompareDecision;
};

export default xlsxPolicyKernel;

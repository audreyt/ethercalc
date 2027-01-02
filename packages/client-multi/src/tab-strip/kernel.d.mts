// not Bend: TypeScript declaration for the module emitted by Bend.
/** What a row of the table of contents does to the tab strip. */
export type RowStep = { $: 'RsSkip' | 'RsReplace' | 'RsAppend' };
/** A Bend list of booleans, one for each tab: is it the selected sheet's? */
export type Selected = { $: 'Nil' } | { $: 'Con'; head: boolean; tail: Selected };

declare const tabStripKernel: {
  row_step(valid: boolean, known: boolean, shown: number, cap: number): RowStep;
  selected_tab(selected: Selected, old: number): number;
};

export default tabStripKernel;

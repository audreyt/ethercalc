// not Bend: TypeScript declaration for the module emitted by Bend.
/** A Bend list of booleans. */
export type Taken = { $: 'Nil' } | { $: 'Con'; head: boolean; tail: Taken };

declare const sheetTitleKernel: {
  first_free(taken: Taken): number;
};

export default sheetTitleKernel;

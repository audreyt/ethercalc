// not Bend: TypeScript boundary for the module emitted by Bend.
declare const kernel: {
  concat_action(array: boolean, lambda: boolean, blank: boolean, error: boolean): {
    $: 'Expand' | 'Reject' | 'Skip' | 'Append';
  };
};
export default kernel;

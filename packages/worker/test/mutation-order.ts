const basename = (path: string) => path.replace(/^.*[\\/]/, "");

// Vitest has already selected the related files. Try the source's own contract
// before its consumers so even static mutants can bail before a large suite.
export function orderMutationTests<T extends { readonly moduleId: string }>(
  files: readonly T[],
  related: readonly string[] = [],
): T[] {
  const contracts = new Set<string>();
  for (const source of related) {
    const name = basename(source).replace(/\.ts$/, "");
    contracts.add(`${name}.node.test.ts`);
    if (/[\\/]lib[\\/]/.test(source)) contracts.add(`lib-${name}.node.test.ts`);
    if (/[\\/]handlers[\\/]/.test(source)) contracts.add(`${name}-handler.node.test.ts`);
  }

  function priority(file: T): number {
    const name = basename(file.moduleId);
    if (contracts.has(name)) return 0;
    return name === "room.node.test.ts" || name.startsWith("routes-") ? 2 : 1;
  }

  return [...files].sort(
    (a, b) =>
      priority(a) - priority(b) || (a.moduleId < b.moduleId ? -1 : a.moduleId > b.moduleId ? 1 : 0),
  );
}

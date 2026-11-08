/**
 * Takes genres list and genreIds and returns a Set of the genreIds with their subgenres Ids
 */
export const withSubgenres = (
  genres: { id: string; parentIds?: string[] }[],
  genreIds: string[],
) => {
  const children = new Map<string, string[]>();
  genres.forEach(({ id, parentIds = [] }) =>
    parentIds.forEach((parentId) =>
      children.set(parentId, [...(children.get(parentId) ?? []), id]),
    ),
  );

  const included = new Set<string>();
  const stack = [...genreIds];
  while (stack.length) {
    const id = stack.pop()!;
    if (included.has(id)) continue; // a genre can have several parents
    included.add(id);
    stack.push(...(children.get(id) ?? []));
  }
  return included;
};

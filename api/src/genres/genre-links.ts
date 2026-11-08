import { withSubgenres as shared_withSubgenres } from 'shared';
import { EntityManager } from 'typeorm';
import { GenreParent } from '../../db/entities/genre-parent.entity';

type GenreList = { id: string; parentIds: string[] }[];

const GENRE_LIST_TTL = 1000 * 60 * 30; // 30 minutes

let genreList: Promise<GenreList> | undefined;
let genreListLoadedAt = 0;

const getGenreList = (manager: EntityManager) => {
  if (!genreList || Date.now() - genreListLoadedAt > GENRE_LIST_TTL) {
    genreListLoadedAt = Date.now();

    genreList = manager
      .createQueryBuilder(GenreParent, 'gp')
      .select('gp.genreId', 'id')
      .addSelect('array_agg(gp.parentId)', 'parentIds') // collect values into an array
      .groupBy('gp.genreId')
      .getRawMany();

    genreList.catch(() => {
      genreList = undefined; // Retry on the next request
    });
  }
  return genreList;
};

export const withSubgenres = async (
  manager: EntityManager,
  genreIds: string[],
): Promise<string[]> => [
  ...shared_withSubgenres(await getGenreList(manager), genreIds),
];

const withParents = (parentIds: Map<string, string[]>, genreId: string) => {
  const included = new Set<string>();
  const stack = [genreId];
  while (stack.length) {
    const id = stack.pop()!;
    if (included.has(id)) continue; // a genre can have several parents
    included.add(id);
    stack.push(...(parentIds.get(id) ?? []));
  }
  return included;
};

/**
 * Counts how many releases each genre has (including subgenres)
 */
export const countReleasesPerGenre = async (
  manager: EntityManager,
  releaseGenres: { releaseId: string; genreId: string }[],
): Promise<Map<string, number>> => {
  const parentIds = new Map(
    (await getGenreList(manager)).map((genre) => [genre.id, genre.parentIds]),
  );
  const parents = new Map<string, Set<string>>(); // the genre itself included
  const releases = new Map<string, Set<string>>();

  for (const { releaseId, genreId } of releaseGenres) {
    if (!parents.has(genreId))
      parents.set(genreId, withParents(parentIds, genreId));

    for (const id of parents.get(genreId)!) {
      if (!releases.has(id)) releases.set(id, new Set());
      releases.get(id)!.add(releaseId);
    }
  }

  return new Map([...releases].map(([id, set]) => [id, set.size]));
};

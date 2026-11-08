import { withSubgenres } from '../genres/genre-links';
import {
  Inject,
  Injectable,
  InternalServerErrorException,
  NotFoundException,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import {
  CommentEntityType,
  FindReleasesType,
  IRelease,
  IReleaseFullInfo,
  IReleaseStats,
  IReleaseWithStats,
  ITrackWithVotes,
  ReleaseType,
  SupporterStatus,
  TOP_RELEASES_OAT_MAX_RATINGS_COUNT,
  TOP_RELEASES_OAT_MIN_RATINGS_COUNT,
  TOP_RELEASES_OTY_MAX_RATINGS_COUNT,
  TOP_RELEASES_OTY_MIN_RATINGS_COUNT,
  ArtistVisibility,
} from 'shared';
import { In, Repository, SelectQueryBuilder } from 'typeorm';
import { Artist } from '../../db/entities/artist.entity';
import { ReleaseArtist } from '../../db/entities/release-artist.entity';
import { ReleaseGenre } from '../../db/entities/release-genre.entity';
import { ReleaseLabel } from '../../db/entities/release-label.entity';
import { ReleaseLanguage } from '../../db/entities/release-language.entity';
import {
  ReleaseSubmission,
  TrackChanges,
} from '../../db/entities/release-submission.entity';
import { Release } from '../../db/entities/release.entity';
import { Track } from '../../db/entities/track.entity';
import { UserRelease } from '../../db/entities/user-release.entity';
import { CommentsService } from '../comments/comments.service';
import { genId } from '../common/genId';
import { EntitiesService } from '../entities/entities.service';
import { ImagesService } from '../images/images.service';
import { UsersService } from '../users/users.service';
import { Cache, CACHE_MANAGER } from '@nestjs/cache-manager';
import { RedisService } from '../redis/redis.service';
import { normalizeDate } from '../common/normalizeDate';
import { compareIds } from '../common/compareIds';

export type ReleaseCountType =
  | 'ratings'
  | 'entries'
  | 'ratings'
  | 'reviews'
  | 'lists';

@Injectable()
export class ReleasesService {
  constructor(
    @InjectRepository(Release) private releasesRepository: Repository<Release>,
    @InjectRepository(Artist) private artistsRepository: Repository<Artist>,
    @InjectRepository(UserRelease)
    private userReleaseRepository: Repository<UserRelease>,
    @InjectRepository(ReleaseArtist)
    private releaseArtistRepository: Repository<ReleaseArtist>,

    @InjectRepository(ReleaseLabel)
    private releaseLabelRepository: Repository<ReleaseLabel>,
    @InjectRepository(ReleaseLanguage)
    private releaseLanguageRepository: Repository<ReleaseLanguage>,
    @InjectRepository(Track) private tracksRepository: Repository<Track>,
    @InjectRepository(ReleaseSubmission)
    private releasesSubmissions: Repository<ReleaseSubmission>,
    @Inject(CACHE_MANAGER) private cacheManager: Cache,
    private usersService: UsersService,
    private imagesService: ImagesService,
    private commentsService: CommentsService,
    private entitiesService: EntitiesService,
    private redisService: RedisService,
  ) {}

  async statsLoader(ids: string[]): Promise<Record<string, IReleaseStats>> {
    const raws = await this.userReleaseRepository
      .createQueryBuilder('ur')
      .select('ur.releaseId', 'id')
      .addSelect('COUNT(*)', 'entriesCount')
      .addSelect('COUNT(ur.ratingId)', 'ratingsCount')
      .addSelect('COUNT(ur.reviewId)', 'reviewsCount')
      .addSelect('AVG(rating.rating)', 'ratingsAvg')
      .leftJoin('ur.rating', 'rating')
      .where('ur.releaseId IN (:...ids)', { ids })
      .groupBy('ur.releaseId')
      .getRawMany();

    const resultMap: Record<string, IReleaseStats> = {};

    raws.forEach((raw) => {
      resultMap[raw.id] = {
        entriesCount: parseInt(raw.entriesCount, 10),
        ratingsCount: parseInt(raw.ratingsCount, 10),
        ratingsAvg: parseFloat(raw.ratingsAvg),
        reviewsCount: parseInt(raw.reviewsCount, 10),
      };
    });

    return resultMap;
  }

  async getReleasesByIds(ids: string[]): Promise<IRelease[]> {
    if (ids.length === 0) return [];

    const result = await this.releasesRepository
      .createQueryBuilder('release')
      .select([
        'release.id',
        'release.title',
        'release.titleLatin',
        'release.date',
        'release.datePrecision',
        'release.type',
        'release.imagePath',
        'release.explicitCoverArt',
      ])
      .leftJoinAndSelect('release.artistConnection', 'releaseArtists')
      .leftJoinAndSelect('releaseArtists.artist', 'artist')
      .whereInIds(ids)
      .getMany();

    const releases: Release[] = [];

    ids.forEach((id) => {
      const release = result.find((release) => release.id === id);
      if (release) releases.push(release);
    });

    return releases.map((r) => {
      const { artistConnection, type, ...rest } = r;

      return {
        ...rest,
        type: ReleaseType[type],
        date: r.date.toString(),
        artists: artistConnection.map((ac: ReleaseArtist) => ac.artist),
        cover: this.imagesService.getReleaseCover(r.imagePath),
        explicitCoverArt: r.explicitCoverArt,
        datePrecision: r.datePrecision,
      };
    });
  }

  async getReleasesByIdsWithStats(ids: string[]): Promise<IReleaseWithStats[]> {
    if (ids.length === 0) return [];

    const releases = await this.getReleasesByIds(ids);

    const releasesStats = await this.statsLoader(ids);

    return releases.map((r) => ({
      ...r,
      stats: releasesStats[r.id],
    }));
  }

  async getReleaseFullInfo(id: string): Promise<IReleaseFullInfo> {
    const r = await this.releasesRepository
      .createQueryBuilder('release')
      .select([
        'release.id',
        'release.title',
        'release.titleLatin',
        'release.date',
        'release.datePrecision',
        'release.type',
        'release.imagePath',
        'release.explicitCoverArt',
      ])
      .leftJoinAndSelect('release.artistConnection', 'releaseArtists')
      .leftJoinAndSelect('releaseArtists.artist', 'artist')
      .leftJoinAndSelect('release.genreConnection', 'releaseGenre')
      .leftJoinAndSelect('releaseGenre.genre', 'genre')
      .leftJoinAndSelect('release.labelConnection', 'releaseLabel')
      .leftJoinAndSelect('releaseLabel.label', 'label')
      .leftJoinAndSelect('release.languageConnection', 'releaseLanguage')
      .leftJoinAndSelect('releaseLanguage.language', 'language')
      .where('release.id = :id', { id })
      .getOne();

    if (!r) throw new NotFoundException();

    const {
      artistConnection,
      languageConnection,
      labelConnection,
      genreConnection,
      type,
      ...rest
    } = r;

    const stats = await this.statsLoader([id]);

    return {
      ...rest,
      type: ReleaseType[type],
      date: r.date.toString(),
      artists: artistConnection.map((ac: ReleaseArtist) => ac.artist),
      languages: languageConnection.map((lc: any) => lc.language),
      labels: labelConnection.map((lc: any) => lc.__label__),
      genres: genreConnection
        .filter((gc) => gc.votesAvg > 0)
        .map((gc: any) => gc.genre),
      cover: this.imagesService.getReleaseCover(r.imagePath),
      stats: stats[id],
      explicitCoverArt: r.explicitCoverArt,
      datePrecision: r.datePrecision,
    };
  }

  async getReleasesByArtist(artistId: string) {
    const res = await this.releaseArtistRepository.find({
      where: { artistId },
    });

    const result = this.getReleasesByIdsWithStats(
      res.map((ra) => ra.releaseId),
    );

    return result;
  }

  async getArtistReleaseCounts(artistIds: string | string[]) {
    const ids = Array.isArray(artistIds) ? artistIds : [artistIds];

    const result = await this.releasesRepository
      .createQueryBuilder('release')
      .select('release.type', 'type')
      .addSelect('COUNT(DISTINCT release.id)', 'count')
      .innerJoin(ReleaseArtist, 'ra', 'ra.releaseId = release.id')
      .where('ra.artistId IN (:...ids)', { ids })
      .groupBy('release.type')
      .getRawMany();

    return result;
  }

  async getContributors(id: string) {
    const releaseSubmissions = await this.releasesSubmissions.find({
      where: { releaseId: id },
      select: ['userId'],
      order: {
        createdAt: 'ASC',
      },
    });

    const uniqueUserIds: string[] = [];

    releaseSubmissions &&
      releaseSubmissions.forEach((rs: any) => {
        if (!uniqueUserIds.includes(rs.userId)) {
          uniqueUserIds.push(rs.userId);
        }
      });

    const users = await this.usersService.getUsersByIds(uniqueUserIds);
    return users;
  }

  async getReleaseTracks(id: string): Promise<ITrackWithVotes[]> {
    const tracks = await this.tracksRepository
      .createQueryBuilder('track')
      .addSelect('SUM(CASE WHEN vote.vote = 1 THEN 1 END)', 'upvotes')
      .addSelect('SUM(CASE WHEN vote.vote = -1 THEN 1 END)', 'downvotes')
      .leftJoin('track.votes', 'vote')
      .where('track.releaseId = :releaseId', { releaseId: id })
      .orderBy('track.order', 'ASC')
      .groupBy('track.id')
      .getRawMany();
    return tracks.map((t) => ({
      id: t.track_id,
      track: t.track_track,
      order: t.track_order,
      title: t.track_title,
      upvotes: t.upvotes || 0,
      downvotes: t.downvotes || 0,
      durationMs: t.track_durationMs,
    }));
  }

  /**
   * Assumes release alias is 'release'
   */
  private filterOutArtistVisibility(
    qb: SelectQueryBuilder<any>,
    visibility: ArtistVisibility = ArtistVisibility.COMMUNITY,
  ) {
    return qb
      .andWhere((qb) => {
        const artistSubQuery = qb
          .subQuery()
          .select('1')
          .from('release_artist', 'ra')
          .innerJoin('artist', 'a', 'a.id = ra."artistId"')
          .where('ra."releaseId" = release.id')
          .andWhere('a.visibility = :unlistedArtist')
          .getQuery();

        return `NOT EXISTS ${artistSubQuery}`;
      })
      .setParameter('unlistedArtist', visibility);
  }

  async findNewReleases(
    page: number = 1,
    pageSize: number = 48,
    genreId?: string,
    labelId?: string,
    artistId?: string,
    includeAliases?: boolean,
    includeCommunity?: boolean,
    releaseType?: ReleaseType,
  ) {
    const qb = this.releasesRepository
      .createQueryBuilder('release')
      .select('release.id', 'id')
      .addSelect('release.date', 'date');

    // Exclude unreleased releases unless filtering by label or artist
    if (!labelId && !artistId) {
      qb.where('release.date <= current_date');
    }

    if (genreId) {
      qb.innerJoin(
        ReleaseGenre,
        'rg',
        'rg.releaseId = release.id AND rg.votesAvg > 0 AND rg.genreId IN (:...genreIds)',
        {
          genreIds: await withSubgenres(this.releasesRepository.manager, [
            genreId,
          ]),
        },
      );
    }

    if (labelId) {
      qb.innerJoin(
        ReleaseLabel,
        'rl',
        'rl.releaseId = release.id AND rl.labelId = :labelId',
        { labelId },
      );
    }

    if (artistId) {
      const ids = [artistId];

      if (includeAliases) {
        const aliases = await this.artistsRepository.find({
          where: { mainArtistId: artistId },
        });
        ids.push(...aliases.map((a) => a.id));
      }

      qb.innerJoin(
        ReleaseArtist,
        'ra',
        'ra.releaseId = release.id AND ra.artistId IN (:...ids)',
        { ids },
      );
    }

    if (releaseType) {
      qb.andWhere('release.type = :releaseType', { releaseType });
    }

    // No filter in artist or label pages
    if (!artistId && !labelId && !includeCommunity) {
      this.filterOutArtistVisibility(qb);
    }

    const qb2 = qb.clone();

    const res = await qb
      .distinct(true)
      .orderBy('release.date', 'DESC')
      .addOrderBy('release.id', 'ASC')
      .limit(pageSize)
      .offset((page - 1) * pageSize)
      .getRawMany();

    const releases = await this.getReleasesByIdsWithStats(res.map((r) => r.id));

    const totalItems = await qb2.getCount();

    return {
      releases,
      totalItems,
    };
  }

  async findUpcomingReleases(page: number = 1, pageSize: number = 48) {
    const qb = this.releasesRepository
      .createQueryBuilder('release')
      .select('release.id', 'id')
      .where('release.date > CURRENT_DATE');

    this.filterOutArtistVisibility(qb);

    const qb2 = qb.clone();

    const res = await qb
      .orderBy('release.date', 'ASC')
      .addOrderBy('release.id', 'ASC')
      .take(pageSize)
      .skip((page - 1) * pageSize)
      .getRawMany();

    const releases = await this.getReleasesByIdsWithStats(res.map((r) => r.id));

    const totalItems = await qb2.getCount();

    return {
      releases,
      totalItems,
    };
  }

  async findCommunityReleases(
    page: number = 1,
    pageSize: number = 48,
    genreIds?: string[],
    includeAllGenres?: boolean,
    onlyUpcoming?: boolean,
  ) {
    const qb = this.releasesRepository
      .createQueryBuilder('release')
      .select('release.id', 'id')
      .addSelect('release.date', 'date');

    // filter by release status
    if (onlyUpcoming) {
      qb.andWhere('release.date > current_date');
    } else {
      qb.andWhere('release.date <= current_date');
    }

    // filter by genre
    if (genreIds && genreIds.length > 0) {
      if (includeAllGenres) {
        for (const [index, genreId] of genreIds.entries()) {
          qb.innerJoin(
            ReleaseGenre,
            `rg${index}`,
            `rg${index}.releaseId = release.id AND rg${index}.votesAvg > 0 AND rg${index}.genreId IN (:...genreIds${index})`,
            {
              [`genreIds${index}`]: await withSubgenres(
                this.releasesRepository.manager,
                [genreId],
              ),
            },
          );
        }
      } else {
        qb.innerJoin(
          ReleaseGenre,
          'rg',
          'rg.releaseId = release.id AND rg.votesAvg > 0 AND rg.genreId IN (:...genreIds)',
          {
            genreIds: await withSubgenres(
              this.releasesRepository.manager,
              genreIds,
            ),
          },
        );
      }
    } else {
      // limit to 5 releases per artist
      qb.innerJoin(
        (sq) => {
          return sq
            .select('r.id', 'releaseId')
            .addSelect(
              'ROW_NUMBER() OVER(PARTITION BY COALESCE(a."mainArtistId", a.id) ORDER BY r.date DESC)',
              'rn',
            )
            .from(Release, 'r')
            .leftJoin('r.artistConnection', 'ra')
            .leftJoin('ra.artist', 'a');
        },
        'ranked',
        'ranked."releaseId" = release.id AND ranked.rn <= :limit',
        { limit: 5 },
      );
    }

    this.filterOutArtistVisibility(qb, ArtistVisibility.GENERAL);

    const qb2 = qb.clone();

    if (onlyUpcoming) {
      qb.orderBy('release.date', 'ASC');
    } else {
      qb.orderBy('release.date', 'DESC');
    }

    const res = await qb
      .distinct(true)
      .addOrderBy('release.id', 'ASC')
      .limit(pageSize)
      .offset((page - 1) * pageSize)
      .getRawMany();

    const releases = await this.getReleasesByIdsWithStats(res.map((r) => r.id));

    const totalItems = await qb2.getCount();

    return {
      releases,
      totalItems,
    };
  }

  async findRecentlyAddedReleases(page: number = 1, pageSize: number = 48) {
    const qb = this.releasesRepository
      .createQueryBuilder('release')
      .select('release.id', 'id');

    const totalItems = await qb.clone().getCount();

    const res = await qb
      .orderBy('release.createdAt', 'DESC')
      .take(pageSize)
      .skip((page - 1) * pageSize)
      .getRawMany();

    const releases = await this.getReleasesByIdsWithStats(res.map((r) => r.id));

    return {
      releases,
      totalItems,
    };
  }

  async findPopularReleases(page: number = 1, pageSize: number = 48) {
    const qb = this.releasesRepository
      .createQueryBuilder('release')
      .select('release.id', 'id')
      .addSelect('COUNT(ur.id)', 'popularity')
      .leftJoin('release.entries', 'ur', 'release.id = ur.releaseId')
      .where("ur.createdAt >= NOW() - INTERVAL '30 days'")
      .groupBy('release.id')
      .orderBy('popularity', 'DESC')
      .addOrderBy('release.id', 'DESC')
      .limit(pageSize)
      .offset((page - 1) * pageSize);

    this.filterOutArtistVisibility(qb);

    const qb2 = qb.clone();

    const releases = await this.getReleasesByIdsWithStats(
      (await qb.getRawMany()).map((r) => r.id),
    );

    const totalItems = await qb2.getCount();

    return {
      releases,
      totalItems,
    };
  }

  // home page section
  async findNewPopularReleases(page: number = 1, pageSize: number = 48) {
    const qb = this.releasesRepository
      .createQueryBuilder('release')
      .select('release.id', 'id')
      .addSelect('COUNT(ur.id)', 'popularity')
      .leftJoin('release.entries', 'ur', 'release.id = ur.releaseId')
      .where("release.date >= NOW() - INTERVAL '14 days'")
      .andWhere('release.date <= NOW()')
      .groupBy('release.id')
      .orderBy('popularity', 'DESC')
      .addOrderBy('release.id', 'DESC')
      .limit(pageSize)
      .offset((page - 1) * pageSize);

    this.filterOutArtistVisibility(qb);

    // Filter out single and music video types
    qb.andWhere('release.type NOT IN (:...types)', {
      types: [ReleaseType.Single, ReleaseType.MusicVideo],
    });

    const qb2 = qb.clone();

    const releases = await this.getReleasesByIdsWithStats(
      (await qb.getRawMany()).map((r) => r.id),
    );

    const totalItems = await qb2.getCount();

    return {
      releases,
      totalItems,
    };
  }

  async findTopReleasesOAT(
    userId?: string,
    minRatings?: number,
    maxRatings?: number,
    page: number = 1,
    pageSize: number = 48,
  ) {
    let minRatingsCount: number = TOP_RELEASES_OAT_MIN_RATINGS_COUNT;
    let maxRatingsCount: number = TOP_RELEASES_OAT_MAX_RATINGS_COUNT;
    if ((minRatings || maxRatings) && userId) {
      // user must be supporter
      const user = await this.usersService.getUserById(userId);
      if (user && user.supporter >= SupporterStatus.SUPPORTER) {
        minRatingsCount = minRatings
          ? minRatings
          : TOP_RELEASES_OAT_MIN_RATINGS_COUNT;
        maxRatingsCount =
          maxRatings && maxRatings >= minRatingsCount
            ? maxRatings
            : TOP_RELEASES_OAT_MAX_RATINGS_COUNT;

        console.log(minRatingsCount, maxRatingsCount);
      }
    }
    const query = this.userReleaseRepository
      .createQueryBuilder('ur')
      .select('ur.releaseId', 'releaseId')
      .addSelect('AVG(rating.rating)', 'averageRating')
      .leftJoin('ur.release', 'release')
      .leftJoin('ur.rating', 'rating')
      .where('release.type IN (:...releaseTypes)', {
        releaseTypes: [ReleaseType.LP, ReleaseType.Live, ReleaseType.Mixtape],
      })
      .groupBy('ur.releaseId');

    this.filterOutArtistVisibility(query);

    if (minRatingsCount && maxRatingsCount) {
      query
        .having('COUNT(rating.id) >= :minRatingsCount', {
          minRatingsCount,
        })
        .andHaving('COUNT(rating.id) <= :maxRatingsCount', {
          maxRatingsCount,
        });
    } else if (maxRatingsCount) {
      query.having('COUNT(rating.id) <= :maxRatingsCount', {
        maxRatingsCount,
      });
    } else if (minRatingsCount) {
      query.having('COUNT(rating.id) >= :minRatingsCount', {
        minRatingsCount,
      });
    }

    const m = minRatingsCount;
    const C = 60;

    // weighted rating = (v/(v+m)) * R + (m/(v+m)) * C
    // v = number of votes (ratings)
    // m = minimum number of ratings
    // R = average rating of the release
    // C = average rating for all music
    const result = await query
      .addSelect(
        `((1.0 * COUNT(rating.id) / (COUNT(rating.id) + ${m})) * AVG(rating.rating)) + ((1.0 * ${m} / (COUNT(rating.id) + ${m})) * ${C})`,
        'weighted_rating',
      )
      .orderBy('weighted_rating', 'DESC', 'NULLS LAST')
      .addOrderBy('ur.releaseId', 'DESC')
      .limit(100)
      .getRawMany();

    const ids = result
      .slice((page - 1) * pageSize, page * pageSize)
      .map((i) => i.releaseId);

    const releases = await this.getReleasesByIdsWithStats(ids);

    return {
      releases,
      totalItems: result.length,
    };
  }

  async findTopReleasesOTY(
    userId?: string,
    minRatings?: number,
    maxRatings?: number,
    page: number = 1,
    pageSize: number = 48,
  ) {
    const currentYear = new Date().getFullYear();
    const startDate = new Date(currentYear, 0, 1);
    const endDate = new Date(currentYear + 1, 0, 1);

    let minRatingsCount: number = TOP_RELEASES_OTY_MIN_RATINGS_COUNT;
    let maxRatingsCount: number = TOP_RELEASES_OTY_MAX_RATINGS_COUNT;

    if ((minRatings || maxRatings) && userId) {
      // user must be supporter
      const user = await this.usersService.getUserById(userId);
      if (user && user.supporter >= SupporterStatus.SUPPORTER) {
        minRatingsCount = minRatings
          ? minRatings
          : TOP_RELEASES_OTY_MIN_RATINGS_COUNT;
        maxRatingsCount =
          maxRatings && maxRatings >= minRatingsCount
            ? maxRatings
            : TOP_RELEASES_OTY_MAX_RATINGS_COUNT;
      }
    }

    const query = this.userReleaseRepository
      .createQueryBuilder('ur')
      .select('ur.releaseId', 'releaseId')
      .addSelect('AVG(rating.rating)', 'averageRating')
      .leftJoin('ur.release', 'release')
      .leftJoin('ur.rating', 'rating')
      .where('release.date >= :startDate AND release.date < :endDate', {
        startDate,
        endDate,
      })
      .andWhere('release.type IN (:...releaseTypes)', {
        releaseTypes: [ReleaseType.LP, ReleaseType.Live, ReleaseType.Mixtape],
      })
      .groupBy('ur.releaseId');

    this.filterOutArtistVisibility(query);

    if (minRatingsCount && maxRatingsCount) {
      query
        .having('COUNT(rating.id) >= :minRatingsCount', {
          minRatingsCount,
        })
        .andHaving('COUNT(rating.id) <= :maxRatingsCount', {
          maxRatingsCount,
        });
    } else if (maxRatingsCount) {
      query.having('COUNT(rating.id) <= :maxRatingsCount', {
        maxRatingsCount,
      });
    } else if (minRatingsCount) {
      query.having('COUNT(rating.id) >= :minRatingsCount', {
        minRatingsCount,
      });
    }

    const m = minRatingsCount;
    const C = 60;

    const result = await query
      .addSelect(
        `((1.0 * COUNT(rating.id) / (COUNT(rating.id) + ${m})) * AVG(rating.rating)) + ((1.0 * ${m} / (COUNT(rating.id) + ${m})) * ${C})`,
        'weighted_rating',
      )
      .orderBy('weighted_rating', 'DESC', 'NULLS LAST')
      .addOrderBy('ur.releaseId', 'DESC')
      .limit(100)
      .getRawMany();

    const ids = result
      .slice((page - 1) * pageSize, page * pageSize)
      .map((i) => i.releaseId);

    const releases = await this.getReleasesByIdsWithStats(ids);

    return {
      releases,
      totalItems: result.length,
    };
  }

  async createRelease({
    changes: {
      title,
      titleLatin,
      artistsIds,
      date,
      labelsIds,
      languagesIds,
      tracks,
      type,
      imagePath,
      explicitCoverArt,
    },
  }: ReleaseSubmission) {
    const id = genId();

    try {
      const normalizedDate = normalizeDate(date);

      await this.releasesRepository.insert({
        id,
        title,
        titleLatin,
        type,
        date: normalizedDate.fullDate,
        datePrecision: normalizedDate.precision,
        imagePath: imagePath,
        explicitCoverArt: explicitCoverArt,
      });
      const release = await this.releasesRepository.findOne({
        where: {
          id,
        },
      });

      const artists = await this.artistsRepository.find({
        where: {
          id: In(artistsIds),
        },
        select: ['id'],
      });

      await this.releaseArtistRepository
        .createQueryBuilder()
        .insert()
        .into(ReleaseArtist)
        .values(
          artists.map((a, i) => ({
            artistId: a.id,
            releaseId: release.id,
          })),
        )
        .execute();

      if (languagesIds && languagesIds.length !== 0) {
        await this.releaseLanguageRepository
          .createQueryBuilder()
          .insert()
          .into(ReleaseLanguage)
          .values(
            languagesIds.map((lId) => ({
              languageId: lId,
              releaseId: release.id,
            })),
          )
          .execute();
      }

      if (labelsIds && labelsIds.length !== 0 && labelsIds[0].length !== 0) {
        await this.releaseLabelRepository
          .createQueryBuilder()
          .insert()
          .into(ReleaseLabel)
          .values(
            labelsIds.map((lId) => ({
              labelId: lId,
              releaseId: release.id,
            })),
          )
          .execute();
      }

      if (tracks && tracks.length !== 0) {
        await this.tracksRepository
          .createQueryBuilder()
          .insert()
          .into(Track)
          .values(
            tracks.map((t, i) => ({
              id: genId(),
              releaseId: release.id,
              track: t.track,
              order: i,
              title: t.title,
              durationMs: t.durationMs || undefined,
            })),
          )
          .execute();
      }

      await this.redisService.invalidateReleasesCache(
        FindReleasesType.RecentlyAdded,
      );

      return release;
    } catch (err) {
      console.log('🚨 Failed to create release', err);
      console.log('🚨 Release Id', id);
      throw new InternalServerErrorException('failed to create release');
    }
  }

  async updateRelease(submission: ReleaseSubmission) {
    const _release = await this.releasesRepository.findOne({
      where: { id: submission.releaseId },
    });

    if (!_release) {
      throw new NotFoundException('Release not found');
    }

    const {
      title,
      titleLatin,
      date,
      type,
      imagePath,
      artistsIds,
      labelsIds,
      languagesIds,
      tracks,
      explicitCoverArt,
    } = submission.changes;

    // These fields cannot be null
    if (title) _release.title = title;
    if (date) {
      const normalizedDate = normalizeDate(date);
      _release.date = normalizedDate.fullDate;
      _release.datePrecision = normalizedDate.precision;
    }
    if (type) _release.type = type;
    if (artistsIds) {
      const releaseArtists = await this.releaseArtistRepository.find({
        where: { releaseId: _release.id },
        select: ['artistId'],
      });

      const { addedIds, removedIds } = compareIds(
        artistsIds,
        releaseArtists.map((ra) => ra.artistId),
      );

      addedIds.length > 0 &&
        addedIds.forEach(async (addedId) => {
          const _ra = this.releaseArtistRepository.create({
            artistId: addedId,
            releaseId: _release.id,
          });
          await this.releaseArtistRepository.save(_ra);
        });

      removedIds.length > 0 &&
        removedIds.forEach(async (removedId) => {
          await this.releaseArtistRepository.delete({
            artistId: removedId,
            releaseId: _release.id,
          });
        });
    }

    // These fields can be null
    _release.titleLatin = titleLatin || null;
    _release.imagePath = imagePath || null;
    _release.explicitCoverArt = explicitCoverArt || null;

    // labels
    const releaseLabels = await this.releaseLabelRepository.find({
      where: { releaseId: _release.id },
      select: ['labelId'],
    });

    const { addedIds: addLabelIds, removedIds: removeLabelIds } = compareIds(
      labelsIds,
      releaseLabels.map((rl) => rl.labelId),
    );

    addLabelIds.length > 0 &&
      addLabelIds.forEach(async (addedId) => {
        const _rl = this.releaseLabelRepository.create({
          labelId: addedId,
          releaseId: _release.id,
        });
        await this.releaseLabelRepository.save(_rl);
      });

    removeLabelIds.length > 0 &&
      removeLabelIds.forEach(async (removedId) => {
        await this.releaseLabelRepository.delete({
          labelId: removedId,
          releaseId: _release.id,
        });
      });

    // languages
    const releaseLanguages = await this.releaseLanguageRepository.find({
      where: { releaseId: _release.id },
      select: ['languageId'],
    });

    const { addedIds: addLanguageIds, removedIds: removeLanguageIds } =
      compareIds(
        languagesIds,
        releaseLanguages.map((rl) => rl.languageId),
      );

    addLanguageIds.length > 0 &&
      addLanguageIds.forEach(async (addedId) => {
        const _rl = this.releaseLanguageRepository.create({
          languageId: addedId,
          releaseId: _release.id,
        });
        await this.releaseLanguageRepository.save(_rl);
      });

    removeLanguageIds.length > 0 &&
      removeLanguageIds.forEach(async (removedId) => {
        await this.releaseLanguageRepository.delete({
          languageId: removedId,
          releaseId: _release.id,
        });
      });

    // tracks
    await this.updateTracks(_release.id, tracks);

    const release = await this.releasesRepository.save(_release);

    await this.redisService.invalidateReleaseCache(release.id);

    return release;
  }

  async deleteRelease(id: string) {
    await Promise.all([
      this.commentsService.deleteCommentsByEntity(
        CommentEntityType.RELEASE,
        id,
      ),
      this.releasesRepository.delete(id),
    ]);

    await this.redisService.invalidateReleaseCache(id);

    return true;
  }

  private async updateTracks(
    releaseId: string,
    newTracks: TrackChanges[] = [],
  ) {
    const oldTracks = await this.tracksRepository
      .createQueryBuilder('t')
      .where('t.releaseId = :releaseId', { releaseId })
      .orderBy('t.order', 'ASC')
      .getMany();

    const tracksToAdd: Partial<Track>[] = [];
    const tracksToUpdate: Partial<Track>[] = [];
    const tracksToRemove: Track[] = [];

    const oldTrackMap = new Map(oldTracks.map((t) => [t.id, t]));

    // Check for tracks to add or update
    newTracks.forEach((newTrack, order) => {
      if (newTrack.id) {
        const existingTrack = oldTrackMap.get(newTrack.id);
        if (existingTrack) {
          if (
            existingTrack.track !== newTrack.track ||
            existingTrack.title !== newTrack.title ||
            existingTrack.durationMs !== newTrack.durationMs ||
            existingTrack.order !== order
          ) {
            tracksToUpdate.push({
              id: existingTrack.id,
              track: newTrack.track,
              title: newTrack.title,
              durationMs: newTrack.durationMs || null,
              order,
            });
          }

          // Remove from Map
          oldTrackMap.delete(newTrack.id);
        } else {
          tracksToAdd.push({ ...newTrack, order, releaseId });
        }
      } else {
        tracksToAdd.push({ ...newTrack, order, releaseId });
      }
    });

    // Remove remaining tracks
    tracksToRemove.push(...oldTrackMap.values());

    if (tracksToRemove.length > 0) {
      await this.tracksRepository.remove(tracksToRemove);
    }

    if (tracksToUpdate.length > 0) {
      await Promise.all(
        tracksToUpdate.map((track) =>
          this.tracksRepository.update({ id: track.id }, track),
        ),
      );
    }

    if (tracksToAdd.length > 0) {
      await this.tracksRepository
        .createQueryBuilder()
        .insert()
        .into(Track)
        .values(
          tracksToAdd.map((t) => ({
            ...t,
            id: genId(),
          })),
        )
        .execute();
    }
  }

  async mergeReleases(mergeFromId: string, mergeIntoId: string) {
    const mergeFrom = await this.releasesRepository.findOne({
      where: { id: mergeFromId },
    });
    const mergeInto = await this.releasesRepository.findOne({
      where: { id: mergeIntoId },
    });

    if (!mergeFrom || !mergeInto) {
      throw new Error('One or both releases not found');
    }

    await this.entitiesService.mergeReleaseActivities(mergeFromId, mergeIntoId);

    await this.entitiesService.disapproveSubmissionsForEntity(
      'release',
      mergeFromId,
    );

    await this.releasesRepository.delete(mergeFromId);

    return {
      mergedFrom: mergeFrom.title,
      mergedInto: mergeInto.title,
    };
  }
}

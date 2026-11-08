import { MigrationInterface, QueryRunner } from 'typeorm';

export class ReleaseGenreReleaseIndex1794163958698
  implements MigrationInterface
{
  name = 'ReleaseGenreReleaseIndex1794163958698';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `CREATE INDEX "IDX_f743827e7500c17373e57c8542" ON "release_genre" ("releaseId") `,
    );
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `DROP INDEX "public"."IDX_f743827e7500c17373e57c8542"`,
    );
  }
}

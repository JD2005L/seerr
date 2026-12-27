// Show requests Seerr hands to Sonarr without searching.
//
// Levac TV asks for a show an episode at a time (James, 2026-11-07: "only download the first
// episode, and then have a button to download next episode"). Seerr requests whole seasons and,
// with automatic search on, has Sonarr search the whole series at once, which grabs season
// packs. A request made with `skipSearch` still goes to Sonarr, just without that search: the
// Media Pipeline then has Sonarr watch only the episodes asked for and searches for those.
// Every other request keeps automatic search.
//
// The flag lives on the entity while it's being created (the auto-approved path sends it to
// Sonarr inside the same save) and in a small table for an approval later on (Levac TV approves
// Kids' requests right after making them). A side table instead of a column keeps upstream
// migrations untouched, like media_fanout_intent.
import datasource from '@server/datasource';

// PostgreSQL wants $1, $2...; SQLite takes ?.
function sql(text: string): string {
  let n = 0;
  return datasource.options.type === 'postgres'
    ? text.replace(/\?/g, () => `$${++n}`)
    : text;
}

async function ensureTable(): Promise<void> {
  await datasource.query(
    `create table if not exists media_request_nosearch
    (requestId integer primary key, createdAt timestamp default CURRENT_TIMESTAMP)`
  );
}

export async function rememberNoSearch(requestId: number): Promise<void> {
  if (!Number.isSafeInteger(requestId) || requestId <= 0) return;
  await ensureTable();
  await datasource.query(
    sql(
      'insert into media_request_nosearch (requestId) values (?) on conflict (requestId) do nothing'
    ),
    [requestId]
  );
}

export async function skipsSearch(entity: {
  id?: number;
  skipSearch?: boolean;
}): Promise<boolean> {
  if (entity.skipSearch === true) return true;
  if (!entity.id) return false;
  await ensureTable();
  const rows: unknown[] = await datasource.query(
    sql('select requestId from media_request_nosearch where requestId = ?'),
    [entity.id]
  );
  return rows.length > 0;
}

/**
 * The episodes a `skipSearch` request is for, once the Media Pipeline has them.
 * The copy worker reads these: a request for one episode of a season somebody
 * else has fetched whole gets that episode, not the season. Episode 0 stands for
 * the whole season.
 */
export async function rememberEpisodes(
  requestId: number,
  episodes: [season: number, episode: number][]
): Promise<void> {
  await datasource.query(
    `create table if not exists media_request_episode
    (requestId integer not null, season integer not null, episode integer not null,
    primary key (requestId, season, episode))`
  );
  for (const [season, episode] of episodes)
    await datasource.query(
      sql(
        `insert into media_request_episode (requestId, season, episode)
        values (?, ?, ?) on conflict (requestId, season, episode) do nothing`
      ),
      [requestId, season, episode]
    );
}

/** Which of these requests were made with `skipSearch` (server/lib/showEpisodes.ts). */
export async function noSearchAmong(requestIds: number[]): Promise<number[]> {
  const ids = requestIds.filter((id) => Number.isSafeInteger(id) && id > 0);
  if (!ids.length) return [];
  await ensureTable();
  const rows: { id: number | string }[] = await datasource.query(
    sql(
      `select requestId as id from media_request_nosearch
      where requestId in (${ids.map(() => '?').join(',')})`
    ),
    ids
  );
  return rows.map((r) => Number(r.id));
}

// SPDX-License-Identifier: FSL-1.1-ALv2
// Copyright (C) 2026 cedya77 and AIOMetadata contributors, see NOTICE
import { createHash } from 'crypto';
import { mapWithConcurrency } from '../utils/concurrency';
import { imdbEpisodeList } from './imdbEpisodeList';
import { cinemetaNumbersFor, fitsImdbBetter, type NumberedEpisode } from './imdbEpisodeNumbers';
import redis from './redisClient';
import type { StremioEvent } from './stremioEvents';
import type { WatchStatePull } from './watchState';

// A video's id keeps the provider's numbers: trackers, saved rows and Jellyfin items all read it that way.
// Where IMDb numbers the episode otherwise, `_streamId` holds the id Stremio clients and stream addons are given.

const EPISODE_ID = /^(tt\d+|tmdb:\d+|tvdb:\d+):(\d+):(\d+)$/;
const RENUMBERED_SHOWS = 'stream-ids:renumbered-shows';
const SENT_TTL_SECONDS = 90 * 24 * 60 * 60;
const AS_KEPT = '-';

/** Each kept id that IMDb numbers otherwise, with the id sent in its place. */
type SentIds = Map<string, string>;

const sentKey = (userUUID: string): string => `stream-ids:sent:${userUUID}`;
const numbersKey = (digest: string): string => `stream-ids:numbers:${digest}`;
const digestOf = (text: string): string => createHash('sha256').update(text).digest('hex').slice(0, 16);

const showOf = (id: unknown): string | null => (typeof id === 'string' ? EPISODE_ID.exec(id)?.[1] ?? null : null);

/** The renumbered shows as last seen, for when Redis is away. */
const knownRenumbered = new Set<string>();

/** Redis when it can answer now: a command sent while it is away would hold the request. */
const readyRedis = () => (redis?.status === 'ready' ? redis : null);

/** Remembers the shows IMDb numbers otherwise, so only their ids are looked up on the way back. */
function noteRenumbered(shows: Set<string>): void {
  for (const show of shows) knownRenumbered.add(show);
  if (redis && shows.size) redis.sadd(RENUMBERED_SHOWS, ...shows).catch(() => undefined);
}

/**
 * The videos with `_streamId` on each episode IMDb numbers otherwise. `airDates` are the provider's, in the videos' order.
 * `unread` when Cinemeta (undefined for a failed read) or IMDb's list was needed and could not be read.
 */
export function withStreamIds(videos: any[], airDates: Array<string | null | undefined>, imdbId: string | null | undefined, cinemeta: { videos?: any[] } | null | undefined): { videos: any[]; unread: boolean } {
  const asTheyAre = { videos, unread: cinemeta === undefined };
  if (!imdbId || !cinemeta?.videos?.length) return asTheyAre;
  const episodes: NumberedEpisode[] = [];
  const shows = new Set<string>([imdbId]);
  for (const [i, video] of videos.entries()) {
    if (!(video.season > 0)) continue;
    // An id that is not in the video's own numbers was matched to another list already.
    const show = showOf(video.id);
    if (!show || video.id !== `${show}:${video.season}:${video.episode}` || (show.startsWith('tt') && show !== imdbId)) return asTheyAre;
    shows.add(show);
    episodes.push({ season: video.season, episode: video.episode, aired: airDates[i] });
  }
  const numbers = cinemetaNumbersFor(episodes, cinemeta.videos.map((video) => ({ season: video.season, episode: video.episode ?? video.number, aired: video.released || video.firstAired })));
  if (!numbers.size) return asTheyAre;
  const imdb = imdbEpisodeList();
  if (!imdb) return { videos, unread: true };
  if (!fitsImdbBetter(episodes, numbers, (season, episode) => imdb.has(imdbId, season, episode))) return asTheyAre;
  noteRenumbered(shows);
  const renumbered = videos.map((video) => {
    const number = video.season > 0 ? numbers.get(`${video.season}:${video.episode}`) : undefined;
    return number ? { ...video, _streamId: `${imdbId}:${number}` } : video;
  });
  return { videos: renumbered, unread: false };
}

/** Remembers how a user was sent a show, so an id coming back is read as it went out, whatever was rebuilt since. */
async function rememberSent(userUUID: string, shows: string[], sent: SentIds): Promise<void> {
  if (!redis || !shows.length) return;
  let digest = AS_KEPT;
  if (sent.size) {
    const numbers = JSON.stringify([...sent]);
    digest = digestOf(numbers);
    if (!(await redis.expire(numbersKey(digest), SENT_TTL_SECONDS))) await redis.set(numbersKey(digest), numbers, 'EX', SENT_TTL_SECONDS);
  }
  await redis.hset(sentKey(userUUID), ...shows.flatMap((show) => [show, digest]));
  await redis.expire(sentKey(userUUID), SENT_TTL_SECONDS);
}

function metaForClient(meta: any, userUUID?: string): any {
  if (!Array.isArray(meta?.videos)) return meta;
  const shows = new Set<string>();
  const sent: SentIds = new Map();
  for (const video of meta.videos) {
    const show = showOf(video?.id);
    if (show) shows.add(show);
    if (!video?._streamId || video._streamId === video.id) continue;
    sent.set(video.id, video._streamId);
    shows.add(showOf(video._streamId)!);
  }
  if (sent.size) noteRenumbered(shows);
  if (userUUID) rememberSent(userUUID, [...shows], sent).catch(() => undefined);
  if (!meta.videos.some((video: any) => video?._streamId)) return meta;
  const defaultVideoId = meta.behaviorHints?.defaultVideoId;
  return {
    ...meta,
    videos: meta.videos.map((video: any) => {
      if (!video?._streamId) return video;
      const { _streamId, ...rest } = video;
      return { ...rest, id: _streamId };
    }),
    ...(sent.has(defaultVideoId) ? { behaviorHints: { ...meta.behaviorHints, defaultVideoId: sent.get(defaultVideoId) } } : {}),
  };
}

/** A meta, catalog or calendar answer as a Stremio client is sent it. */
export function withClientIds(payload: any, userUUID?: string): any {
  if (payload?.meta) return { ...payload, meta: metaForClient(payload.meta, userUUID) };
  // These can list only some of a show's episodes, so they are no record of how it was sent.
  for (const list of ['metas', 'metasDetailed']) {
    if (Array.isArray(payload?.[list])) return { ...payload, [list]: payload[list].map((meta: any) => metaForClient(meta)) };
  }
  return payload;
}

/** The show's episodes as this configuration builds them now; null when they could not be read. */
async function episodesOf(userUUID: string, show: string): Promise<Array<{ id: string; _streamId?: string }> | null> {
  const index = await require('./jellyfin/episodeIndex').seriesIndex(userUUID, show).catch(() => null);
  return index?.videos ?? null;
}

/** How the user was last sent the show, or would be now if nothing is recorded; null when neither could be read. */
async function sentIds(userUUID: string, show: string): Promise<SentIds | null> {
  const store = readyRedis();
  try {
    if (store) {
      const digest = await store.hget(sentKey(userUUID), show);
      if (digest === AS_KEPT) return new Map();
      const numbers = digest ? await store.get(numbersKey(digest)) : null;
      if (numbers) return new Map(JSON.parse(numbers));
      if (!knownRenumbered.has(show) && !(await store.sismember(RENUMBERED_SHOWS, show))) return new Map();
    }
  } catch {
    // Redis unreadable: the episode list decides
  }
  const episodes = await episodesOf(userUUID, show);
  return episodes && new Map(episodes.flatMap((video): Array<[string, string]> => (video._streamId ? [[video.id, video._streamId]] : [])));
}

/** The id stream and subtitle addons know an episode by. */
export async function toStreamId(userUUID: string, videoId: string): Promise<string> {
  const show = showOf(videoId);
  if (!show) return videoId;
  return (await episodesOf(userUUID, show))?.find((video) => video.id === videoId)?._streamId ?? videoId;
}

async function fromStreamIds(userUUID: string, ids: string[]): Promise<string[]> {
  const shows = [...new Set(ids.map(showOf))].filter((show): show is string => show !== null);
  const kept = new Map<string, string>();
  await mapWithConcurrency(shows, 4, async (show: string) => {
    for (const [id, sent] of (await sentIds(userUUID, show)) ?? []) kept.set(sent, id);
  });
  return ids.map((id) => kept.get(id) ?? id);
}

/** The id kept here for one a Stremio client sent back. */
export async function fromStreamId(userUUID: string, id: string): Promise<string> {
  return (await fromStreamIds(userUUID, [id]))[0];
}

export async function eventFromClient<T extends StremioEvent>(userUUID: string, event: T): Promise<T> {
  return event.resource === 'player'
    ? { ...event, videoId: await fromStreamId(userUUID, event.videoId) }
    : { ...event, videoIds: await fromStreamIds(userUUID, event.videoIds) };
}

/** A pushed playback report's id and body, its season and episode following the id they came with. */
export async function reportFromClient(userUUID: string, id: string, body: any): Promise<{ id: string; body: any }> {
  const ownId = await fromStreamId(userUUID, id);
  if (!body || typeof body !== 'object') return { id: ownId, body };
  const own = { ...body };
  const sent = typeof body.videoId === 'string' && body.videoId ? body.videoId : id;
  const video = await fromStreamId(userUUID, sent);
  if (video !== sent) {
    const [, , season, episode] = EPISODE_ID.exec(video)!;
    if (typeof body.videoId === 'string' && body.videoId) own.videoId = video;
    if (body.season !== undefined) own.season = Number(season);
    if (body.episode !== undefined) own.episode = Number(episode);
  }
  if (Array.isArray(body.videos)) {
    const ids = await fromStreamIds(userUUID, body.videos.map((entry: any) => entry?.videoId));
    own.videos = body.videos.map((entry: any, i: number) => (typeof entry?.videoId === 'string' ? { ...entry, videoId: ids[i] } : entry));
  }
  return { id: ownId, body: own };
}

async function renumberedShows(): Promise<string[]> {
  const shows = await readyRedis()?.smembers(RENUMBERED_SHOWS).catch(() => null);
  for (const show of shows ?? []) knownRenumbered.add(show);
  return [...knownRenumbered];
}

/** Changes when a show starts or stops being sent to the user under IMDb's numbers, so a reader holding older ids asks again. */
export async function numberingVersion(userUUID: string): Promise<string> {
  const shows = (await renumberedShows()).sort();
  if (!shows.length) return '';
  const sent = (await readyRedis()?.hmget(sentKey(userUUID), ...shows).catch(() => null)) ?? [];
  return digestOf(shows.map((show, i) => `${show}=${sent[i] ?? ''}`).join(','));
}

/** A watch-state answer under the ids its reader was given. */
export async function pullForClient(userUUID: string, pull: WatchStatePull): Promise<WatchStatePull> {
  const renumbered = new Set(await renumberedShows());
  if (!renumbered.size) return pull;
  const listed = [...pull.items.map((item) => item.videoId), ...(pull.watched?.episodes ?? []), ...(pull.watched?.nextUp ?? []).map((row) => row.videoId)];
  const shows = [...new Set(listed.map(showOf))].filter((show): show is string => show !== null && renumbered.has(show));
  const streamIds = new Map<string, string>();
  let version = pull.version;
  await mapWithConcurrency(shows, 4, async (show: string) => {
    const sent = await sentIds(userUUID, show);
    // Without a version the reader asks again rather than keep ids that could not be checked.
    if (!sent) version = '';
    for (const [id, streamId] of sent ?? []) streamIds.set(id, streamId);
  });
  const sent = (id: string): string => streamIds.get(id) ?? id;
  return {
    ...pull,
    version,
    items: pull.items.map((item) => ({ ...item, videoId: sent(item.videoId) })),
    ...(pull.watched ? {
      watched: {
        ...pull.watched,
        episodes: [...new Set(pull.watched.episodes.map(sent))],
        nextUp: pull.watched.nextUp.map((row) => ({ ...row, videoId: sent(row.videoId) })),
      },
    } : {}),
  };
}

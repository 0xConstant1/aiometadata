// SPDX-License-Identifier: FSL-1.1-ALv2
// Copyright (C) 2026 cedya77 and AIOMetadata contributors, see NOTICE
import { promises as fs } from 'fs';
import path from 'path';
import { createGunzip } from 'zlib';
import { pipeline } from 'stream';
import { request } from 'undici';
import consola from 'consola';
const buildInfo = require('./buildInfo');

// IMDb's own season and episode numbers. Cinemeta's come from TVDB and TMDB as often as from IMDb.

const logger = consola.withTag('IMDb Episodes');

const DATASET_URL = 'https://datasets.imdbws.com/title.episode.tsv.gz';
const SAVED_PATH = path.join(process.cwd(), 'addon', 'data', 'imdb-episodes.bin');
const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;
const BYTES_PER_BLOCK = 12;
const MAX_SEASON = 4095;
const MAX_EPISODE = 65535;

/** One number for 32 episodes of a season: the show, the season and which 32. */
const blockOf = (show: number, season: number, episode: number): number => (show * 4096 + season) * 2048 + (episode >>> 5);

/** Which episodes exist, as sorted blocks with a bit for each of their 32 episodes. */
export class EpisodeList {
  private constructor(private readonly blocks: Float64Array, private readonly bits: Uint32Array) {}

  get size(): number {
    return this.blocks.length;
  }

  has(imdbId: string, season: number, episode: number): boolean {
    if (season > MAX_SEASON || episode > MAX_EPISODE) return false;
    const block = blockOf(Number(imdbId.slice(2)), season, episode);
    let lo = 0;
    let hi = this.blocks.length - 1;
    while (lo <= hi) {
      const mid = (lo + hi) >>> 1;
      if (this.blocks[mid] === block) return ((this.bits[mid] >>> (episode & 31)) & 1) === 1;
      if (this.blocks[mid] < block) lo = mid + 1;
      else hi = mid - 1;
    }
    return false;
  }

  /** Parses title.episode.tsv: the episode's id, its show's, season, episode. */
  static async fromTsv(chunks: AsyncIterable<string>): Promise<EpisodeList> {
    const found = new Map<number, number>();
    let rest = '';
    const read = (line: string): void => {
      const [, show, seasonText, episodeText] = line.split('\t');
      const season = Number(seasonText);
      const episode = Number(episodeText);
      if (!(season > 0 && season <= MAX_SEASON && episode > 0 && episode <= MAX_EPISODE)) return;
      const block = blockOf(Number(show.slice(2)), season, episode);
      found.set(block, ((found.get(block) ?? 0) | (1 << (episode & 31))) >>> 0);
    };
    for await (const chunk of chunks) {
      const lines = (rest + chunk).split('\n');
      rest = lines.pop()!;
      lines.forEach(read);
    }
    if (rest) read(rest);
    const blocks = Float64Array.from(found.keys()).sort();
    return new EpisodeList(blocks, Uint32Array.from(blocks, (block) => found.get(block)!));
  }

  toBuffer(): Buffer {
    return Buffer.concat([Buffer.from(this.blocks.buffer), Buffer.from(this.bits.buffer)]);
  }

  static fromBuffer(saved: Buffer): EpisodeList | null {
    const count = saved.length / BYTES_PER_BLOCK;
    if (!count || !Number.isInteger(count)) return null;
    const bytes = new Uint8Array(saved).buffer;
    return new EpisodeList(new Float64Array(bytes, 0, count), new Uint32Array(bytes, count * 8, count));
  }
}

let list: EpisodeList | null = null;

/** Null until it has been read. */
export const imdbEpisodeList = (): EpisodeList | null => list;

async function download(): Promise<void> {
  const response = await request(DATASET_URL, {
    headers: { 'User-Agent': `AIOMetadata/${buildInfo.version}` },
    headersTimeout: 60_000,
    bodyTimeout: 120_000,
  });
  if (response.statusCode !== 200) {
    await response.body.dump();
    throw new Error(`HTTP ${response.statusCode}`);
  }
  // pipeline, not pipe: a body error has to reach the reader or the parse never ends.
  const text = pipeline(response.body, createGunzip(), () => {}).setEncoding('latin1');
  const next = await EpisodeList.fromTsv(text);
  if (!next.size) throw new Error('the file has no episodes');
  list = next;
  const partial = `${SAVED_PATH}.${process.pid}.tmp`;
  await fs.mkdir(path.dirname(SAVED_PATH), { recursive: true });
  await fs.writeFile(partial, next.toBuffer());
  await fs.rename(partial, SAVED_PATH);
}

async function refresh(): Promise<void> {
  let wait = DAY_MS;
  try {
    await download();
    logger.success('IMDb episode numbers updated.');
  } catch (error) {
    wait = HOUR_MS;
    logger.warn('Could not update the IMDb episode numbers, trying again in an hour:', (error as Error).message);
  }
  setTimeout(refresh, wait).unref();
}

/** Serves the saved copy at once and downloads a new one when it is a day old. */
export async function initializeImdbEpisodeList(): Promise<void> {
  let age = Infinity;
  try {
    list = EpisodeList.fromBuffer(await fs.readFile(SAVED_PATH));
    if (list) age = Date.now() - (await fs.stat(SAVED_PATH)).mtimeMs;
  } catch {
    // Nothing saved yet
  }
  if (age < DAY_MS) setTimeout(refresh, DAY_MS - age).unref();
  else void refresh();
}

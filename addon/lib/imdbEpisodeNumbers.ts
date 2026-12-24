// SPDX-License-Identifier: FSL-1.1-ALv2
// Copyright (C) 2026 cedya77 and AIOMetadata contributors, see NOTICE

// TVDB and TMDB split some shows into other seasons than IMDb does, and stream addons read IMDb's numbers.
// The provider's list and Cinemeta's are paired in airing order, which stands only if the air dates agree and
// IMDb's own list has more of the new numbers. Cinemeta alone cannot say, as its numbers come from several sources.

export interface NumberedEpisode { season: number; episode: number; aired?: string | null }

const MAX_DAYS_APART = 2;
const MIN_AGREEING_IN_SEASON = 0.9;

const DAY_MS = 24 * 60 * 60 * 1000;
const keyOf = (e: { season: number; episode: number }): string => `${e.season}:${e.episode}`;

function dayOf(aired: string | null | undefined): number | null {
  const at = aired ? Date.parse(aired) : NaN;
  return Number.isFinite(at) ? Math.floor(at / DAY_MS) : null;
}

function regularEpisodes(list: NumberedEpisode[]): NumberedEpisode[] {
  const seen = new Set<string>();
  return list
    .filter((e) => {
      if (!Number.isInteger(e.season) || !Number.isInteger(e.episode) || e.season < 1 || e.episode < 1 || seen.has(keyOf(e))) return false;
      seen.add(keyOf(e));
      return true;
    })
    .sort((a, b) => a.season - b.season || a.episode - b.episode);
}

/** The provider's `season:episode` to Cinemeta's, for each episode Cinemeta numbers otherwise. Empty when nothing differs or the dates disagree. */
export function cinemetaNumbersFor(providerEpisodes: NumberedEpisode[], cinemetaEpisodes: NumberedEpisode[]): Map<string, string> {
  const none = new Map<string, string>();
  const ours = regularEpisodes(providerEpisodes);
  const theirs = regularEpisodes(cinemetaEpisodes);
  const paired = Math.min(ours.length, theirs.length);
  if (!paired) return none;

  const last = paired - 1;
  const seasons = new Map<string, { episodes: number; agree: number }>();
  let moved = 0;
  for (let i = 0; i < paired; i++) {
    if (keyOf(ours[i]) !== keyOf(theirs[i])) moved++;
    const day = dayOf(ours[i].aired);
    const theirDay = dayOf(theirs[i].aired);
    const agree = day !== null && theirDay !== null && Math.abs(day - theirDay) <= MAX_DAYS_APART;
    for (const key of [`ours:${ours[i].season}`, `theirs:${theirs[i].season}`]) {
      const season = seasons.get(key) ?? { episodes: 0, agree: 0 };
      season.episodes++;
      if (agree) season.agree++;
      seasons.set(key, season);
    }
  }
  if (!moved) return none;
  for (const season of seasons.values()) if (season.agree < season.episodes * MIN_AGREEING_IN_SEASON) return none;

  const numbers = new Map<string, string>();
  const taken = new Set(theirs.slice(0, paired).map(keyOf));
  const { season: lastSeason, episode: lastEpisode } = ours[last];
  // A season Cinemeta does not list yet keeps its number, unless that number is another episode's there.
  const isNewSeason = (e: NumberedEpisode): boolean => e.season > lastSeason;
  const shifted = ours.slice(paired).some((e) => isNewSeason(e) && taken.has(keyOf(e)));
  for (let i = 0; i < ours.length; i++) {
    const own = keyOf(ours[i]);
    let theirNumber = own;
    if (i < paired) theirNumber = keyOf(theirs[i]);
    // Cinemeta lists new episodes late, so the running season carries on from the last one it has.
    else if (!isNewSeason(ours[i])) theirNumber = keyOf({ season: theirs[last].season, episode: theirs[last].episode + ours[i].episode - lastEpisode });
    else if (shifted) theirNumber = keyOf({ season: theirs[last].season + ours[i].season - lastSeason, episode: ours[i].episode });
    if (i >= paired) {
      if (taken.has(theirNumber)) return none;
      taken.add(theirNumber);
    }
    if (theirNumber !== own) numbers.set(own, theirNumber);
  }
  return numbers;
}

/** Whether IMDb's own list has more of the show's episodes under the new numbers than under the provider's. */
export function fitsImdbBetter(providerEpisodes: NumberedEpisode[], numbers: Map<string, string>, isOnImdb: (season: number, episode: number) => boolean): boolean {
  let gained = 0;
  for (const own of regularEpisodes(providerEpisodes)) {
    const [season, episode] = (numbers.get(keyOf(own)) ?? keyOf(own)).split(':').map(Number);
    gained += Number(isOnImdb(season, episode)) - Number(isOnImdb(own.season, own.episode));
  }
  return gained > 0;
}

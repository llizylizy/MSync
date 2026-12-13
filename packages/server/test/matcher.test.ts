import assert from 'node:assert/strict';
import test from 'node:test';
import type { Track } from '@msync/shared';
import { matchTrack } from '../src/matching/matcher.js';

function makeTrack(overrides: Partial<Track> = {}): Track {
  return {
    externalId: '1',
    platform: 'netease',
    title: '晴天',
    artists: ['周杰伦'],
    album: '叶惠美',
    durationMs: 269000,
    ...overrides,
  };
}

test('matchTrack returns confident for exact/normalized CJK + Traditional/Simplified match', () => {
  const source = makeTrack({
    title: '晴天',
    artists: ['周杰倫'],
    album: '葉惠美',
    durationMs: 269000,
  });
  const candidate = makeTrack({
    externalId: 'sp1',
    platform: 'spotify',
    title: '晴天',
    artists: ['周杰伦'],
    album: '叶惠美',
    durationMs: 269800,
  });

  const res = matchTrack(source, [candidate]);
  assert.equal(res.status, 'confident');
  assert.equal(res.bestMatch?.track.externalId, 'sp1');
  assert.ok((res.bestMatch?.score.composite ?? 0) >= 0.88);
});

test('matchTrack extracts feat. artists from title cleanly', () => {
  const source = makeTrack({
    title: '珊瑚海 (feat. 梁心颐)',
    artists: ['周杰伦'],
    album: '十一月的萧邦',
    durationMs: 256000,
  });
  const candidate = makeTrack({
    externalId: 'sp2',
    platform: 'spotify',
    title: '珊瑚海',
    artists: ['周杰伦', '梁心颐'],
    album: '十一月的萧邦',
    durationMs: 256500,
  });

  const res = matchTrack(source, [candidate]);
  assert.equal(res.status, 'confident');
});

test('matchTrack marks Live vs Studio version conflict as uncertain', () => {
  const source = makeTrack({
    title: '稻香',
    artists: ['周杰伦'],
    album: '魔杰座',
    durationMs: 223000,
  });
  const liveCand = makeTrack({
    externalId: 'sp-live',
    platform: 'spotify',
    title: '稻香 (Live)',
    artists: ['周杰伦'],
    album: '魔杰座演唱会',
    durationMs: 224000,
  });

  const res = matchTrack(source, [liveCand]);
  assert.equal(res.status, 'uncertain');
  assert.equal(res.bestMatch?.score.versionConflict, true);
});

test('matchTrack marks large duration difference (>5s) as uncertain', () => {
  const source = makeTrack({
    title: 'Yellow',
    artists: ['Coldplay'],
    album: 'Parachutes',
    durationMs: 266000,
  });
  const extended = makeTrack({
    externalId: 'sp-ext',
    platform: 'spotify',
    title: 'Yellow',
    artists: ['Coldplay'],
    album: 'Parachutes',
    durationMs: 280000, // 14s difference
  });

  const res = matchTrack(source, [extended]);
  assert.equal(res.status, 'uncertain');
});

test('matchTrack marks ambiguous close tie between two candidates as uncertain', () => {
  const source = makeTrack({
    title: 'Fix You',
    artists: ['Coldplay'],
    album: 'X&Y',
    durationMs: 295000,
  });
  const cand1 = makeTrack({
    externalId: 'sp-a',
    platform: 'spotify',
    title: 'Fix You',
    artists: ['Coldplay'],
    album: 'X&Y',
    durationMs: 295000,
  });
  const cand2 = makeTrack({
    externalId: 'sp-b',
    platform: 'spotify',
    title: 'Fix You',
    artists: ['Coldplay'],
    album: 'X&Y (Deluxe)',
    durationMs: 295100,
  });

  const res = matchTrack(source, [cand1, cand2]);
  assert.equal(res.status, 'uncertain');
});

test('matchTrack uses ISRC fast-path when duration and version agree', () => {
  const source = makeTrack({
    title: 'Track A',
    artists: ['Artist X'],
    album: 'Album 1',
    durationMs: 200000,
    isrc: 'USRC17607839',
  });
  const cand = makeTrack({
    externalId: 'sp-isrc',
    platform: 'spotify',
    title: 'Track A - Remastered',
    artists: ['Artist X'],
    album: 'Greatest Hits',
    durationMs: 201000,
    isrc: 'USRC17607839',
  });

  const res = matchTrack(source, [cand]);
  assert.equal(res.status, 'confident');
  assert.equal(res.bestMatch?.score.isrcMatch, true);
});

test('matchTrack returns unmatched for unrelated tracks', () => {
  const source = makeTrack({
    title: 'Bohemian Rhapsody',
    artists: ['Queen'],
    album: 'A Night at the Opera',
    durationMs: 354000,
  });
  const unrelated = makeTrack({
    externalId: 'sp-no',
    platform: 'spotify',
    title: 'Completely Different Song',
    artists: ['Someone Else'],
    album: 'Other Album',
    durationMs: 180000,
  });

  const res = matchTrack(source, [unrelated]);
  assert.equal(res.status, 'unmatched');
});

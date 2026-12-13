import type { MatchAttribute, MatchCandidate, MatchResult, MatchScoreBreakdown, Track } from '@msync/shared';

export const DEFAULT_MATCH_ATTRIBUTES: MatchAttribute[] = ['title', 'artist', 'album'];

export interface MatchOptions {
  attributes?: MatchAttribute[];
}

const TRAD_TO_SIMP: Record<string, string> = {
  愛: '爱', 夢: '梦', 風: '风', 雲: '云', 雨: '雨', 電: '电', 聽: '听', 說: '说',
  歌: '歌', 聲: '声', 樂: '乐', 歡: '欢', 淚: '泪', 戀: '恋', 心: '心', 時: '时',
  間: '间', 華: '华', 語: '语', 國: '国', 粵: '粤', 經: '经', 典: '典', 精: '精',
  選: '选', 輯: '辑', 單: '单', 曲: '曲', 現場: '现场', 伴奏: '伴奏', 翻唱: '翻唱',
  純: '纯', 離: '离', 別: '别', 開: '开', 關: '关', 門: '门', 燈: '灯', 夜: '夜',
  長: '长', 舊: '旧', 實: '实', 體: '体', 飛: '飞', 鳥: '鸟', 海: '海', 邊: '边',
  花: '花', 葉: '叶', 紅: '红', 藍: '蓝', 黑: '黑', 白: '白', 銀: '银', 金: '金',
  龍: '龙', 鳳: '凤', 雙: '双', 節: '节', 奏: '奏', 動: '动', 靜: '静', 溫: '温',
  柔: '柔', 傷: '伤', 痛: '痛', 記: '记', 憶: '忆', 忘: '忘', 懷: '怀', 念: '念',
  錯: '错', 過: '过', 遇: '遇', 見: '见', 尋: '寻', 找: '找', 回: '回', 來: '来',
  去: '去', 歸: '归', 路: '路', 遠: '远', 近: '近', 高: '高', 低: '低', 深: '深',
  淺: '浅', 變: '变', 化: '化', 無: '无', 盡: '尽', 頭: '头', 尾: '尾', 終: '终',
  點: '点', 線: '线', 面: '面', 影: '影', 畫: '画', 詩: '诗', 寫: '写', 讀: '读',
  畫家: '画家', 歲: '岁', 月: '月', 年: '年', 萬: '万', 億: '亿', 兩: '两', 個: '个',
  這: '这', 那: '那', 裡: '里', 邊緣: '边缘', 讓: '让', 給: '给', 對: '对', 誰: '谁',
  麼: '么', 為: '为', 嗎: '吗', 呢: '呢', 吧: '吧', 啊: '啊', 喔: '喔', 哦: '哦',
  陳: '陈', 張: '张', 黃: '黄', 劉: '刘', 楊: '杨', 趙: '赵', 吳: '吴', 周: '周',
  謝: '谢', 羅: '罗', 梁: '梁', 鄭: '郑', 鄧: '邓', 許: '许', 蔡: '蔡', 盧: '卢',
  蘇: '苏', 葉輝: '叶辉', 鍾: '钟', 蕭: '萧', 潘: '潘', 譚: '谭', 韋: '韦', 韓: '韩',
  馬: '马', 馮: '冯', 孫: '孙', 朱: '朱', 胡: '胡', 郭: '郭', 何: '何', 麥: '麦',
  莊: '庄', 嚴: '严', 溫柔: '温柔', 傑: '杰', 倫: '伦', 榮: '荣', 華仔: '华仔',
  學: '学', 友: '友', 黎: '黎', 城: '城', 菲: '菲', 燕: '燕', 姿: '姿', 惠: '惠',
  妹: '妹', 韻: '韵', 茹: '茹', 琦: '琦', 涵: '涵', 琳: '琳', 欣: '欣', 怡: '怡',
  東: '东', 亞: '亚', 臺: '台', 灣: '湾', 港: '港', 廣: '广', 京: '京', 滬: '沪',
};

const TRAD_CHARS: Record<string, string> = Object.fromEntries(
  Object.entries(TRAD_TO_SIMP).filter(([k, v]) => k.length === 1 && v.length === 1)
);

const VERSION_TAGS = [
  'live',
  'remix',
  'acoustic',
  'instrumental',
  'karaoke',
  'demo',
  'sped up',
  'slowed',
  'reverb',
  'radio edit',
  'nightcore',
  'acapella',
  'a capella',
  'unplugged',
  'orchestral',
  'dj',
  '伴奏',
  '现场',
  '翻唱',
  '纯音乐',
  '和声伴奏',
  '电音',
] as const;

function toSimplified(input: string): string {
  let out = '';
  for (const ch of input) {
    out += TRAD_CHARS[ch] ?? ch;
  }
  return out;
}

export function normalizeBaseText(input: string): string {
  return toSimplified(input.normalize('NFKC').toLowerCase())
    .replace(/['"`’‘“”]/g, '')
    .replace(/[^\p{L}\p{N}\s]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export interface ParsedTitle {
  baseTitle: string;
  versions: Set<string>;
  featuredArtists: string[];
}

export function parseTitleMetadata(rawTitle: string): ParsedTitle {
  const nfkc = toSimplified(rawTitle.normalize('NFKC').toLowerCase());
  const versions = new Set<string>();
  const featuredArtists: string[] = [];

  // Extract parenthetical / bracketed sections and trailing "- Live" etc.
  const bracketMatches = [...nfkc.matchAll(/[(\[（【]([^)\]）】]+)[)\]）】]/g)];
  let working = nfkc.replace(/[(\[（【][^)\]）】]+[)\]）】]/g, ' ');

  for (const match of bracketMatches) {
    const inner = match[1]?.trim() ?? '';
    const featMatch = inner.match(/^(?:feat\.?|ft\.?|featuring)\s+(.+)$/i);
    if (featMatch && featMatch[1]) {
      featuredArtists.push(
        ...featMatch[1]
          .split(/[,/&、]| and /i)
          .map((s) => normalizeBaseText(s))
          .filter(Boolean)
      );
      continue;
    }
    for (const tag of VERSION_TAGS) {
      if (new RegExp(`(?:^|\\b|\\s)${tag}(?:$|\\b|\\s)`, 'i').test(inner) || inner.includes(tag)) {
        versions.add(tag);
      }
    }
  }

  // Handle inline "feat. X" outside brackets
  const inlineFeat = working.match(/\b(?:feat\.?|ft\.?|featuring)\s+([^-\n]+)$/i);
  if (inlineFeat && inlineFeat[1]) {
    featuredArtists.push(
      ...inlineFeat[1]
        .split(/[,/&、]| and /i)
        .map((s) => normalizeBaseText(s))
        .filter(Boolean)
    );
    working = working.slice(0, inlineFeat.index).trim();
  }

  // Handle "- Live", "- Remix", "- Acoustic Version", etc.
  const dashSplit = working.split(/\s+[-–—]\s+/);
  if (dashSplit.length > 1) {
    const tail = dashSplit.slice(1).join(' ');
    let matchedTag = false;
    for (const tag of VERSION_TAGS) {
      if (tail.includes(tag)) {
        versions.add(tag);
        matchedTag = true;
      }
    }
    if (matchedTag || /\b(version|ver\.?|edit|remaster(?:ed)?(?:\s+\d{4})?)\b/i.test(tail)) {
      working = dashSplit[0] ?? working;
    }
  }

  return {
    baseTitle: normalizeBaseText(working),
    versions,
    featuredArtists,
  };
}

function normalizeAlbum(rawAlbum: string): string {
  const nfkc = toSimplified(rawAlbum.normalize('NFKC').toLowerCase())
    .replace(/[(\[（【][^)\]）】]*(?:deluxe|edition|single|ep|remaster|explicit|anniversary|expanded|special)[^)\]）】]*[)\]）】]/gi, ' ')
    .replace(/\s+[-–—]\s+(?:single|ep|deluxe.*)$/i, '');
  return normalizeBaseText(nfkc);
}

function diceCoefficient(a: string, b: string): number {
  if (!a || !b) return 0;
  if (a === b) return 1;
  const compactA = a.replace(/\s+/g, '');
  const compactB = b.replace(/\s+/g, '');
  if (compactA === compactB) return 1;
  if (compactA.length < 2 || compactB.length < 2) {
    return compactA === compactB ? 1 : 0;
  }

  const bigramsA = new Map<string, number>();
  for (let i = 0; i < compactA.length - 1; i++) {
    const bg = compactA.slice(i, i + 2);
    bigramsA.set(bg, (bigramsA.get(bg) ?? 0) + 1);
  }

  let intersections = 0;
  for (let i = 0; i < compactB.length - 1; i++) {
    const bg = compactB.slice(i, i + 2);
    const count = bigramsA.get(bg) ?? 0;
    if (count > 0) {
      intersections += 1;
      bigramsA.set(bg, count - 1);
    }
  }

  return (2 * intersections) / (compactA.length - 1 + (compactB.length - 1));
}

function levenshteinRatio(a: string, b: string): number {
  const s1 = a.replace(/\s+/g, '');
  const s2 = b.replace(/\s+/g, '');
  if (!s1 && !s2) return 1;
  if (!s1 || !s2) return 0;
  if (s1 === s2) return 1;

  const len1 = s1.length;
  const len2 = s2.length;
  let prev = new Array<number>(len2 + 1);
  let curr = new Array<number>(len2 + 1);
  for (let j = 0; j <= len2; j++) prev[j] = j;

  for (let i = 1; i <= len1; i++) {
    curr[0] = i;
    for (let j = 1; j <= len2; j++) {
      const cost = s1[i - 1] === s2[j - 1] ? 0 : 1;
      curr[j] = Math.min(prev[j]! + 1, curr[j - 1]! + 1, prev[j - 1]! + cost);
    }
    [prev, curr] = [curr, prev];
  }
  const dist = prev[len2]!;
  return 1 - dist / Math.max(len1, len2);
}

function textSimilarity(a: string, b: string): number {
  if (!a || !b) return 0;
  if (a === b) return 1;
  return 0.5 * diceCoefficient(a, b) + 0.5 * levenshteinRatio(a, b);
}

function artistSetSimilarity(artistsA: string[], artistsB: string[]): number {
  const normA = Array.from(
    new Set(
      artistsA
        .flatMap((a) => a.split(/[,/&、]/))
        .map((s) => normalizeBaseText(s))
        .filter(Boolean)
    )
  );
  const normB = Array.from(
    new Set(
      artistsB
        .flatMap((b) => b.split(/[,/&、]/))
        .map((s) => normalizeBaseText(s))
        .filter(Boolean)
    )
  );
  if (normA.length === 0 || normB.length === 0) return 0;

  let sumBestA = 0;
  for (const a of normA) {
    let best = 0;
    for (const b of normB) {
      const sim = textSimilarity(a, b);
      if (sim > best) best = sim;
    }
    sumBestA += best;
  }
  const avgA = sumBestA / normA.length;

  let sumBestB = 0;
  for (const b of normB) {
    let best = 0;
    for (const a of normA) {
      const sim = textSimilarity(b, a);
      if (sim > best) best = sim;
    }
    sumBestB += best;
  }
  const avgB = sumBestB / normB.length;

  // Primary artist similarity should also weigh heavily when featured artists differ
  const primarySim = textSimilarity(normA[0]!, normB[0]!);
  const setAvg = 0.5 * avgA + 0.5 * avgB;
  return Math.max(setAvg, 0.7 * primarySim + 0.3 * avgA);
}

function scoreDuration(diffMs: number): number {
  if (diffMs <= 2000) return 1.0;
  if (diffMs <= 5000) return 0.85;
  if (diffMs <= 10000) return 0.45;
  return 0.0;
}

function hasVersionConflict(a: Set<string>, b: Set<string>): boolean {
  if (a.size === 0 && b.size === 0) return false;
  if (a.size !== b.size) return true;
  for (const tag of a) {
    if (!b.has(tag)) return true;
  }
  return false;
}

function scoreReleaseDate(a?: string, b?: string): number | undefined {
  const yearA = a?.match(/^(\d{4})/)?.[1];
  const yearB = b?.match(/^(\d{4})/)?.[1];
  if (!yearA || !yearB) return undefined;
  if (a!.slice(0, 10) === b!.slice(0, 10) && a!.length >= 10 && b!.length >= 10) return 1.0;
  const diff = Math.abs(Number(yearA) - Number(yearB));
  if (diff === 0) return 1.0;
  if (diff === 1) return 0.7;
  if (diff === 2) return 0.35;
  return 0.0;
}

export function scoreCandidate(
  source: Track,
  candidate: Track,
  opts?: MatchOptions
): MatchScoreBreakdown {
  const attrs = new Set<MatchAttribute>(
    opts?.attributes && opts.attributes.length > 0 ? opts.attributes : DEFAULT_MATCH_ATTRIBUTES
  );
  const srcParsed = parseTitleMetadata(source.title);
  const candParsed = parseTitleMetadata(candidate.title);

  const titleScore = textSimilarity(srcParsed.baseTitle, candParsed.baseTitle);

  const srcArtists = [...source.artists, ...srcParsed.featuredArtists];
  const candArtists = [...candidate.artists, ...candParsed.featuredArtists];
  const artistScore = artistSetSimilarity(srcArtists, candArtists);

  const srcAlbum = normalizeAlbum(source.album);
  const candAlbum = normalizeAlbum(candidate.album);
  const albumScore = srcAlbum && candAlbum ? textSimilarity(srcAlbum, candAlbum) : 0.5;

  const durationDiffMs = Math.abs(source.durationMs - candidate.durationMs);
  const durationScore =
    source.durationMs > 0 && candidate.durationMs > 0 ? scoreDuration(durationDiffMs) : 0.5;

  const releaseDateScore = attrs.has('releaseDate')
    ? scoreReleaseDate(source.releaseDate, candidate.releaseDate)
    : undefined;

  const versionConflict = hasVersionConflict(srcParsed.versions, candParsed.versions);

  const isrcMatch =
    Boolean(source.isrc) &&
    Boolean(candidate.isrc) &&
    source.isrc!.trim().toUpperCase() === candidate.isrc!.trim().toUpperCase();

  let weightedSum = durationScore * 0.2;
  let totalWeight = 0.2;
  if (attrs.has('title')) {
    weightedSum += titleScore * 0.35;
    totalWeight += 0.35;
  }
  if (attrs.has('artist')) {
    weightedSum += artistScore * 0.3;
    totalWeight += 0.3;
  }
  if (attrs.has('album')) {
    weightedSum += albumScore * 0.15;
    totalWeight += 0.15;
  }
  if (releaseDateScore !== undefined) {
    weightedSum += releaseDateScore * 0.15;
    totalWeight += 0.15;
  }

  let composite = totalWeight > 0 ? weightedSum / totalWeight : 0;

  if (versionConflict) {
    composite = Math.min(composite, 0.79);
  }

  if (isrcMatch && durationDiffMs <= 5000 && !versionConflict) {
    composite = Math.max(composite, 0.97);
  }

  composite = Math.round(composite * 1000) / 1000;

  const reasons: string[] = [];
  if (isrcMatch) reasons.push('ISRC exact match');
  reasons.push(`title=${Math.round(titleScore * 100)}%`);
  reasons.push(`artist=${Math.round(artistScore * 100)}%`);
  reasons.push(`album=${Math.round(albumScore * 100)}%`);
  if (releaseDateScore !== undefined) {
    reasons.push(`release=${Math.round(releaseDateScore * 100)}%`);
  }
  reasons.push(`durationDiff=${(durationDiffMs / 1000).toFixed(1)}s`);
  if (versionConflict) reasons.push('version tag mismatch');

  return {
    composite,
    titleScore: Math.round(titleScore * 1000) / 1000,
    artistScore: Math.round(artistScore * 1000) / 1000,
    albumScore: Math.round(albumScore * 1000) / 1000,
    durationScore: Math.round(durationScore * 1000) / 1000,
    ...(releaseDateScore !== undefined ? { releaseDateScore } : {}),
    durationDiffMs,
    isrcMatch,
    versionConflict,
    reason: reasons.join(', '),
  };
}

export function matchTrack(
  source: Track,
  rawCandidates: Track[],
  opts?: MatchOptions
): MatchResult {
  if (rawCandidates.length === 0) {
    return {
      status: 'unmatched',
      candidates: [],
      reason: 'No search candidates returned by destination platform',
    };
  }

  const attrs = new Set<MatchAttribute>(
    opts?.attributes && opts.attributes.length > 0 ? opts.attributes : DEFAULT_MATCH_ATTRIBUTES
  );

  const scored: MatchCandidate[] = rawCandidates
    .map((track) => ({
      track,
      score: scoreCandidate(source, track, opts),
    }))
    .sort((a, b) => b.score.composite - a.score.composite);

  const top5 = scored.slice(0, 5);
  const best = top5[0]!;
  const second = top5[1];

  const durationKnown = source.durationMs > 0 && best.track.durationMs > 0;
  const durationGate = !durationKnown || best.score.durationDiffMs <= 5000;

  const ambiguousTie =
    Boolean(second) &&
    second!.track.externalId !== best.track.externalId &&
    second!.score.composite >= 0.85 &&
    best.score.composite - second!.score.composite < 0.05 &&
    !best.score.isrcMatch;

  const passesConfident =
    best.score.composite >= 0.88 &&
    (!attrs.has('title') || best.score.titleScore >= 0.85) &&
    (!attrs.has('artist') || best.score.artistScore >= 0.75) &&
    durationGate &&
    !best.score.versionConflict &&
    !ambiguousTie;

  if (passesConfident) {
    return {
      status: 'confident',
      bestMatch: best,
      candidates: top5,
      reason: `Confident match (${Math.round(best.score.composite * 100)}%): ${best.score.reason}`,
    };
  }

  const looksUncertain =
    best.score.composite >= 0.5 ||
    (best.score.titleScore >= 0.8 && best.score.artistScore >= 0.7);

  if (looksUncertain) {
    const blockers: string[] = [];
    if (ambiguousTie) blockers.push('multiple high-scoring candidates close in score');
    if (best.score.versionConflict) blockers.push('version tag mismatch (e.g. Live/Remix)');
    if (!durationGate) {
      blockers.push(`duration mismatch (${(best.score.durationDiffMs / 1000).toFixed(1)}s)`);
    }
    if (attrs.has('title') && best.score.titleScore < 0.85) {
      blockers.push('title similarity below strict threshold');
    }
    if (attrs.has('artist') && best.score.artistScore < 0.75) {
      blockers.push('artist similarity below strict threshold');
    }
    if (best.score.composite < 0.88) blockers.push('composite score below 88%');

    return {
      status: 'uncertain',
      bestMatch: best,
      candidates: top5,
      reason: `Uncertain match blocked from auto-sync: ${blockers.join('; ')} (${best.score.reason})`,
    };
  }

  return {
    status: 'unmatched',
    candidates: top5,
    reason: `No candidate reached minimum threshold (top=${Math.round(best.score.composite * 100)}%)`,
  };
}

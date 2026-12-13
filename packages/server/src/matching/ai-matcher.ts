import type { AiMatchSuggestion, MatchAttribute, MatchCandidate, Track } from '@msync/shared';
import type { Vault } from '../crypto/vault.js';
import { nowIso, type AppDatabase } from '../db/database.js';

export interface AiMatcherConfig {
  baseUrl: string;
  apiKey: string;
  model: string;
}

export interface AiConfigView {
  baseUrl: string;
  model: string;
  hasApiKey: boolean;
  apiKeyMasked: string;
  configured: boolean;
}

const SETTINGS_KEY = 'ai_matcher';
const AI_BATCH_SIZE = 20;
const AI_BATCH_CONCURRENCY = 3;

export interface AiMatchUsageStats {
  batches: number;
  evaluatedItems: number;
  skippedEmptyItems: number;
  promptTokens: number;
  cachedPromptTokens: number;
  completionTokens: number;
}

/**
 * Static system prompt kept 100% invariant across all sync rules, platforms, and runs
 * so provider KV prefix caching can reuse it across batches and rules.
 * (~4.4k chars / ~1,100+ tokens exceeds the 1,024-token cache minimum across major providers.)
 */
export const AI_MATCH_SYSTEM_PROMPT = `You are a music track matching classifier across streaming platforms (NetEase Cloud Music, QQ Music, Spotify, YouTube Music).
Evaluate each item independently and determine whether one candidate track represents the same audio recording as the source track.

INPUT JSON SCHEMA (user message):
{
  "attrs": ["album"|"artist"|"releaseDate"|"title", ...],
  "items": [
    {
      "i": <int item index>,
      "s": { "t": "<title>", "a": ["<artist>", ...], "al": "<album>", "d": <durationSec>, "r": "<releaseDate>", "isrc": "<ISRC>" },
      "c": [
        { "c": <int candidate index>, "t": "<title>", "a": ["<artist>", ...], "al": "<album>", "d": <durationSec>, "r": "<releaseDate>", "isrc": "<ISRC>", "sc": <heuristicScore 0..1> }
      ]
    }
  ]
}
Omitted optional fields (al, d, r, isrc) mean unavailable metadata, not a mismatch.

OUTPUT JSON SCHEMA (strict JSON object, no markdown):
{
  "results": [
    { "i": <int>, "decision": "match" | "uncertain" | "skip", "c": <int | null>, "reason": "<=10 words" }
  ]
}
For "skip", "c" MUST be null and "reason" may be omitted or 2-5 words.

DECISION CRITERIA:
1. "match": ONLY when one candidate is clearly the same recording (same song, same version, compatible primary artist). Provide its exact integer "c".
2. "uncertain": when a candidate is plausible (same song & artist) but has an unresolved ambiguity such as a >5-10s duration gap, unclear remix/live version status, or multiple competing versions. Provide best candidate index "c" (or null).
3. "skip": when no candidate is the same song or same version (e.g., studio vs live/remix/cover), or all candidates are different tracks. Set "c": null.

MATCHING RULES:
- Version discipline: Never match across incompatible versions. Studio/original recordings must NOT match Live, Remix, Acoustic, Instrumental, Karaoke, Sped Up, Slowed + Reverb, Nightcore, Demo, DJ Edit, Acapella, Unplugged, or Cover versions (including Chinese tags like 现场, 伴奏, 翻唱, 纯音乐, 电音). If source itself is a specific version (e.g. Live), match only the matching version.
- Cross-script & translation equivalence: Treat Traditional and Simplified Chinese as identical (e.g. 稻香/稻香, 聽媽媽的話/听妈妈的话, 晴天, 粵語/粤语). Treat Japanese kanji/kana/romaji, Korean hangul/romanization, and translated English/CJK titles or subtitles as equivalent when artist and duration agree. Ignore benign edition tags like (Remastered), [Explicit], (Deluxe), (Single), (OST).
- Artist equivalence: Handle aliases, stage names, and romanized/translated names (e.g. 周杰伦 / Jay Chou, 陈奕迅 / Eason Chan, 久石譲 / Joe Hisaishi). Featured artists may appear inside the title ("feat. X", "(ft. X)") on one platform and in the "a" array on another; both refer to the same recording. Reject tribute, cover, or karaoke artists even if the title matches exactly.
- Duration & release rules: Within +/-5s is normal. Up to ~8s difference is acceptable for studio remasters or fade-out differences when title and artist strongly agree. Differences >10s without explanation usually indicate a different version or radio/album edit -> "uncertain" or "skip". When "album" is in "attrs", a Single or Greatest Hits / Compilation release of the identical studio recording is still a "match" unless "attrs" conflicts with a distinct recording; if "releaseDate" is in "attrs", a multi-year difference on a re-recording warrants "uncertain".
- ISRC & safety: Matching ISRC with compatible duration is a strong "match" signal. Prioritize attributes listed in "attrs", while still enforcing version discipline. NEVER invent or alter indices: "i" MUST match an input item's "i", and non-null "c" MUST exist in that item's "c" array.

FEW-SHOT EXAMPLES:
Example 1 (cross-script + romanized artist -> match):
Input: {"attrs":["album","artist","title"],"items":[{"i":0,"s":{"t":"聽媽媽的話","a":["周杰倫"],"al":"依然范特西","d":265},"c":[{"c":0,"t":"听妈妈的话","a":["Jay Chou"],"al":"Still Fantasy","d":266,"sc":0.62}]}]}
Output: {"results":[{"i":0,"decision":"match","c":0,"reason":"Same song across Trad/Simp Chinese and artist romanization"}]}

Example 2 (studio source vs live candidate -> skip):
Input: {"attrs":["album","artist","title"],"items":[{"i":0,"s":{"t":"晴天","a":["周杰伦"],"al":"叶惠美","d":269},"c":[{"c":0,"t":"晴天 (Live)","a":["周杰伦"],"al":"地表最强世界巡回演唱会","d":271,"sc":0.78}]}]}
Output: {"results":[{"i":0,"decision":"skip","c":null,"reason":"Candidate is live version, source is studio"}]}

Example 3 (featured artist moved + single vs album -> match):
Input: {"attrs":["album","artist","title"],"items":[{"i":0,"s":{"t":"Sunflower (feat. Swae Lee)","a":["Post Malone"],"al":"Spider-Man OST","d":158},"c":[{"c":0,"t":"Sunflower","a":["Post Malone","Swae Lee"],"al":"Hollywood's Bleeding","d":158,"sc":0.84}]}]}
Output: {"results":[{"i":0,"decision":"match","c":0,"reason":"Same track; featured artist listed in array"}]}

Example 4 (ambiguous duration gap -> uncertain):
Input: {"attrs":["album","artist","title"],"items":[{"i":0,"s":{"t":"Nightcall","a":["Kavinsky"],"al":"OutRun","d":258},"c":[{"c":0,"t":"Nightcall","a":["Kavinsky"],"al":"Drive OST","d":273,"sc":0.81}]}]}
Output: {"results":[{"i":0,"decision":"uncertain","c":0,"reason":"15s duration difference may be alternate edit"}]}

Example 5 (pick exact version c:1 over higher-scored instrumental c:0 -> match):
Input: {"attrs":["album","artist","title"],"items":[{"i":0,"s":{"t":"Lemon","a":["米津玄師"],"al":"STRAY SHEEP","d":256},"c":[{"c":0,"t":"Lemon (Instrumental)","a":["米津玄師"],"al":"Lemon","d":256,"sc":0.86},{"c":1,"t":"Lemon","a":["Kenshi Yonezu"],"al":"STRAY SHEEP","d":255,"sc":0.74}]}]}
Output: {"results":[{"i":0,"decision":"match","c":1,"reason":"c:1 is original vocal recording; c:0 is instrumental"}]}

Example 6 (cover/tribute artist -> skip):
Input: {"attrs":["album","artist","title"],"items":[{"i":0,"s":{"t":"Bohemian Rhapsody","a":["Queen"],"al":"A Night at the Opera","d":354},"c":[{"c":0,"t":"Bohemian Rhapsody","a":["Rock Karaoke Legends"],"al":"Tribute Hits","d":355,"sc":0.64}]}]}
Output: {"results":[{"i":0,"decision":"skip","c":null,"reason":"Karaoke tribute cover, not original artist"}]}
`;

export class AiConfigStore {
  constructor(
    private readonly db: AppDatabase,
    private readonly vault: Vault
  ) {}

  getRawConfig(): AiMatcherConfig {
    const row = this.db
      .prepare('SELECT value_encrypted FROM app_settings WHERE key = ?')
      .get(SETTINGS_KEY) as { value_encrypted: string } | undefined;

    const stored = row
      ? this.vault.decryptJson<Partial<AiMatcherConfig>>(row.value_encrypted, {})
      : {};

    return {
      baseUrl: (stored.baseUrl ?? process.env.MSYNC_AI_BASE_URL ?? '').trim(),
      apiKey: (stored.apiKey ?? process.env.MSYNC_AI_API_KEY ?? '').trim(),
      model: (stored.model ?? process.env.MSYNC_AI_MODEL ?? '').trim(),
    };
  }

  getMaskedConfig(): AiConfigView {
    const cfg = this.getRawConfig();
    const apiKeyMasked =
      cfg.apiKey.length > 8
        ? `${cfg.apiKey.slice(0, 4)}...${cfg.apiKey.slice(-4)}`
        : cfg.apiKey
          ? '****'
          : '';
    return {
      baseUrl: cfg.baseUrl,
      model: cfg.model,
      hasApiKey: Boolean(cfg.apiKey),
      apiKeyMasked,
      configured: Boolean(cfg.baseUrl && cfg.apiKey && cfg.model),
    };
  }

  saveConfig(input: Partial<AiMatcherConfig>): AiConfigView {
    const current = this.getRawConfig();
    const next: AiMatcherConfig = {
      baseUrl: input.baseUrl !== undefined ? input.baseUrl.trim() : current.baseUrl,
      apiKey:
        input.apiKey !== undefined && input.apiKey.trim() !== ''
          ? input.apiKey.trim()
          : current.apiKey,
      model: input.model !== undefined ? input.model.trim() : current.model,
    };

    this.db
      .prepare(
        `INSERT INTO app_settings (key, value_encrypted, updated_at)
         VALUES (?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET
           value_encrypted = excluded.value_encrypted,
           updated_at = excluded.updated_at`
      )
      .run(SETTINGS_KEY, this.vault.encryptJson(next), nowIso());

    return this.getMaskedConfig();
  }

  async testConfig(): Promise<void> {
    const cfg = this.getRawConfig();
    if (!cfg.baseUrl || !cfg.apiKey || !cfg.model) {
      throw new Error('AI Base URL, API Key, and Model are required');
    }
    const data = await callChatCompletions(cfg, [
      { role: 'user', content: 'Reply with JSON: {"ok":true}' },
    ]);
    if (!data.content) {
      throw new Error('Empty response from AI endpoint');
    }
  }
}

export interface AiMatchInput {
  key: string;
  sourceTrack: Track;
  candidates: MatchCandidate[];
}

interface ChatCompletionResult {
  content: string;
  usage?: {
    promptTokens: number;
    cachedPromptTokens: number;
    completionTokens: number;
  };
}

function buildEndpointUrl(baseUrl: string): string {
  const clean = baseUrl.replace(/\/+$/, '');
  return clean.endsWith('/chat/completions') ? clean : `${clean}/chat/completions`;
}

async function callChatCompletions(
  cfg: AiMatcherConfig,
  messages: Array<{ role: 'system' | 'user'; content: string }>
): Promise<ChatCompletionResult> {
  const res = await fetch(buildEndpointUrl(cfg.baseUrl), {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${cfg.apiKey}`,
    },
    body: JSON.stringify({
      model: cfg.model,
      temperature: 0,
      response_format: { type: 'json_object' },
      messages,
    }),
  });

  if (!res.ok) {
    const body = await res.text().catch(() => '');
    throw new Error(`AI API error (${res.status}): ${body.slice(0, 200)}`);
  }

  const data = (await res.json()) as {
    choices?: Array<{ message?: { content?: string } }>;
    usage?: {
      prompt_tokens?: number;
      completion_tokens?: number;
      prompt_cache_hit_tokens?: number;
      prompt_tokens_details?: { cached_tokens?: number };
    };
  };
  const content = data.choices?.[0]?.message?.content?.trim() ?? '';
  const usage = data.usage
    ? {
        promptTokens: Number(data.usage.prompt_tokens ?? 0),
        cachedPromptTokens: Number(
          data.usage.prompt_cache_hit_tokens ?? data.usage.prompt_tokens_details?.cached_tokens ?? 0
        ),
        completionTokens: Number(data.usage.completion_tokens ?? 0),
      }
    : undefined;

  return { content, usage };
}

function parseJsonObject(raw: string): Record<string, unknown> {
  const stripped = raw.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/i, '').trim();
  return JSON.parse(stripped) as Record<string, unknown>;
}

function compactTrackFields(t: Track) {
  return {
    t: t.title,
    a: t.artists,
    ...(t.album ? { al: t.album } : {}),
    ...(t.durationMs > 0 ? { d: Math.round(t.durationMs / 1000) } : {}),
    ...(t.releaseDate ? { r: t.releaseDate } : {}),
    ...(t.isrc ? { isrc: t.isrc } : {}),
  };
}

export async function suggestMatchesWithAi(
  cfg: AiMatcherConfig,
  items: AiMatchInput[],
  matchAttributes: MatchAttribute[],
  opts?: { onStats?: (stats: AiMatchUsageStats) => void }
): Promise<Map<string, AiMatchSuggestion>> {
  const results = new Map<string, AiMatchSuggestion>();
  const stats: AiMatchUsageStats = {
    batches: 0,
    evaluatedItems: 0,
    skippedEmptyItems: 0,
    promptTokens: 0,
    cachedPromptTokens: 0,
    completionTokens: 0,
  };

  if (!cfg.baseUrl || !cfg.apiKey || !cfg.model || items.length === 0) {
    opts?.onStats?.(stats);
    return results;
  }

  // Short-circuit items with zero candidates locally to avoid wasting prompt/output tokens
  const aiItems: AiMatchInput[] = [];
  for (const item of items) {
    if (item.candidates.length === 0) {
      stats.skippedEmptyItems += 1;
      results.set(item.key, {
        decision: 'skip',
        reason: 'No search candidates on destination platform',
        model: 'local',
      });
    } else {
      aiItems.push(item);
    }
  }

  if (aiItems.length === 0) {
    opts?.onStats?.(stats);
    return results;
  }

  const sortedAttrs = [...matchAttributes].sort();
  const batches: AiMatchInput[][] = [];
  for (let i = 0; i < aiItems.length; i += AI_BATCH_SIZE) {
    batches.push(aiItems.slice(i, i + AI_BATCH_SIZE));
  }

  const processBatch = async (batch: AiMatchInput[]) => {
    const payload = batch.map((item, idx) => ({
      i: idx,
      s: compactTrackFields(item.sourceTrack),
      c: item.candidates.slice(0, 5).map((cand, cIdx) => ({
        c: cIdx,
        ...compactTrackFields(cand.track),
        sc: Math.round(cand.score.composite * 100) / 100,
      })),
    }));

    const { content: rawContent, usage } = await callChatCompletions(cfg, [
      { role: 'system', content: AI_MATCH_SYSTEM_PROMPT },
      { role: 'user', content: JSON.stringify({ attrs: sortedAttrs, items: payload }) },
    ]);

    stats.batches += 1;
    stats.evaluatedItems += batch.length;
    if (usage) {
      stats.promptTokens += usage.promptTokens;
      stats.cachedPromptTokens += usage.cachedPromptTokens;
      stats.completionTokens += usage.completionTokens;
    }

    const parsed = parseJsonObject(rawContent);
    const rows = Array.isArray(parsed.results) ? parsed.results : [];
    const batchByKey = new Map(batch.map((b) => [b.key, b]));

    for (const entry of rows as Array<Record<string, unknown>>) {
      const idx = typeof entry.i === 'number' && Number.isInteger(entry.i) ? entry.i : -1;
      let item = idx >= 0 && idx < batch.length ? batch[idx] : undefined;
      if (!item && typeof entry.key === 'string') {
        item = batchByKey.get(entry.key);
      }
      if (!item) continue;

      const rawDecision = entry.decision;
      let decision: AiMatchSuggestion['decision'] =
        rawDecision === 'match' || rawDecision === 'uncertain' || rawDecision === 'skip'
          ? rawDecision
          : 'uncertain';

      const maxCandCount = Math.min(item.candidates.length, 5);
      const candIdx = typeof entry.c === 'number' && Number.isInteger(entry.c) ? entry.c : -1;
      let matchedTrack =
        candIdx >= 0 && candIdx < maxCandCount ? item.candidates[candIdx]?.track : undefined;
      if (!matchedTrack && typeof entry.candidateId === 'string') {
        matchedTrack = item.candidates.find((c) => c.track.externalId === entry.candidateId)?.track;
      }

      // Reject hallucinated candidate indices/IDs so the LLM can never add an unverified track
      if (decision === 'match' && !matchedTrack) {
        decision = item.candidates.length > 0 ? 'uncertain' : 'skip';
      }

      const reason =
        typeof entry.reason === 'string' && entry.reason.trim()
          ? entry.reason.trim()
          : decision === 'skip'
            ? 'No matching candidate'
            : `AI suggested ${decision}`;

      results.set(item.key, {
        decision,
        ...(matchedTrack ? { suggestedTrack: matchedTrack } : {}),
        reason,
        model: cfg.model,
      });
    }
  };

  // Warm the provider's KV prefix cache with the first batch, then run remaining batches concurrently
  await processBatch(batches[0]!);
  if (batches.length > 1) {
    const rest = batches.slice(1);
    let cursor = 0;
    const workerCount = Math.min(AI_BATCH_CONCURRENCY, rest.length);
    await Promise.all(
      Array.from({ length: workerCount }, async () => {
        while (cursor < rest.length) {
          const next = rest[cursor++];
          if (next) {
            await processBatch(next);
          }
        }
      })
    );
  }

  opts?.onStats?.(stats);
  return results;
}

// TypeScript: unit tests for purpose-tagged web_search queries (M3): schema, cleanup of model output, time range.
import { describe, expect, it, vi } from 'vitest';

// Exercise the web_search action in speed mode with offline engine results.
const { searchSearxng } = vi.hoisted(() => ({ searchSearxng: vi.fn() }));
vi.mock('@/lib/searxng', () => ({ searchSearxng }));
vi.mock('@/lib/scraper', () => ({ default: {}, MIN_TEXT_CHARS: 400 }));
vi.mock('@/lib/utils/splitText', () => ({ splitText: vi.fn() }));
vi.mock('@/lib/utils/chunkDocument', () => ({
  chunkDocument: vi.fn(),
  chunkText: vi.fn(),
}));
vi.mock('@/lib/config/serverRegistry', () => ({
  getRerankerKind: () => 'embedding',
  getRerankerModel: () => 'test/model',
  getBalancedReadsPages: () => true,
  getEvidenceBudget: () => 1,
  getSourcePriorWeight: () => 0.5,
}));
vi.mock('@huggingface/transformers', () => {
  throw new Error('transformers must not load in queryPlan tests');
});

import { Tracer } from '@/lib/trace';
import {
  planOfficialDocsVariant,
  normalizePlannedQueries,
  queryTexts,
  timeRangeFor,
} from '@/lib/agents/search/researcher/actions/search/queryPlan';
import webSearchAction, {
  webSearchSchema,
} from '@/lib/agents/search/researcher/actions/search/webSearch';

describe('webSearchSchema', () => {
  it('accepts queries with a purpose', () => {
    const out = webSearchSchema.parse({
      type: 'web_search',
      queries: [
        { query: 'WCAG 2.2 new success criteria', purpose: 'primary' },
        { query: 'WCAG 2.2 W3C recommendation', purpose: 'official_docs' },
      ],
    });
    expect(out.queries[1].purpose).toBe('official_docs');
  });

  it('rejects an unknown purpose and plain strings', () => {
    expect(() =>
      webSearchSchema.parse({
        type: 'web_search',
        queries: [{ query: 'x', purpose: 'seo' }],
      }),
    ).toThrow();
    expect(() =>
      webSearchSchema.parse({ type: 'web_search', queries: ['x'] }),
    ).toThrow();
  });

  it('describes purpose-driven planning in every mode', () => {
    for (const mode of ['speed', 'balanced', 'quality'] as const) {
      const d = webSearchAction.getDescription({ mode });
      expect(d).toContain('ONE query');
      expect(d).toContain('Queries already run');
      expect(d).not.toContain('utilize all 3');
    }
    expect(webSearchAction.getDescription({ mode: 'speed' })).toContain(
      'only ONCE',
    );
  });
});

describe('normalizePlannedQueries', () => {
  it('keeps objects and defaults a bad purpose to primary', () => {
    expect(
      normalizePlannedQueries([
        { query: ' Unraid license tiers ', purpose: 'official_docs' },
        { query: 'Unraid pricing', purpose: 'nonsense' },
      ]),
    ).toEqual([
      { query: 'Unraid license tiers', purpose: 'official_docs' },
      { query: 'Unraid pricing', purpose: 'primary' },
    ]);
  });

  it('accepts the pre-M3 string shape and a single value', () => {
    expect(normalizePlannedQueries(['a', 'b'])).toEqual([
      { query: 'a', purpose: 'primary' },
      { query: 'b', purpose: 'primary' },
    ]);
    expect(normalizePlannedQueries('solo')).toEqual([
      { query: 'solo', purpose: 'primary' },
    ]);
    expect(normalizePlannedQueries(undefined)).toEqual([]);
  });

  it('drops blanks and repeats, and caps at 3', () => {
    const out = normalizePlannedQueries([
      'One',
      'one ',
      '',
      { query: '  ' },
      'two',
      'three',
      'four',
    ]);
    expect(out.map((q) => q.query)).toEqual(['One', 'two', 'three']);
  });

  it('queryTexts reads any search tool arguments', () => {
    expect(
      queryTexts({ queries: [{ query: 'a', purpose: 'issues' }, 'b'] }),
    ).toEqual(['a', 'b']);
    expect(queryTexts({ urls: ['https://x.test/'] })).toEqual([]);
    expect(queryTexts(undefined)).toEqual([]);
  });
});

describe('timeRangeFor', () => {
  it('maps freshness to a SearXNG time range', () => {
    expect(timeRangeFor('recent')).toBe('year');
    expect(timeRangeFor('current')).toBe('month');
    expect(timeRangeFor('none')).toBeUndefined();
    expect(timeRangeFor('historical')).toBeUndefined();
    expect(timeRangeFor(undefined)).toBeUndefined();
  });
});

describe('official_docs engine routing', () => {
  const query = 'WCAG conformance criteria';
  const domain = 'w3.org';
  const row = {
    title: 'Recommendation',
    url: 'https://www.w3.org/TR/WCAG22/',
    content: 'Conformance criteria',
  };
  const execute = (
    queries: { query: string; purpose: 'official_docs' | 'primary' }[] = [
      { query, purpose: 'official_docs' },
    ],
    earlierRound: string[] = [],
  ) => {
    const block = {
      id: 'r',
      type: 'research',
      data: {
        subSteps: earlierRound.length
          ? [{ id: 'earlier', type: 'searching', searching: earlierRound }]
          : [],
      },
    };
    return webSearchAction.execute({ type: 'web_search', queries }, {
      mode: 'speed',
      researchBlockId: 'r',
      question: query,
      classification: {
        classification: {
          entities: ['WCAG'],
          intent: 'fact',
          freshness: 'current',
        },
      },
      session: {
        getBlock: () => block,
        updateBlock: vi.fn(),
        trace: new Tracer('off'),
      },
      embedding: {
        embedText: async (texts: string[]) => texts.map(() => [1, 0]),
      },
    } as any);
  };

  it.each([
    {
      results: [
        { ...row, engines: ['brave', 'wikipedia', 'google'] },
        { ...row, engine: 'brave' },
      ],
      text: `${query} site:${domain}`,
      engines: ['brave', 'google'],
    },
    {
      results: [
        { ...row, engine: 'duckduckgo' },
        { ...row, engine: 'bing' },
      ],
      text: `${query} site:${domain}`,
      engines: ['duckduckgo', 'bing'],
    },
    {
      results: [{ ...row, engine: 'google scholar' }],
      text: `${query} ${domain}`,
      engines: undefined,
    },
    { results: [row], text: `${query} ${domain}`, engines: undefined },
  ])('routes the variant for $results', async ({ results, text, engines }) => {
    searchSearxng
      .mockReset()
      .mockResolvedValueOnce({ results })
      .mockResolvedValueOnce({ results: [] });
    const response = await execute();
    const opts = { time_range: 'month' };
    expect(
      searchSearxng.mock.calls.map(([q, options]) => [q, options]),
    ).toEqual([
      [query, opts],
      [text, engines ? { ...opts, engines } : opts],
    ]);
    expect(response).toMatchObject({
      results: [{ metadata: { url: row.url } }],
    });
  });

  it('selects the first-party variant result over an equally relevant blog with one slot', async () => {
    searchSearxng
      .mockReset()
      .mockResolvedValueOnce({
        results: [
          {
            ...row,
            title: 'Blog',
            content: 'Commentary on the criteria',
            url: 'https://blog.example/notes',
            engine: 'bing',
          },
        ],
      })
      .mockResolvedValueOnce({ results: [row] });
    expect(await execute()).toMatchObject({
      results: [{ metadata: { url: row.url } }],
    });
  });

  it('sends only the original query for other purposes', async () => {
    searchSearxng.mockReset().mockResolvedValue({ results: [row] });
    await execute([{ query, purpose: 'primary' }]);
    expect(searchSearxng.mock.calls.map(([q]) => q)).toEqual([query]);
  });

  it('keeps the active plan when all three slots are occupied', async () => {
    searchSearxng
      .mockReset()
      .mockResolvedValue({ results: [{ ...row, engine: 'brave' }] });
    await execute([
      { query, purpose: 'official_docs' },
      { query: 'reviews', purpose: 'primary' },
      { query: 'cases', purpose: 'primary' },
    ]);
    expect(searchSearxng.mock.calls.map(([q]) => q)).toEqual([
      query,
      'reviews',
      'cases',
    ]);
  });

  it('preserves an existing site or engine filter', () => {
    for (const scope of ['SITE:example.org', '-site:example.org', '!wiki']) {
      const scoped = `${scope} ${query}`;
      expect(
        planOfficialDocsVariant(scoped, domain, [scoped], 3, []).skipped,
      ).toBe('already_scoped');
    }
  });

  it('treats site: in parentheses or with + as scoped, but not a mid-query !term', () => {
    for (const scoped of [
      `(site:mozilla.org OR site:whatwg.org) ${query}`,
      `${query} +site:example.org`,
    ]) {
      expect(
        planOfficialDocsVariant(scoped, domain, [scoped], 3, []).skipped,
      ).toBe('already_scoped');
    }
    const bangLike = 'CSS !important specificity';
    expect(
      planOfficialDocsVariant(bangLike, domain, [bangLike], 3, []),
    ).toMatchObject({ query: `${bangLike} ${domain}` });
  });

  it('reads engine when engines is an empty array', () => {
    expect(
      planOfficialDocsVariant(query, domain, [query], 3, [
        { ...row, engine: 'brave', engines: [] } as any,
      ]),
    ).toMatchObject({ query: `${query} site:${domain}`, engines: ['brave'] });
  });

  it('sends no variant when the original search failed', async () => {
    searchSearxng.mockReset().mockRejectedValue(new Error('searxng down'));
    await execute();
    expect(searchSearxng.mock.calls.map(([q]) => q)).toEqual([query]);
  });

  it('skips a variant an earlier round ran in the other form', async () => {
    searchSearxng
      .mockReset()
      .mockResolvedValue({ results: [{ ...row, engine: 'google' }] });
    await execute(undefined, [`${query} ${domain}`]);
    expect(searchSearxng.mock.calls.map(([q]) => q)).toEqual([query]);
  });

  it('avoids a duplicate variant already in the plan', () => {
    for (const suffix of ['W3.ORG', 'SITE:w3.org']) {
      const planned = [query, `${query}  ${suffix}`];
      expect(
        planOfficialDocsVariant(query, domain, planned, 3, []).skipped,
      ).toBe('already_named');
    }
  });
});

describe('official_docs query budget', () => {
  it('respects the two-query gap cap and the three-query web cap', () => {
    for (const cap of [2, 3]) {
      const planned = ['project docs', 'issues', 'examples'].slice(0, cap);
      expect(
        planOfficialDocsVariant(planned[0], 'project.org', planned, cap, [])
          .skipped,
      ).toBe('cap');
    }
  });
  it('skips when no domain can be inferred or the query already names it', () => {
    expect(
      planOfficialDocsVariant(
        'project docs',
        undefined,
        ['project docs'],
        3,
        [],
      ).skipped,
    ).toBe('no_domain');
    expect(
      planOfficialDocsVariant(
        'project.org docs',
        'project.org',
        ['project.org docs'],
        3,
        [],
      ).skipped,
    ).toBe('already_named');
  });
});

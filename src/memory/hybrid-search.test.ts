import { afterEach, describe, expect, it, vi } from "vitest";
import { BM25Index } from "./bm25.js";
import { HybridSearch, type MemEntry } from "./hybrid-search.js";

function makeEntry(
  id: string,
  text: string,
  embedding: number[],
  importance = 0,
  timestamp = Date.now(),
): MemEntry {
  return {
    id,
    text,
    embedding,
    metadata: {
      timestamp,
      importance,
    },
  };
}

describe("HybridSearch", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("scores linear mode in O(N) BM25 evaluations without recomputing maxBM25 per entry", () => {
    const entries: MemEntry[] = Array.from({ length: 25 }, (_, i) =>
      makeEntry(
        `doc-${i}`,
        i === 0
          ? "rust gateway runtime performance optimization"
          : `unrelated memory document number ${i}`,
        i === 0 ? [1, 0, 0] : [0, 1, 0],
      ),
    );

    const search = new HybridSearch({
      fusionMode: "linear",
      vectorWeight: 0.6,
      keywordWeight: 0.4,
      topK: 5,
    });
    search.buildIndex(entries);

    const scoreSpy = vi.spyOn(BM25Index.prototype, "scoreDocument");
    const results = search.search(entries, [1, 0, 0], "rust gateway optimization");

    // Must be called once per entry (O(N)), not O(N^2)
    expect(scoreSpy).toHaveBeenCalledTimes(entries.length);
    expect(results.length).toBe(5);
    expect(results[0].entry.id).toBe("doc-0");
    expect(results[0].fusionMode).toBe("linear");
    expect(results[0].vectorScore).toBeCloseTo(1, 5);
    expect(results[0].keywordScore).toBeGreaterThan(0);

    const expectedMaxBM25 = Math.max(1, results[0].keywordScore);
    const expectedScore = 1 * 0.6 + (results[0].keywordScore / expectedMaxBM25) * 0.4;
    expect(results[0].score).toBeCloseTo(expectedScore, 5);
  });

  it("normalizes linear BM25 scores relative to the highest scoring document", () => {
    const entries: MemEntry[] = [
      makeEntry("strong", "rust rust rust memory safety", [0, 1]),
      makeEntry("weak", "rust notes", [0, 1]),
      makeEntry("none", "python scripting", [0, 1]),
    ];

    const search = new HybridSearch({
      fusionMode: "linear",
      vectorWeight: 0,
      keywordWeight: 1,
      topK: 3,
    });

    const results = search.search(entries, [1, 0], "rust memory");
    expect(results.map((r) => r.entry.id)).toEqual(["strong", "weak", "none"]);
    expect(results[0].score).toBeGreaterThan(results[1].score);
    expect(results[1].score).toBeGreaterThan(0);
    expect(results[2].score).toBe(0);
  });

  it("handles empty entries cleanly in both linear and rrf modes", () => {
    const linear = new HybridSearch({ fusionMode: "linear" });
    expect(linear.search([], [1, 0], "query")).toEqual([]);

    const rrf = new HybridSearch({ fusionMode: "rrf" });
    expect(rrf.search([], [1, 0], "query")).toEqual([]);
  });
});

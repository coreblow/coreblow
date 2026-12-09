import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { resetCoreBlowNativeCacheForTest } from "../../packages/native/index.js";
import { VectorStore, cosineSimilarityF32, toFloat32 } from "./vector-store.js";

// Helper: create a simple embedding of given dimension
function makeEmbedding(dim: number, value: number = 1): Float32Array {
  return new Float32Array(dim).fill(value);
}

// Helper: create a distinguishable embedding
function makeDistinct(dim: number, idx: number): Float32Array {
  const arr = new Float32Array(dim).fill(0);
  arr[idx % dim] = 1;
  return arr;
}

// Deterministic pseudo-random vector for parity tests
function makeDeterministicVector(dim: number, seed: number): Float32Array {
  const arr = new Float32Array(dim);
  let state = seed >>> 0;
  for (let i = 0; i < dim; i++) {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    arr[i] = (state / 0xffffffff) * 2 - 1;
  }
  return arr;
}

function referenceCosine(a: Float32Array, b: Float32Array): number {
  if (a.length === 0 || a.length !== b.length) return 0;
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < a.length; i++) {
    const ai = a[i]!;
    const bi = b[i]!;
    dot += ai * bi;
    na += ai * ai;
    nb += bi * bi;
  }
  const denom = Math.sqrt(na) * Math.sqrt(nb);
  return denom === 0 ? 0 : dot / denom;
}

describe("toFloat32", () => {
  it("passes through Float32Array", () => {
    const f = new Float32Array([1, 2, 3]);
    expect(toFloat32(f)).toBe(f);
  });

  it("converts number[] to Float32Array", () => {
    const result = toFloat32([1, 2, 3]);
    expect(result).toBeInstanceOf(Float32Array);
    expect(result[0]).toBe(1);
  });
});

describe("cosineSimilarityF32", () => {
  it("returns 1 for identical vectors", () => {
    const a = new Float32Array([1, 2, 3]);
    expect(cosineSimilarityF32(a, a)).toBeCloseTo(1, 5);
  });

  it("returns 0 for orthogonal vectors", () => {
    const a = new Float32Array([1, 0]);
    const b = new Float32Array([0, 1]);
    expect(cosineSimilarityF32(a, b)).toBeCloseTo(0, 5);
  });

  it("returns -1 for opposite vectors", () => {
    const a = new Float32Array([1, -2, 3, -4, 5]);
    const b = new Float32Array([-1, 2, -3, 4, -5]);
    expect(cosineSimilarityF32(a, b)).toBeCloseTo(-1, 10);
  });

  it("returns 0 for empty vectors", () => {
    expect(cosineSimilarityF32(new Float32Array(0), new Float32Array(0))).toBe(0);
    expect(cosineSimilarityF32([], [])).toBe(0);
  });

  it("returns 0 for mismatched lengths", () => {
    expect(cosineSimilarityF32([1, 2], [1, 2, 3])).toBe(0);
    expect(cosineSimilarityF32(new Float32Array([1, 2]), new Float32Array([1, 2, 3]))).toBe(0);
  });

  it("returns 0 for zero vectors", () => {
    expect(cosineSimilarityF32([0, 0], [1, 2])).toBe(0);
    expect(
      cosineSimilarityF32(new Float32Array([0, 0, 0, 0]), new Float32Array([1, 2, 3, 4])),
    ).toBe(0);
  });

  it("matches reference calculation for high-dimensional Float32Array vectors", () => {
    const a = makeDeterministicVector(1536, 42);
    const b = makeDeterministicVector(1536, 1337);
    expect(cosineSimilarityF32(a, b)).toBeCloseTo(referenceCosine(a, b), 12);
  });
});

let store: VectorStore;
let savedDisableNative: string | undefined;

beforeEach(() => {
  savedDisableNative = process.env.COREBLOW_DISABLE_NATIVE;
  store = new VectorStore({ dimensions: 4 });
});

afterEach(() => {
  if (savedDisableNative === undefined) {
    delete process.env.COREBLOW_DISABLE_NATIVE;
  } else {
    process.env.COREBLOW_DISABLE_NATIVE = savedDisableNative;
  }
  resetCoreBlowNativeCacheForTest();
});

describe("VectorStore — construction", () => {
  it("starts empty", () => {
    expect(store.count()).toBe(0);
  });
});

describe("VectorStore — add / get", () => {
  it("adds a document and retrieves it", () => {
    const emb = makeEmbedding(4);
    const doc = store.add("doc1", "test content", emb, { tag: "a" });
    expect(doc.id).toBe("doc1");
    expect(doc.content).toBe("test content");
    expect(doc.embedding).toBeInstanceOf(Float32Array);
    expect(store.get("doc1")).toBeTruthy();
  });

  it("accepts number[] embeddings", () => {
    const doc = store.add("doc2", "hello", [1, 2, 3, 4]);
    expect(doc.embedding).toBeInstanceOf(Float32Array);
  });

  it("returns null for unknown id", () => {
    expect(store.get("nonexistent")).toBeNull();
  });
});

describe("VectorStore — search", () => {
  it("finds the most similar document", () => {
    store.add("a", "match", makeDistinct(4, 0), {}, "ns1");
    store.add("b", "other", makeDistinct(4, 1), {}, "ns1");
    const results = store.search(makeDistinct(4, 0));
    expect(results[0]?.document.id).toBe("a");
    expect(results[0]?.score).toBeCloseTo(1, 3);
  });

  it("respects topK", () => {
    for (let i = 0; i < 10; i++) {
      store.add(`d${i}`, `doc ${i}`, makeEmbedding(4, i + 1));
    }
    const results = store.search(makeEmbedding(4, 5), { topK: 3 });
    expect(results).toHaveLength(3);
  });

  it("filters by namespace", () => {
    store.add("a", "ns-a", makeEmbedding(4), {}, "alpha");
    store.add("b", "ns-b", makeEmbedding(4), {}, "beta");
    const results = store.search(makeEmbedding(4), { namespace: "alpha" });
    expect(results).toHaveLength(1);
    expect(results[0]?.document.namespace).toBe("alpha");
  });

  it("respects minScore", () => {
    store.add("a", "match", makeDistinct(4, 0));
    store.add("b", "no-match", makeDistinct(4, 1));
    const results = store.search(makeDistinct(4, 0), { minScore: 0.9 });
    expect(results).toHaveLength(1);
  });

  it("applies custom filter", () => {
    store.add("a", "visible", makeEmbedding(4), { visible: true });
    store.add("b", "hidden", makeEmbedding(4), { visible: false });
    const results = store.search(makeEmbedding(4), {
      filter: (doc) => doc.metadata?.visible === true,
    });
    expect(results).toHaveLength(1);
    expect(results[0]?.document.id).toBe("a");
  });
});

describe("VectorStore — batch search parity and edge cases", () => {
  it("matches pure-TS fallback results across >= 16 uniform documents", () => {
    const dims = 64;
    const batchStore = new VectorStore({ dimensions: dims });
    for (let i = 0; i < 40; i++) {
      batchStore.add(
        `doc-${i}`,
        `content ${i}`,
        makeDeterministicVector(dims, i + 100),
        { group: i % 2 === 0 ? "even" : "odd" },
        i < 30 ? "main" : "other",
      );
    }
    const query = makeDeterministicVector(dims, 999);

    const activeResults = batchStore.search(query, {
      topK: 7,
      minScore: -1,
      namespace: "main",
    });

    process.env.COREBLOW_DISABLE_NATIVE = "1";
    resetCoreBlowNativeCacheForTest();
    const fallbackResults = batchStore.search(query, {
      topK: 7,
      minScore: -1,
      namespace: "main",
    });

    expect(activeResults).toHaveLength(7);
    expect(fallbackResults).toHaveLength(7);
    for (let i = 0; i < activeResults.length; i++) {
      expect(activeResults[i]?.document.id).toBe(fallbackResults[i]?.document.id);
      expect(activeResults[i]?.score).toBeCloseTo(fallbackResults[i]!.score, 12);
    }
  });

  it("preserves deterministic tie-break ordering and invokes filter once per doc", () => {
    const dims = 8;
    const batchStore = new VectorStore({ dimensions: dims });
    for (let i = 0; i < 24; i++) {
      const vec = new Float32Array(dims);
      vec[0] = i % 3 === 0 ? 1 : 0.5;
      vec[1] = i % 3 === 0 ? 0 : 0.5;
      batchStore.add(`d-${i}`, `doc ${i}`, vec, { keep: i < 20 });
    }

    let filterCalls = 0;
    const results = batchStore.search(new Float32Array([1, 0, 0, 0, 0, 0, 0, 0]), {
      topK: 5,
      minScore: 0.5,
      filter: (doc) => {
        filterCalls += 1;
        return doc.metadata?.keep === true;
      },
    });

    expect(filterCalls).toBe(24);
    expect(results.map((r) => r.document.id)).toEqual(["d-0", "d-3", "d-6", "d-9", "d-12"]);
  });

  it("handles mixed embedding dimensions by falling back cleanly without re-filtering", () => {
    const batchStore = new VectorStore({ dimensions: 4 });
    for (let i = 0; i < 20; i++) {
      const emb = i === 10 ? new Float32Array([1, 0]) : makeDistinct(4, i);
      batchStore.add(`m-${i}`, `mixed ${i}`, emb);
    }

    let filterCalls = 0;
    const results = batchStore.search(makeDistinct(4, 0), {
      topK: 5,
      minScore: 0.5,
      filter: () => {
        filterCalls += 1;
        return true;
      },
    });

    expect(filterCalls).toBe(20);
    expect(results.every((r) => r.document.embedding.length === 4)).toBe(true);
    expect(results[0]?.score).toBeCloseTo(1, 10);
  });

  it("handles zero query vector, topK=0, and topK=Infinity consistently", () => {
    const dims = 4;
    const batchStore = new VectorStore({ dimensions: dims });
    for (let i = 0; i < 20; i++) {
      batchStore.add(`z-${i}`, `doc ${i}`, makeDistinct(dims, i));
    }

    expect(batchStore.search(makeDistinct(dims, 0), { topK: 0 })).toEqual([]);
    expect(batchStore.search(makeDistinct(dims, 0), { topK: Infinity, minScore: -1 })).toHaveLength(
      20,
    );

    const zeroQuery = new Float32Array([0, 0, 0, 0]);
    const zeroAtZeroMin = batchStore.search(zeroQuery, { topK: 4, minScore: 0 });
    expect(zeroAtZeroMin.map((r) => r.document.id)).toEqual(["z-0", "z-1", "z-2", "z-3"]);
    expect(zeroAtZeroMin.every((r) => r.score === 0)).toBe(true);

    expect(batchStore.search(zeroQuery, { topK: 4, minScore: 0.1 })).toEqual([]);
  });
});

describe("VectorStore — delete / deleteNamespace", () => {
  it("deletes a document", () => {
    store.add("x", "content", makeEmbedding(4));
    expect(store.delete("x")).toBe(true);
    expect(store.count()).toBe(0);
  });

  it("returns false for nonexistent delete", () => {
    expect(store.delete("nope")).toBe(false);
  });

  it("deletes all documents in a namespace", () => {
    store.add("a", "doc", makeEmbedding(4), {}, "test-ns");
    store.add("b", "doc", makeEmbedding(4), {}, "test-ns");
    store.add("c", "doc", makeEmbedding(4), {}, "other");
    const count = store.deleteNamespace("test-ns");
    expect(count).toBe(2);
    expect(store.count()).toBe(1);
  });
});

describe("VectorStore — count / listNamespaces / clear", () => {
  it("counts by namespace", () => {
    store.add("a", "d", makeEmbedding(4), {}, "ns1");
    store.add("b", "d", makeEmbedding(4), {}, "ns2");
    store.add("c", "d", makeEmbedding(4), {}, "ns1");
    expect(store.count("ns1")).toBe(2);
    expect(store.count("ns2")).toBe(1);
    expect(store.count()).toBe(3);
  });

  it("lists namespaces", () => {
    store.add("a", "d", makeEmbedding(4), {}, "alpha");
    store.add("b", "d", makeEmbedding(4), {}, "beta");
    const ns = store.listNamespaces();
    expect(ns).toContain("alpha");
    expect(ns).toContain("beta");
  });

  it("clears all documents", () => {
    store.add("a", "d", makeEmbedding(4));
    store.clear();
    expect(store.count()).toBe(0);
  });
});

describe("VectorStore — maxDocuments enforcement", () => {
  it("evicts oldest when limit exceeded", () => {
    const limited = new VectorStore({ maxDocuments: 2, dimensions: 4 });
    limited.add("first", "a", makeEmbedding(4));
    limited.add("second", "b", makeEmbedding(4));
    limited.add("third", "c", makeEmbedding(4));
    expect(limited.count()).toBe(2);
    expect(limited.get("first")).toBeNull(); // evicted
    expect(limited.get("third")).not.toBeNull();
  });
});

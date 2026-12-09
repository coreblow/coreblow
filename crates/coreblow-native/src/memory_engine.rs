use napi::bindgen_prelude::*;
use napi_derive::napi;

#[napi(object)]
#[derive(Debug, Clone, PartialEq)]
pub struct VectorMatch {
  pub index: u32,
  pub score: f64,
}

#[inline]
fn l2_norm_f32(vec: &[f32]) -> f64 {
  let (chunks, rem) = vec.as_chunks::<4>();

  let mut s0 = 0.0f64;
  let mut s1 = 0.0f64;
  let mut s2 = 0.0f64;
  let mut s3 = 0.0f64;

  for c in chunks {
    let v0 = f64::from(c[0]);
    let v1 = f64::from(c[1]);
    let v2 = f64::from(c[2]);
    let v3 = f64::from(c[3]);
    s0 += v0 * v0;
    s1 += v1 * v1;
    s2 += v2 * v2;
    s3 += v3 * v3;
  }

  let mut sum = (s0 + s1) + (s2 + s3);
  for &v in rem {
    let vf = f64::from(v);
    sum += vf * vf;
  }

  sum.sqrt()
}

#[inline]
fn dot_and_row_norm_sq(query: &[f32], row: &[f32]) -> (f64, f64) {
  let (q_chunks, q_rem) = query.as_chunks::<4>();
  let (r_chunks, r_rem) = row.as_chunks::<4>();

  let mut dot0 = 0.0f64;
  let mut dot1 = 0.0f64;
  let mut dot2 = 0.0f64;
  let mut dot3 = 0.0f64;
  let mut nr0 = 0.0f64;
  let mut nr1 = 0.0f64;
  let mut nr2 = 0.0f64;
  let mut nr3 = 0.0f64;

  for (qc, rc) in q_chunks.iter().zip(r_chunks.iter()) {
    let q0 = f64::from(qc[0]);
    let q1 = f64::from(qc[1]);
    let q2 = f64::from(qc[2]);
    let q3 = f64::from(qc[3]);
    let r0 = f64::from(rc[0]);
    let r1 = f64::from(rc[1]);
    let r2 = f64::from(rc[2]);
    let r3 = f64::from(rc[3]);

    dot0 += q0 * r0;
    dot1 += q1 * r1;
    dot2 += q2 * r2;
    dot3 += q3 * r3;
    nr0 += r0 * r0;
    nr1 += r1 * r1;
    nr2 += r2 * r2;
    nr3 += r3 * r3;
  }

  let mut dot = (dot0 + dot1) + (dot2 + dot3);
  let mut row_norm_sq = (nr0 + nr1) + (nr2 + nr3);

  for (&qi, &ri) in q_rem.iter().zip(r_rem.iter()) {
    let qf = f64::from(qi);
    let rf = f64::from(ri);
    dot += qf * rf;
    row_norm_sq += rf * rf;
  }

  (dot, row_norm_sq)
}

#[inline]
fn cosine_similarity_slices(a: &[f32], b: &[f32]) -> f64 {
  if a.is_empty() || a.len() != b.len() {
    return 0.0;
  }

  let (a_chunks, a_rem) = a.as_chunks::<4>();
  let (b_chunks, b_rem) = b.as_chunks::<4>();

  let mut dot0 = 0.0f64;
  let mut dot1 = 0.0f64;
  let mut dot2 = 0.0f64;
  let mut dot3 = 0.0f64;
  let mut na0 = 0.0f64;
  let mut na1 = 0.0f64;
  let mut na2 = 0.0f64;
  let mut na3 = 0.0f64;
  let mut nb0 = 0.0f64;
  let mut nb1 = 0.0f64;
  let mut nb2 = 0.0f64;
  let mut nb3 = 0.0f64;

  for (ac, bc) in a_chunks.iter().zip(b_chunks.iter()) {
    let a0 = f64::from(ac[0]);
    let a1 = f64::from(ac[1]);
    let a2 = f64::from(ac[2]);
    let a3 = f64::from(ac[3]);
    let b0 = f64::from(bc[0]);
    let b1 = f64::from(bc[1]);
    let b2 = f64::from(bc[2]);
    let b3 = f64::from(bc[3]);

    dot0 += a0 * b0;
    dot1 += a1 * b1;
    dot2 += a2 * b2;
    dot3 += a3 * b3;
    na0 += a0 * a0;
    na1 += a1 * a1;
    na2 += a2 * a2;
    na3 += a3 * a3;
    nb0 += b0 * b0;
    nb1 += b1 * b1;
    nb2 += b2 * b2;
    nb3 += b3 * b3;
  }

  let mut dot = (dot0 + dot1) + (dot2 + dot3);
  let mut norm_a = (na0 + na1) + (na2 + na3);
  let mut norm_b = (nb0 + nb1) + (nb2 + nb3);

  for (&ai, &bi) in a_rem.iter().zip(b_rem.iter()) {
    let af = f64::from(ai);
    let bf = f64::from(bi);
    dot += af * bf;
    norm_a += af * af;
    norm_b += bf * bf;
  }

  let denominator = norm_a.sqrt() * norm_b.sqrt();
  if denominator == 0.0 {
    return 0.0;
  }
  let score = dot / denominator;
  if score == 0.0 {
    0.0
  } else {
    score
  }
}

fn batch_cosine_top_k_slices(
  query: &[f32],
  corpus: &[f32],
  dims: usize,
  top_k: usize,
  min_score: f64,
) -> Vec<VectorMatch> {
  if dims == 0 || top_k == 0 || query.len() != dims || corpus.is_empty() {
    return Vec::new();
  }

  let rows = corpus.chunks_exact(dims);
  if !rows.remainder().is_empty() {
    return Vec::new();
  }

  let query_norm = l2_norm_f32(query);
  if query_norm == 0.0 {
    if 0.0 >= min_score {
      let count = rows.len().min(top_k);
      return (0..count)
        .filter_map(|idx| u32::try_from(idx).ok())
        .map(|index| VectorMatch { index, score: 0.0 })
        .collect();
    }
    return Vec::new();
  }

  let mut matches = Vec::with_capacity(rows.len().min(top_k.saturating_mul(2)));
  for (idx, row) in rows.enumerate() {
    let Ok(index) = u32::try_from(idx) else {
      break;
    };
    let (dot, row_norm_sq) = dot_and_row_norm_sq(query, row);
    let denom = query_norm * row_norm_sq.sqrt();
    let raw_score = if denom == 0.0 { 0.0 } else { dot / denom };
    let score = if raw_score == 0.0 { 0.0 } else { raw_score };
    if score >= min_score {
      matches.push(VectorMatch { index, score });
    }
  }

  let cmp_matches = |a: &VectorMatch, b: &VectorMatch| {
    b.score
      .total_cmp(&a.score)
      .then_with(|| a.index.cmp(&b.index))
  };

  if matches.len() > top_k {
    matches.select_nth_unstable_by(top_k, cmp_matches);
    matches.truncate(top_k);
  }
  matches.sort_unstable_by(cmp_matches);
  matches
}

fn encode_f32_le(values: &[f32]) -> Vec<u8> {
  let mut out = vec![0u8; values.len() * 4];
  for (chunk, &val) in out.as_chunks_mut::<4>().0.iter_mut().zip(values.iter()) {
    *chunk = val.to_le_bytes();
  }
  out
}

fn decode_f32_le(bytes: &[u8]) -> napi::Result<Vec<f32>> {
  let (chunks, rem) = bytes.as_chunks::<4>();
  if !rem.is_empty() {
    return Err(napi::Error::from_reason(format!(
      "Invalid f32 binary buffer length {}: must be a multiple of 4 bytes",
      bytes.len()
    )));
  }

  let mut out = Vec::with_capacity(chunks.len());
  for &chunk in chunks {
    out.push(f32::from_le_bytes(chunk));
  }
  Ok(out)
}

/// Compute cosine similarity between two f32 vectors using f64 accumulation.
/// Returns 0.0 for empty vectors, mismatched lengths, or zero-norm inputs.
#[napi]
pub fn cosine_similarity_f32(a: Float32Array, b: Float32Array) -> f64 {
  cosine_similarity_slices(a.as_ref(), b.as_ref())
}

/// Score all rows in a flat row-major f32 corpus against `query` and return
/// the top `top_k` matches with `score >= min_score`, sorted descending by score
/// (tie-breaking by ascending row index).
#[napi]
pub fn batch_cosine_top_k(
  query: Float32Array,
  corpus: Float32Array,
  dims: u32,
  top_k: u32,
  min_score: f64,
) -> Vec<VectorMatch> {
  batch_cosine_top_k_slices(
    query.as_ref(),
    corpus.as_ref(),
    dims as usize,
    top_k as usize,
    min_score,
  )
}

/// Encode a flat Float32Array to little-endian binary bytes.
#[napi]
pub fn encode_f32_vectors_binary(flat: Float32Array) -> Buffer {
  Buffer::from(encode_f32_le(flat.as_ref()))
}

/// Decode little-endian binary bytes back into a Float32Array.
/// Returns an error if the buffer byte length is not a multiple of 4.
#[napi]
pub fn decode_f32_vectors_binary(buf: Buffer) -> napi::Result<Float32Array> {
  decode_f32_le(buf.as_ref()).map(Float32Array::new)
}

#[cfg(test)]
mod tests {
  use super::*;

  #[test]
  fn cosine_similarity_basic_and_high_dim() {
    let a = [1.0f32, 2.0, 3.0];
    assert!((cosine_similarity_slices(&a, &a) - 1.0).abs() < 1e-12);

    let x = [1.0f32, 0.0, 0.0, 0.0, 0.0];
    let y = [0.0f32, 1.0, 0.0, 0.0, 0.0];
    assert_eq!(cosine_similarity_slices(&x, &y), 0.0);

    let pos = [1.0f32, -2.0, 3.0, -4.0, 5.0];
    let neg = [-1.0f32, 2.0, -3.0, 4.0, -5.0];
    assert!((cosine_similarity_slices(&pos, &neg) + 1.0).abs() < 1e-12);

    // High-dimensional vector (1536 dims, OpenAI embedding size)
    let v1: Vec<f32> = (0..1536).map(|i| ((i % 13) as f32) - 6.0).collect();
    let v2: Vec<f32> = (0..1536).map(|i| (((i * 3) % 13) as f32) - 6.0).collect();
    let sim = cosine_similarity_slices(&v1, &v2);
    let expected_dot: f64 = v1
      .iter()
      .zip(v2.iter())
      .map(|(&u, &v)| f64::from(u) * f64::from(v))
      .sum();
    let expected_na: f64 = v1.iter().map(|&u| f64::from(u) * f64::from(u)).sum();
    let expected_nb: f64 = v2.iter().map(|&v| f64::from(v) * f64::from(v)).sum();
    let expected = expected_dot / (expected_na.sqrt() * expected_nb.sqrt());
    assert!((sim - expected).abs() < 1e-12);
  }

  #[test]
  fn cosine_similarity_edge_cases() {
    assert_eq!(cosine_similarity_slices(&[], &[]), 0.0);
    assert_eq!(cosine_similarity_slices(&[1.0, 2.0], &[1.0, 2.0, 3.0]), 0.0);
    assert_eq!(cosine_similarity_slices(&[0.0, 0.0], &[1.0, 2.0]), 0.0);
    assert_eq!(cosine_similarity_slices(&[1.0, 2.0], &[0.0, 0.0]), 0.0);
  }

  #[test]
  fn batch_cosine_top_k_ordering_filtering_and_ties() {
    let query = [1.0f32, 0.0, 0.0, 0.0];
    let corpus = [
      0.0f32, 1.0, 0.0, 0.0, // idx 0: score 0.0
      0.5, 0.5, 0.0, 0.0, // idx 1: score ~0.7071
      1.0, 0.0, 0.0, 0.0, // idx 2: score 1.0
      0.5, 0.5, 0.0, 0.0, // idx 3: score ~0.7071 (tie with idx 1)
      -1.0, 0.0, 0.0, 0.0, // idx 4: score -1.0
      2.0, 0.0, 0.0, 0.0, // idx 5: score 1.0 (tie with idx 2)
    ];

    let top4 = batch_cosine_top_k_slices(&query, &corpus, 4, 4, 0.5);
    assert_eq!(top4.len(), 4);
    // idx 2 before idx 5 (both 1.0), idx 1 before idx 3 (both ~0.7071)
    assert_eq!(top4[0].index, 2);
    assert!((top4[0].score - 1.0).abs() < 1e-12);
    assert_eq!(top4[1].index, 5);
    assert!((top4[1].score - 1.0).abs() < 1e-12);
    assert_eq!(top4[2].index, 1);
    assert!((top4[2].score - std::f64::consts::FRAC_1_SQRT_2).abs() < 1e-12);
    assert_eq!(top4[3].index, 3);
    assert!((top4[3].score - std::f64::consts::FRAC_1_SQRT_2).abs() < 1e-12);

    // Truncate to top_k = 3 must keep tie-break order
    let top3 = batch_cosine_top_k_slices(&query, &corpus, 4, 3, 0.5);
    assert_eq!(
      top3.iter().map(|m| m.index).collect::<Vec<_>>(),
      vec![2, 5, 1]
    );

    // Negative min_score includes negative similarities
    let all = batch_cosine_top_k_slices(&query, &corpus, 4, 10, -1.0);
    assert_eq!(all.len(), 6);
    assert_eq!(all[5].index, 4);
    assert!((all[5].score + 1.0).abs() < 1e-12);
  }

  #[test]
  fn batch_cosine_top_k_edge_cases() {
    let query = [1.0f32, 0.0, 0.0];
    let corpus = [1.0f32, 0.0, 0.0, 0.0, 0.0, 0.0];

    // Empty / zero / mismatched inputs
    assert!(batch_cosine_top_k_slices(&[], &corpus, 0, 5, 0.0).is_empty());
    assert!(batch_cosine_top_k_slices(&query, &[], 3, 5, 0.0).is_empty());
    assert!(batch_cosine_top_k_slices(&query, &corpus, 3, 0, 0.0).is_empty());
    assert!(batch_cosine_top_k_slices(&query, &corpus, 2, 5, 0.0).is_empty());
    assert!(batch_cosine_top_k_slices(&query, &[1.0, 0.0, 0.0, 1.0], 3, 5, 0.0).is_empty());
    assert!(batch_cosine_top_k_slices(&query, &corpus, 3, 5, f64::NAN).is_empty());

    // Zero row in corpus scores 0.0
    let with_zero_row = batch_cosine_top_k_slices(&query, &corpus, 3, 5, 0.0);
    assert_eq!(with_zero_row.len(), 2);
    assert_eq!(with_zero_row[0].index, 0);
    assert!((with_zero_row[0].score - 1.0).abs() < 1e-12);
    assert_eq!(with_zero_row[1].index, 1);
    assert_eq!(with_zero_row[1].score, 0.0);

    // Zero query vector: returns 0.0 scores when min_score <= 0.0, empty when min_score > 0.0
    let zero_query = [0.0f32, 0.0, 0.0];
    let zero_q_zero_min = batch_cosine_top_k_slices(&zero_query, &corpus, 3, 1, 0.0);
    assert_eq!(zero_q_zero_min, vec![VectorMatch { index: 0, score: 0.0 }]);
    assert!(batch_cosine_top_k_slices(&zero_query, &corpus, 3, 5, 0.01).is_empty());
  }

  #[test]
  fn encode_decode_f32_binary_round_trip() {
    let empty: [f32; 0] = [];
    assert!(encode_f32_le(&empty).is_empty());
    assert!(decode_f32_le(&[]).unwrap().is_empty());

    let values = [
      0.0f32,
      -0.0,
      1.0,
      -1.0,
      std::f32::consts::PI,
      -123_456.75,
      f32::MIN_POSITIVE,
      f32::MAX,
      f32::MIN,
    ];
    let encoded = encode_f32_le(&values);
    assert_eq!(encoded.len(), values.len() * 4);
    assert_eq!(&encoded[8..12], &1.0f32.to_le_bytes());

    let decoded = decode_f32_le(&encoded).unwrap();
    assert_eq!(decoded.len(), values.len());
    for (orig, rt) in values.iter().zip(decoded.iter()) {
      assert_eq!(orig.to_bits(), rt.to_bits());
    }
  }

  #[test]
  fn decode_f32_binary_rejects_invalid_lengths() {
    for bad_len in [1usize, 2, 3, 5, 7, 11] {
      let buf = vec![0u8; bad_len];
      let err = decode_f32_le(&buf).expect_err("expected error for non-multiple-of-4 length");
      assert!(err.reason.contains("multiple of 4"));
    }
  }
}

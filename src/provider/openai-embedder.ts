import { setTimeout as sleep } from 'node:timers/promises';
import type { Embedder } from './interfaces.js';

interface Options {
  /** Validate the returned space. Does not request dimension truncation. */
  expectedDims?: number;
  /** Bounded to 32 inputs so even 8192 tokens each fit the aggregate limit. */
  batchSize?: number;
}

type Row = { index?: number; embedding: number[] };

function decode(payload: unknown, count: number, expected?: number): number[][] {
  const rows = (payload as { data?: Row[] } | null)?.data;
  if (!Array.isArray(rows) || rows.length !== count) throw new Error('embeddings API: unexpected row count');
  const output: number[][] = [];
  let dims = expected;
  for (const row of rows) {
    // Older single-input servers sometimes omit the index. Never guess for a batch.
    const index = row?.index === undefined && count === 1 ? 0 : row?.index;
    if (typeof index !== 'number' || !Number.isInteger(index) || index < 0 || index >= count || output[index]) {
      throw new Error('embeddings API: missing, invalid or duplicate index');
    }
    const vec = row.embedding;
    if (!Array.isArray(vec) || !vec.length || !vec.every(Number.isFinite) || !vec.some(x => x !== 0)) {
      throw new Error('embeddings API: invalid vector');
    }
    dims ??= vec.length;
    if (vec.length !== dims) throw new Error(`embeddings API: ${vec.length} dims, expected ${dims}`);
    output[index] = vec;
  }
  return output;
}

/** OpenAI-compatible POST /v1/embeddings. Never include the upstream body in stored errors. */
export class OpenAIEmbedder implements Embedder {
  private readonly batchSize: number;
  private readonly expectedDims?: number;

  constructor(
    private baseUrl = process.env.MINIZEP_OPENAI_EMBED_URL ?? 'http://127.0.0.1:11435',
    private model = process.env.MINIZEP_OPENAI_EMBED_MODEL ?? 'Qwen/Qwen3-Embedding-0.6B',
    private apiKey = process.env.MINIZEP_OPENAI_EMBED_KEY ?? 'local',
    options: Options = {},
  ) {
    this.baseUrl = baseUrl.replace(/\/+$/, '');
    this.batchSize = options.batchSize ?? 32;
    this.expectedDims = options.expectedDims;
    if (!Number.isInteger(this.batchSize) || this.batchSize < 1 || this.batchSize > 32)
      throw new Error('embedding batch size must be 1-32');
  }

  async embed(text: string): Promise<number[]> {
    return (await this.embedBatch([text]))[0];
  }

  async embedBatch(texts: string[], signal?: AbortSignal): Promise<number[][]> {
    const vectors: number[][] = [];
    for (let start = 0; start < texts.length; start += this.batchSize) {
      signal?.throwIfAborted();
      const input = texts.slice(start, start + this.batchSize);
      const body = JSON.stringify({ model: this.model, input });
      const deadline = AbortSignal.timeout(30_000);
      const abort = signal ? AbortSignal.any([signal, deadline]) : deadline;
      for (let attempt = 0; ; attempt++) {
        const response = await fetch(this.baseUrl + '/v1/embeddings', {
          method: 'POST', redirect: 'error',
          headers: { 'content-type': 'application/json', authorization: 'Bearer ' + this.apiKey },
          body, signal: abort,
        });
        if (response.ok) {
          let payload: unknown;
          try { payload = await response.json(); }
          catch { abort.throwIfAborted(); throw new Error('embeddings API: invalid JSON'); }
          vectors.push(...decode(payload, input.length, this.expectedDims ?? vectors[0]?.length));
          break;
        }
        await response.body?.cancel().catch(() => {});
        const after = response.headers.get('retry-after');
        const delay = after === null ? 500 * (attempt + 1) :
          /^\d+$/.test(after) ? Number(after) * 1000 : Math.max(0, Date.parse(after) - Date.now());
        // Retry explicit transient statuses within the original deadline.
        if (attempt >= (response.status === 429 ? 1 : 2) || ![429, 500, 502, 503, 504, 524].includes(response.status) || !(delay <= 3000)) {
          throw new Error('embeddings API HTTP ' + response.status);
        }
        await sleep(delay, undefined, { signal: abort });
      }
    }
    return vectors;
  }
}

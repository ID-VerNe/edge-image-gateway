/**
 * 内存版 R2Bucket mock。
 *
 * 与真实 R2 对齐的关键语义：
 * - `list({ prefix })` 只返回以 prefix 开头的 key（前缀匹配，不是路径匹配）
 * - `list` 单页最多 `limit` 个 key（最大 1000），`truncated` + `cursor` 分页
 * - `delete` 支持单 key 或 key 数组
 *
 * 另外记录每次 `list` 的 prefix / 每次 `delete` 的 key 列表，便于断言字面量。
 */

export interface MockR2ListCall {
  prefix: string;
  limit: number;
}

export interface MockR2Bucket {
  put(key: string, value: unknown, options?: any): Promise<void>;
  get(key: string): Promise<any>;
  head(key: string): Promise<any>;
  list(options?: { prefix?: string; limit?: number; cursor?: string }): Promise<any>;
  delete(key: string | string[]): Promise<void>;
  /** 现存的全部 key（升序） */
  keys(): string[];
  /** 每次 list 的入参 */
  listCalls(): MockR2ListCall[];
  /** 每次 delete 的 key 列表 */
  deleteCalls(): string[][];
}

const MAX_LIST_LIMIT = 1000;

export function createMockR2Bucket(initialKeys: string[] = []): MockR2Bucket {
  const store = new Map<
    string,
    {
      body: unknown;
      contentType: string;
      httpEtag: string;
      customMetadata?: Record<string, string>;
    }
  >();
  const listCalls: MockR2ListCall[] = [];
  const deleteCalls: string[][] = [];

  for (const key of initialKeys) {
    store.set(key, { body: 'seed', contentType: 'image/jpeg', httpEtag: `"r2-${key}"` });
  }

  const bucket: MockR2Bucket = {
    async put(key, value, options?: any) {
      store.set(key, {
        body: value,
        contentType: options?.httpMetadata?.contentType ?? 'application/octet-stream',
        httpEtag: `"r2-${key}"`,
        customMetadata: options?.customMetadata,
      });
    },

    async get(key) {
      const hit = store.get(key);
      if (!hit) return null;
      return {
        key,
        body: hit.body,
        httpEtag: hit.httpEtag,
        customMetadata: hit.customMetadata,
        writeHttpMetadata(headers: Headers) {
          headers.set('Content-Type', hit.contentType);
        },
        async text() {
          return typeof hit.body === 'string' ? hit.body : '';
        },
      };
    },

    async head(key) {
      return store.has(key) ? { key } : null;
    },

    async list(options = {}) {
      if (options.limit !== undefined && options.limit > MAX_LIST_LIMIT) {
        throw new Error(`list limit must be <= ${MAX_LIST_LIMIT}`);
      }
      const prefix = options.prefix ?? '';
      const limit = options.limit ?? MAX_LIST_LIMIT;
      listCalls.push({ prefix, limit });

      const matched = [...store.keys()].filter((k) => k.startsWith(prefix)).sort();
      // cursor 语义：上一页最后一个 key 之后开始
      const start = options.cursor ? matched.indexOf(options.cursor) + 1 : 0;
      const page = matched.slice(start, start + limit);
      const truncated = start + page.length < matched.length;

      return {
        objects: page.map((key) => ({ key, size: 1, etag: 'mock-etag' })),
        truncated,
        cursor: truncated ? page[page.length - 1] : undefined,
      };
    },

    async delete(key) {
      const keys = Array.isArray(key) ? key : [key];
      deleteCalls.push(keys);
      for (const k of keys) store.delete(k);
    },

    keys() {
      return [...store.keys()].sort();
    },

    listCalls() {
      return listCalls;
    },

    deleteCalls() {
      return deleteCalls;
    },
  };

  return bucket;
}

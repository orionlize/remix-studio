/**
 * 聚类：平均链接层次聚类（余弦相似度），用于声纹和人脸。
 *
 * 特征向量都已单位化。平均链接下两个簇的相似度 = 两两相似度的平均 = 两簇"向量和"的点积 / (|A|·|B|)，
 * 所以可以从任意初始簇（向量和 + 个数）出发继续合并：先每集各自聚类，再把各集的簇合并成全剧的簇，
 * 内存只和单集规模有关。两级的结果是近似：簇之间分得开时和一次性聚类全部向量一致，
 * 处在阈值边缘的点可能因为合并顺序不同而归属不同（这些点的置信度本来就低，会进人工校对）。
 *
 * 用最近邻链（NN-chain）算法，O(n²) 时间和内存。
 */

export type Vec = Float32Array;

export function toVec(values: readonly number[]): Vec {
  return Float32Array.from(values);
}

export function dot(a: Vec, b: Vec): number {
  let s = 0;
  for (let i = 0; i < a.length; i++) s += a[i]! * b[i]!;
  return s;
}

export function normalize(v: Vec): Vec {
  const n = Math.sqrt(dot(v, v)) || 1;
  return v.map((x) => x / n);
}

export function addInto(target: Vec, v: Vec): void {
  for (let i = 0; i < target.length; i++) target[i]! += v[i]!;
}

/** 一个簇：向量和与成员个数。 */
export interface Group {
  sum: Vec;
  count: number;
}

/**
 * 平均链接聚类。输入是初始簇，返回每个初始簇的标签（0..k-1，按第一次出现的顺序编号）。
 * 两簇平均相似度不低于 threshold 才合并。
 */
export function averageLinkage(groups: readonly Group[], threshold: number): number[] {
  const n = groups.length;
  if (n === 0) return [];
  const sim = new Float32Array(n * n);
  for (let i = 0; i < n; i++) {
    for (let j = i + 1; j < n; j++) {
      const s = dot(groups[i]!.sum, groups[j]!.sum) / (groups[i]!.count * groups[j]!.count);
      sim[i * n + j] = s;
      sim[j * n + i] = s;
    }
  }
  const size = groups.map((g) => g.count);
  const active = new Uint8Array(n).fill(1);
  const merges: [a: number, b: number, s: number][] = [];
  const chain: number[] = [];
  let remaining = n;

  while (remaining > 1) {
    if (chain.length === 0) chain.push(active.indexOf(1));
    const a = chain[chain.length - 1]!;
    const prev = chain.length >= 2 ? chain[chain.length - 2]! : -1;
    // a 的最近邻；和上一个并列时优先上一个，保证链能终止
    let best = prev;
    let bestS = prev >= 0 ? sim[a * n + prev]! : Number.NEGATIVE_INFINITY;
    for (let b = 0; b < n; b++) {
      if (b === a || !active[b]) continue;
      const s = sim[a * n + b]!;
      if (s > bestS) {
        best = b;
        bestS = s;
      }
    }
    if (best !== prev) {
      chain.push(best);
      continue;
    }
    // a 和 prev 互为最近邻：合并到 prev，按 Lance-Williams 公式更新相似度
    chain.length -= 2;
    merges.push([a, prev, bestS]);
    const total = size[a]! + size[prev]!;
    for (let c = 0; c < n; c++) {
      if (!active[c] || c === a || c === prev) continue;
      const s = (size[a]! * sim[a * n + c]! + size[prev]! * sim[prev * n + c]!) / total;
      sim[prev * n + c] = s;
      sim[c * n + prev] = s;
    }
    size[prev] = total;
    active[a] = 0;
    remaining--;
  }

  // 最近邻链给出的合并顺序不是按相似度排的：排序后只执行不低于阈值的合并（平均链接是单调的）
  merges.sort((x, y) => y[2] - x[2]);
  const parent = Int32Array.from({ length: n }, (_, i) => i);
  const find = (x: number): number => {
    while (parent[x] !== x) {
      parent[x] = parent[parent[x]!]!;
      x = parent[x]!;
    }
    return x;
  };
  for (const [a, b, s] of merges) {
    if (s < threshold) break;
    parent[find(a)] = find(b);
  }
  const label = new Map<number, number>();
  return Array.from({ length: n }, (_, i) => {
    const root = find(i);
    if (!label.has(root)) label.set(root, label.size);
    return label.get(root)!;
  });
}

/** 按标签把成员向量加总成簇。 */
export function groupBy(
  vectors: readonly Vec[],
  labels: readonly number[],
  counts?: readonly number[],
): Group[] {
  const k = labels.length ? Math.max(...labels) + 1 : 0;
  const dim = vectors[0]?.length ?? 0;
  const groups: Group[] = Array.from({ length: k }, () => ({ sum: new Float32Array(dim), count: 0 }));
  labels.forEach((l, i) => {
    addInto(groups[l]!.sum, vectors[i]!);
    groups[l]!.count += counts?.[i] ?? 1;
  });
  return groups;
}

/**
 * 两级聚类：每批（每集）先各自聚类，再把各批的簇合并。返回每批每个向量的全局标签。
 * 是一次性聚类的近似，见文件开头的说明。
 */
export function clusterBatches(batches: readonly (readonly Vec[])[], threshold: number): number[][] {
  const local = batches.map((vectors) => {
    const labels = averageLinkage(
      vectors.map((v) => ({ sum: v, count: 1 })),
      threshold,
    );
    return { labels, groups: groupBy(vectors, labels) };
  });
  const all = local.flatMap((b) => b.groups);
  const global = averageLinkage(all, threshold);
  let offset = 0;
  return local.map((b) => {
    const base = offset;
    offset += b.groups.length;
    return b.labels.map((l) => global[base + l]!);
  });
}

/**
 * 归属置信度：与本簇中心的相似度 s1，减去与最近的其他簇中心的相似度 s2。
 * 差距越大越确定；s1 低于阈值时再打折。centroids 需已单位化。
 */
export function confidence(v: Vec, own: number, centroids: readonly Vec[], threshold: number): number {
  const s1 = dot(v, centroids[own]!);
  let s2 = -1;
  centroids.forEach((c, i) => {
    if (i !== own) s2 = Math.max(s2, dot(v, c));
  });
  let conf = Math.min(1, Math.max(0, 0.5 + 2 * (s1 - s2)));
  if (s1 < threshold) conf *= 0.6;
  return Math.round(conf * 100) / 100;
}

import { randomUUID, createHash } from 'node:crypto';
import { closeSync, existsSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { z } from 'zod';
import { buildDesignReview, type DesignReview } from '../adapter/design-import';

const Id = z.string().uuid();
const Envelope = z.object({
  format: z.literal('dsh-design-review'), version: z.literal(1), reviewId: Id, review: z.unknown(),
}).strict();
const MAX_REVIEW_BYTES = 256 * 1024 * 1024;
const MAX_SAVED_REVIEWS = 20;
const MAX_PENDING = 16;
const PENDING_TTL_MS = 15 * 60 * 1000;

export class DesignReviewStoreError extends Error {
  constructor(readonly code: 'BAD_REVIEW_ID' | 'REVIEW_NOT_FOUND' | 'REVIEW_INVALID' | 'REVIEW_TOO_LARGE' | 'REVIEW_WRITE_FAILED', message: string) {
    super(message); this.name = 'DesignReviewStoreError';
  }
}

/** Persists only reviews produced by this process's validated design parser. */
export class DesignReviewStore {
  private readonly root: string;
  private readonly issued = new Map<string, { review: DesignReview; at: number }>();

  constructor(appDataDir: string) { this.root = resolve(appDataDir, 'design-reviews'); }

  issue(review: DesignReview): string {
    const validated = this.rebuild(review);
    this.prunePending();
    while (this.issued.size >= MAX_PENDING) this.issued.delete(this.issued.keys().next().value as string);
    const reviewId = randomUUID();
    this.issued.set(reviewId, { review: validated, at: Date.now() });
    return reviewId;
  }

  save(reviewId: string): { reviewId: string; sha256: string } {
    this.validateId(reviewId);
    const existing = this.readEnvelope(reviewId);
    if (existing) return { reviewId, sha256: this.hash(existing) };
    const issued = this.issued.get(reviewId);
    if (!issued || Date.now() - issued.at > PENDING_TTL_MS) {
      this.issued.delete(reviewId);
      throw new DesignReviewStoreError('REVIEW_NOT_FOUND', '核对结果已过期或不存在，请重新读取设计文件');
    }
    const review = this.rebuild(issued.review);
    const bytes = Buffer.from(JSON.stringify({ format: 'dsh-design-review', version: 1, reviewId, review }));
    if (bytes.length > MAX_REVIEW_BYTES) throw new DesignReviewStoreError('REVIEW_TOO_LARGE', '核对草稿超过本机保存上限');
    mkdirSync(this.root, { recursive: true });
    const destination = this.file(reviewId);
    const temp = destination + '.tmp-' + randomUUID();
    let fd: number | undefined;
    try {
      fd = openSync(temp, 'wx', 0o600);
      writeFileSync(fd, bytes);
      fsyncSync(fd);
      closeSync(fd); fd = undefined;
      // IDs are random and immutable; if a competing request committed first,
      // keep the first complete file and verify it below.
      try { renameSync(temp, destination); }
      catch (error) { if (!existsSync(destination)) throw error; }
      this.issued.delete(reviewId);
      const saved = this.readEnvelope(reviewId);
      if (!saved) throw new Error('saved review missing');
      this.pruneSaved(reviewId);
      return { reviewId, sha256: this.hash(saved) };
    } catch (error) {
      if (fd !== undefined) closeSync(fd);
      rmSync(temp, { force: true });
      if (error instanceof DesignReviewStoreError) throw error;
      throw new DesignReviewStoreError('REVIEW_WRITE_FAILED', '保存核对草稿失败：' + (error instanceof Error ? error.message : String(error)));
    }
  }

  load(reviewId: string): { reviewId: string; sha256: string; review: DesignReview } {
    this.validateId(reviewId);
    const envelope = this.readEnvelope(reviewId);
    if (!envelope) throw new DesignReviewStoreError('REVIEW_NOT_FOUND', '核对草稿不存在，请重新读取设计文件');
    return { reviewId, sha256: this.hash(envelope), review: this.rebuild(envelope.review) };
  }

  private readEnvelope(reviewId: string): z.infer<typeof Envelope> | null {
    const path = this.file(reviewId);
    if (!existsSync(path)) return null;
    try {
      const stat = lstatSync(path);
      if (!stat.isFile() || stat.isSymbolicLink() || stat.size > MAX_REVIEW_BYTES)
        throw new DesignReviewStoreError('REVIEW_INVALID', '核对草稿文件类型或大小无效');
      const parsed = Envelope.parse(JSON.parse(readFileSync(path, 'utf8')));
      if (parsed.reviewId !== reviewId) throw new Error('review ID mismatch');
      return parsed;
    } catch (error) {
      if (error instanceof DesignReviewStoreError) throw error;
      throw new DesignReviewStoreError('REVIEW_INVALID', '核对草稿损坏或不符合只读核对格式');
    }
  }

  private rebuild(raw: unknown): DesignReview {
    try {
      const review = raw as DesignReview;
      if (review?.status !== 'geometry-review-only' || review.productionReady !== false || !review.draft)
        throw new Error('review status invalid');
      // Recreate derived panels and 3D placements from the strict parser draft;
      // no renderer-supplied geometry can become the stored review evidence.
      return buildDesignReview(review.draft);
    } catch {
      throw new DesignReviewStoreError('REVIEW_INVALID', '核对草稿结构或几何证据无效');
    }
  }

  private validateId(value: string): void {
    if (!Id.safeParse(value).success) throw new DesignReviewStoreError('BAD_REVIEW_ID', '核对草稿编号无效');
  }

  private file(reviewId: string): string { return join(this.root, reviewId + '.json'); }
  private hash(value: unknown): string { return createHash('sha256').update(JSON.stringify(value)).digest('hex'); }
  private pruneSaved(keep: string): void {
    const files = readdirSync(this.root).filter(name => /^[0-9a-f-]{36}\.json$/.test(name))
      .flatMap(name => {
        try {
          const path = join(this.root, name), stat = lstatSync(path);
          return stat.isFile() && !stat.isSymbolicLink() ? [{ name, mtime: stat.mtimeMs }] : [];
        } catch { return []; }
      }).sort((a, b) => b.mtime - a.mtime);
    for (const item of files.filter((file, index) => file.name !== keep + '.json' && index >= MAX_SAVED_REVIEWS - 1))
      rmSync(join(this.root, item.name), { force: true });
  }
  private prunePending(): void {
    const cutoff = Date.now() - PENDING_TTL_MS;
    for (const [id, item] of this.issued) if (item.at < cutoff) this.issued.delete(id);
  }
}

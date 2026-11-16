import { MarkdownDocument, structuralShape, type Segment } from './markdown.js';
import { FormatError, prepareTranslation, restoreTranslation, type ProtectedRequest } from './protocol.js';

/** 与官方注入的翻译回调保持相同参数，模型路由仍由宿主决定。 */
export interface TranslationRequest { text: string; provider: string; targetLanguage: string }
export interface TranslationState { source: string; text: string; pending: boolean; failed: number }
export interface TranslationOptions {
  provider: string; targetLanguage: string; routeKey: string; maxTextChars: number; autoRetry: boolean;
  translate(request: TranslationRequest, signal: AbortSignal): Promise<string>;
  publish(state: TranslationState): void;
  cache?: Map<string, string>;
}
function identity(segment: Segment): string { return `${segment.start}:${segment.end}:${segment.key}`; }

function batchResponses(requests: ProtectedRequest[], response: string): string[] {
  const spans = requests.map(request => {
    const first = request.tokens[0]!.value, last = request.tokens.at(-1)!.value;
    const start = response.indexOf(first), end = response.indexOf(last, start) + last.length;
    if (start < 0 || end < start + first.length) { throw new FormatError('批量翻译缺少片段边界'); }
    return { start, end };
  });
  let cursor = 0;
  for (const span of [...spans].sort((a, b) => a.start - b.start)) {
    if (span.start < cursor || response.slice(cursor, span.start).trim()) { throw new FormatError('批量翻译包含额外内容或重叠片段'); }
    cursor = span.end;
  }
  if (response.slice(cursor).trim()) { throw new FormatError('批量翻译包含额外内容'); }
  return spans.map(span => response.slice(span.start, span.end));
}

/** 单个展开区域的串行状态机，取消后绝不接受旧请求结果。 */
export class TranslationFlow {
  private readonly document = new MarkdownDocument();
  private readonly lifetime = new AbortController();
  private readonly cache: Map<string, string>;
  private readonly results = new Map<string, string>();
  private readonly failed = new Set<string>();
  private readonly attempts = new Map<string, number>();
  private segments: Segment[] = [];
  private source = '';
  private running = false;
  private readonly shapes = new Map<string, string>();
  private busy = false;
  private active: { ids: Set<string>; controller: AbortController } | undefined;

  constructor(private readonly options: TranslationOptions) {
    this.cache = options.cache ?? new Map();
  }
  update(source: string, running: boolean): void {
    if (this.lifetime.signal.aborted) { return; }
    const rewritten = !source.startsWith(this.source);
    this.source = source;
    this.running = running;
    const previousShape = this.document.shape;
    this.segments = this.document.update(source, running, this.options.maxTextChars);
    const keys = new Set(this.segments.map(segment => this.cacheKey(segment)));
    for (const key of this.results.keys()) { if (!keys.has(key)) { this.results.delete(key); } }
    let adopted = false;
    for (const key of keys) {
      if (!this.results.has(key) && this.cache.has(key)) { this.results.set(key, this.cache.get(key)!); adopted = true; }
    }
    if (this.results.size && (rewritten || !running || adopted || previousShape !== this.document.shape) && structuralShape(this.render()) !== this.document.shape) {
      const previous = new Map(this.results);
      this.results.clear();
      for (const segment of this.segments) {
        const key = this.cacheKey(segment), value = previous.get(key);
        if (value === undefined) { continue; }
        if (structuralShape(this.render({ segment, value })) === this.document.shape) { this.results.set(key, value); }
        else {
          this.cache.delete(key);
          this.attempts.set(segment.key, (this.attempts.get(segment.key) ?? 0) + 1);
        }
      }
    }
    const ids = new Set(this.segments.map(identity));
    if (this.active && [...this.active.ids].some(id => !ids.has(id))) { this.active.controller.abort(); }
    for (const key of this.failed) { if (!keys.has(key)) { this.failed.delete(key); } }
    this.emit();
    void this.run();
  }
  retry(): void {
    for (const key of this.failed) {
      const segment = this.segments.find(segment => this.cacheKey(segment) === key);
      if (segment) { this.attempts.set(segment.key, (this.attempts.get(segment.key) ?? 0) + 1); }
    }
    this.failed.clear();
    this.emit();
    void this.run();
  }
  dispose(): void { this.lifetime.abort(); this.active?.controller.abort(); }
  private cacheKey(segment: Segment): string {
    return JSON.stringify([this.options.provider, this.options.targetLanguage, this.options.routeKey, segment.key]);
  }
  private emit(): void {
    if (this.lifetime.signal.aborted) { return; }
    const failed = this.segments.filter(segment => this.failed.has(this.cacheKey(segment))).length;
    this.options.publish({ source: this.source, text: this.render(), pending: this.busy, failed });
  }
  private render(candidate?: { segment: Segment; value: string }, start = 0, end = this.source.length): string {
    let text = '', cursor = start;
    for (const segment of this.segments) {
      if (segment.start < start || segment.end > end) { continue; }
      const value = candidate && candidate.segment.key === segment.key ? candidate.value : this.results.get(this.cacheKey(segment));
      text += this.source.slice(cursor, segment.start) + (value ?? segment.source);
      cursor = segment.end;
    }
    text += this.source.slice(cursor, end);
    return text;
  }
  private validate(request: ProtectedRequest, response: string): string {
    const value = restoreTranslation(request, response);
    const candidate = { segment: request.segment, value };
    const affected = this.segments.filter(segment => segment.key === request.segment.key);
    for (const block of this.document.blocks) {
      if (!affected.some(segment => segment.start >= block.start && segment.end <= block.end)) { continue; }
      const definitions = this.document.references ? '\n\n' + this.document.references : '';
      const original = this.source.slice(block.start, block.end) + definitions;
      let expected = this.shapes.get(original);
      if (expected === undefined) {
        expected = structuralShape(original); this.shapes.set(original, expected);
        if (this.shapes.size > 256) { this.shapes.delete(this.shapes.keys().next().value!); }
      }
      if (structuralShape(this.render(candidate, block.start, block.end) + definitions) !== expected) {
        throw new FormatError('译文片段拼接后改变了 Markdown 结构');
      }
    }
    if (!this.running && this.pending().length === 1 && structuralShape(this.render(candidate)) !== this.document.shape) {
      throw new FormatError('完整译文的 Markdown 结构与原文不一致');
    }
    return value;
  }
  private pending(): Segment[] {
    const seen = new Set<string>();
    return this.segments.filter(segment => {
      const key = this.cacheKey(segment);
      if (seen.has(key) || this.results.has(key) || this.failed.has(key)) { return false; }
      seen.add(key);
      return true;
    });
  }
  private async send(text: string, signal: AbortSignal): Promise<string> {
    signal.throwIfAborted();
    if (text.length > this.options.maxTextChars) { throw new Error('翻译请求超过宿主长度限制'); }
    const result = await new Promise<string>((resolve, reject) => {
      const aborted = (): void => { reject(signal.reason); };
      signal.addEventListener('abort', aborted, { once: true });
      Promise.resolve().then(() => {
        signal.throwIfAborted();
        return this.options.translate({ text, provider: this.options.provider, targetLanguage: this.options.targetLanguage }, signal);
      }).then(resolve, reject).finally(() => { signal.removeEventListener('abort', aborted); });
    });
    signal.throwIfAborted();
    return result;
  }
  private async run(): Promise<void> {
    if (this.busy || this.lifetime.signal.aborted || !this.pending().length) { return; }
    this.busy = true;
    this.emit();
    try {
      while (!this.lifetime.signal.aborted && this.pending().length) {
        const controller = new AbortController();
        const signal = AbortSignal.any([this.lifetime.signal, controller.signal]);
        const active = { ids: new Set<string>(), controller };
        this.active = active;
        const batch: ProtectedRequest[] = [];
        try {
          let length = 0;
          for (const segment of this.pending()) {
            active.ids.add(identity(segment));
            const request = await prepareTranslation(segment, this.options.routeKey, this.attempts.get(segment.key) ?? 0);
            signal.throwIfAborted();
            if (batch.length && length + 1 + request.text.length > this.options.maxTextChars) { active.ids.delete(identity(segment)); break; }
            batch.push(request); length += request.text.length + (batch.length > 1 ? 1 : 0);
          }
          let responses: string[] = [];
          let formatFailure: FormatError | undefined;
          const response = await this.send(batch.map(request => request.text).join('\n'), signal);
          try { responses = batchResponses(batch, response); }
          catch (error) {
            if (!(error instanceof FormatError)) { throw error; }
            formatFailure = error;
          }
          for (let index = 0; index < batch.length; index++) {
            const request = batch[index]!;
            try {
              let translated: string;
              try {
                if (formatFailure) { throw formatFailure; }
                translated = this.validate(request, responses[index]!);
              } catch (error) {
                if (!(error instanceof FormatError) || !this.options.autoRetry) { throw error; }
                const attempt = (this.attempts.get(request.segment.key) ?? 0) + 1;
                this.attempts.set(request.segment.key, attempt);
                const retried = await prepareTranslation(request.segment, this.options.routeKey, attempt);
                translated = this.validate(retried, await this.send(retried.text, signal));
              }
              signal.throwIfAborted();
              this.cache.set(this.cacheKey(request.segment), translated);
              this.results.set(this.cacheKey(request.segment), translated);
              while (this.cache.size > 256) { this.cache.delete(this.cache.keys().next().value!); }
            } catch (error) {
              if (signal.aborted) { throw error; }
              this.failed.add(this.cacheKey(request.segment));
            }
            this.emit();
          }
        } catch (error) {
          if (!signal.aborted) {
            for (const segment of this.segments) {
              if (active.ids.has(identity(segment))) { this.failed.add(this.cacheKey(segment)); }
            }
          }
        } finally {
          if (this.active === active) { this.active = undefined; }
        }
      }
    } finally {
      this.busy = false;
      this.emit();
    }
  }
}

import { fromMarkdown } from 'mdast-util-from-markdown';
import { gfmFromMarkdown } from 'mdast-util-gfm';
import { mathFromMarkdown } from 'mdast-util-math';
import { gfm } from 'micromark-extension-gfm';
import { math } from 'micromark-extension-math';
import type { Root, RootContent } from 'mdast';

/** 源码区间保留原始符号，避免重新序列化改变缩进与换行。 */
export interface TextPiece { kind: 'text'; raw: string; start: number; end: number }
export interface MarkPiece { kind: 'mark'; raw: string; start: number; end: number; role: 'atom' | 'open' | 'close'; id: string; fixed: boolean }
export type Piece = TextPiece | MarkPiece;
/** 一次翻译的连续源码区间，跨区间的强调或链接以只读上下文补齐。 */
export interface Segment {
  start: number; end: number; source: string; pieces: Piece[];
  before: MarkPiece[]; after: MarkPiece[]; key: string;
}
type Ast = { type: string; value?: string; url?: string; identifier?: string; children?: Ast[]; position?: { start: { offset?: number }; end: { offset?: number } } };
const inlineParents = new Set(['strong', 'emphasis', 'delete', 'link', 'linkReference']);
const prose = new Set(['paragraph', 'heading', 'tableCell']);
const graphemes = new Intl.Segmenter(undefined, { granularity: 'grapheme' });
const words = new Intl.Segmenter(undefined, { granularity: 'word' });
const sentences = new Intl.Segmenter('en', { granularity: 'sentence' });

/** 等长字母遮蔽 TeX，避免改变源码偏移或把行首公式误判为缩进代码。 */
export function parseMarkdown(source: string): Root {
  const masked = source.replace(/\\\([\s\S]*?\\\)|\\\[[\s\S]*?\\\]/gu, value => value.replace(/[^\r\n]/g, 'x'));
  return fromMarkdown(masked, { extensions: [gfm({ singleTilde: false }), math()], mdastExtensions: [gfmFromMarkdown(), mathFromMarkdown()] });
}

function range(node: Ast, base: number): [number, number] {
  return [base + (node.position?.start.offset ?? 0), base + (node.position?.end.offset ?? 0)];
}
function mark(source: string, start: number, end: number, role: MarkPiece['role'] = 'atom', id = `${start}:${end}`, fixed = false): MarkPiece {
  return { kind: 'mark', raw: source.slice(start, end), start, end, role, id, fixed };
}
function textPieces(source: string, start: number, end: number): Piece[] {
  const result: Piece[] = [];
  const raw = source.slice(start, end);
  const protectedText = /\\\([\s\S]*?\\\)|\\\[[\s\S]*?\\\]|⟦[^⟧]*⟧|\\[!-/:-@\[-`{-~]|&(?:#[0-9]+|#x[\da-fA-F]+|[a-zA-Z][a-zA-Z0-9]+);|\r?\n[\t ]*(?:>[\t ]*)*/gu;
  let cursor = 0;
  for (const match of raw.matchAll(protectedText)) {
    if (match.index > cursor) {
      result.push({ kind: 'text', raw: raw.slice(cursor, match.index), start: start + cursor, end: start + match.index });
    }
    result.push(mark(source, start + match.index, start + match.index + match[0].length, 'atom', undefined, true));
    cursor = match.index + match[0].length;
  }
  if (cursor < raw.length) {
    result.push({ kind: 'text', raw: raw.slice(cursor), start: start + cursor, end });
  }
  return result;
}
function inlinePieces(source: string, nodes: Ast[], base: number): Piece[] {
  const result: Piece[] = [];
  let previousEnd: number | undefined;
  for (let index = 0; index < nodes.length; index++) {
    const node = nodes[index]!;
    const [start, end] = range(node, base);
    if (previousEnd !== undefined && previousEnd < start) { result.push(mark(source, previousEnd, start, 'atom', undefined, true)); }
    previousEnd = end;
    const tag = node.type === 'html' ? /^<([a-z][\w:-]*)\b[^]*>$/iu.exec(source.slice(start, end))?.[1]?.toLowerCase() : undefined;
    if (tag && !/\/\s*>$/u.test(source.slice(start, end)) && !new Set(['area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta', 'param', 'source', 'track', 'wbr']).has(tag)) {
      let depth = 1, last = nodes.length - 1;
      for (let next = index + 1; next < nodes.length; next++) {
        const sibling = nodes[next]!;
        if (sibling.type !== 'html') { continue; }
        const [from, to] = range(sibling, base), raw = source.slice(from, to);
        if (new RegExp(`^</${tag}\\s*>$`, 'iu').test(raw)) { depth--; }
        else if (new RegExp(`^<${tag}(?=[\\s/>])`, 'iu').test(raw) && !/\/\s*>$/u.test(raw)) { depth++; }
        if (depth === 0) { last = next; break; }
      }
      const [, stop] = range(nodes[last]!, base);
      result.push(mark(source, start, stop, 'atom', undefined, true));
      previousEnd = stop; index = last;
      continue;
    }
    if (node.type === 'text') {
      result.push(...textPieces(source, start, end));
    } else if (inlineParents.has(node.type) && node.children?.length && !(node.type === 'link' && (source[start] === '<' || source[start] !== '['))) {
      const [first] = range(node.children[0]!, base);
      const [, last] = range(node.children.at(-1)!, base);
      const id = `${start}:${end}`;
      result.push(mark(source, start, first, 'open', id));
      result.push(...inlinePieces(source, node.children, base));
      result.push(mark(source, last, end, 'close', id));
    } else {
      result.push(mark(source, start, end, 'atom', undefined, node.type === 'html' || node.type === 'break'));
    }
  }
  return result;
}
function splitPieces(pieces: Piece[], limit: number): Piece[] {
  return pieces.flatMap<Piece>(piece => piece.kind === 'mark' ? [piece] : [...words.segment(piece.raw)].flatMap(word => {
    const parts = word.segment.length > Math.max(1, limit - 256) ? [...graphemes.segment(word.segment)] : [{ segment: word.segment, index: 0 }];
    return parts.map(part => ({ kind: 'text' as const, raw: part.segment,
      start: piece.start + word.index + part.index, end: piece.start + word.index + part.index + part.segment.length }));
  }));
}
function compact(pieces: Piece[]): Piece[] {
  const result: Piece[] = [];
  for (const piece of pieces) {
    const last = result.at(-1);
    if (piece.kind === 'text' && last?.kind === 'text' && last.end === piece.start) {
      result[result.length - 1] = { ...last, raw: last.raw + piece.raw, end: piece.end };
    } else {
      result.push(piece);
    }
  }
  return result;
}
function planRegion(source: string, pieces: Piece[], complete: boolean, limit: number): Segment[] {
  if (!pieces.length) { return []; }
  const split = splitPieces(pieces, limit);
  const uncertain = complete ? -1 : split.findIndex(piece => piece.kind === 'text' && /[`*_[<$\\]/u.test(piece.raw));
  const atoms = uncertain < 0 ? split : split.slice(0, uncertain);
  let visible = '';
  const visibleEnds: number[] = [];
  for (const piece of atoms) {
    visible += piece.kind === 'text' ? piece.raw : piece.role === 'atom' ? '\uFFFC' : '';
    visibleEnds.push(visible.length);
  }
  const boundaries = new Set<number>();
  for (const sentence of sentences.segment(visible)) {
    const end = sentence.index + sentence.segment.length;
    const separated = /^\s/u.test(source.slice(pieces.at(-1)!.end));
    if (end < visible.length || complete || /[。！？][”’"']*\s*$/u.test(sentence.segment) || /[.!?][”’"']*\s+$/u.test(sentence.segment)
      || separated && /[.!?][”’"']*$/u.test(sentence.segment)) {
      boundaries.add(end);
    }
  }
  const stack: MarkPiece[] = [];
  const closes = new Map(pieces.filter((p): p is MarkPiece => p.kind === 'mark' && p.role === 'close').map(p => [p.id, p]));
  const segments: Segment[] = [];
  let chunk: Piece[] = [], before: MarkPiece[] = [], weight = 0;
  // 每个标记预留指纹、尝试序号和索引空间，实际请求发送前仍检查精确长度。
  const tokenWeight = 64;
  const flush = (): void => {
    while (chunk[0]?.kind === 'text' && /^\s+$/u.test(chunk[0].raw)) { chunk.shift(); }
    while (chunk.at(-1)?.kind === 'text' && /^\s+$/u.test(chunk.at(-1)!.raw)) { chunk.pop(); }
    if (!chunk.length) { before = [...stack]; weight = 0; return; }
    const start = chunk[0]!.start, end = chunk.at(-1)!.end;
    const after = [...stack].reverse().map(open => closes.get(open.id)!);
    const merged = compact(chunk);
    if (merged.some(p => p.kind === 'text' && /[\p{L}\p{N}]/u.test(p.raw))) {
      const key = JSON.stringify([source.slice(start, end), before.map(p => p.raw), after.map(p => p.raw), merged.map(p => p.kind === 'mark' ? [p.role, p.raw, p.fixed] : p.raw)]);
      segments.push({ start, end, source: source.slice(start, end), pieces: merged, before: [...before], after, key });
    }
    chunk = []; before = [...stack]; weight = 0;
  };
  for (let i = 0; i < atoms.length; i++) {
    const piece = atoms[i]!;
    const added = piece.kind === 'mark' ? tokenWeight : piece.raw.length;
    const overhead = tokenWeight * (2 + before.length + stack.length + (piece.kind === 'mark' && piece.role === 'open' ? 1 : 0));
    if (chunk.length && weight + added + overhead > limit) { flush(); }
    chunk.push(piece); weight += added;
    if (piece.kind === 'mark' && piece.role === 'open') { stack.push(piece); }
    if (piece.kind === 'mark' && piece.role === 'close') { stack.pop(); }
    const next = atoms[i + 1];
    if (boundaries.has(visibleEnds[i]!) && (!next || next.kind !== 'mark' || next.role !== 'close')) { flush(); }
  }
  if (complete) { flush(); }
  return segments;
}

/** 只重新解析可能继续变化的末尾块，生成结束或原文改写时完整复核。 */
export class MarkdownDocument {
  shape = '';
  blocks: { start: number; end: number }[] = [];
  references = '';
  private source = '';
  private frozen: { node: RootContent; base: number; segments: Segment[] }[] = [];
  private frontier = 0;
  private definitions = '';
  private definitionKey = '';
  private limit = 0;

  update(source: string, running: boolean, maxTextChars: number): Segment[] {
    if (!source.startsWith(this.source) || !running || this.limit !== maxTextChars) {
      this.frozen = []; this.frontier = 0; this.definitions = '';
    }
    this.limit = maxTextChars;
    const base = this.frontier;
    const tail = source.slice(base);
    const parsed = parseMarkdown(tail + (this.definitions ? '\n\n' + this.definitions : ''));
    const current = parsed.children.filter(node => (node.position?.start.offset ?? 0) < tail.length).map(node => ({ node, base }));
    const all = [...this.frozen, ...current];
    const definitions: string[] = [];
    const collectDefinitions = (node: Ast, offset: number, into = definitions): void => {
      if (node.type === 'definition' || node.type === 'footnoteDefinition') {
        const [start, end] = range(node, offset);
        into.push(source.slice(start, end).replace(/\r?\n[\t ]*(?:>[\t ]*)+/gu, '\n'));
      }
      for (const child of node.children ?? []) { collectDefinitions(child, offset, into); }
    };
    for (const item of all) { collectDefinitions(item.node as Ast, item.base); }
    const definitionKey = JSON.stringify(definitions);
    if (definitionKey !== this.definitionKey && this.frozen.length) {
      this.definitionKey = definitionKey;
      this.frozen = []; this.frontier = 0; this.definitions = '';
      return this.update(source, running, maxTextChars);
    }
    this.definitionKey = definitionKey;
    this.shape = shapeTree({ type: 'root', children: all.map(item => item.node as Ast) });
    this.blocks = all.map(item => { const [start, end] = range(item.node as Ast, item.base); return { start, end }; });
    this.references = definitions.join('\n');
    const regions: { pieces: Piece[]; end: number }[] = [];
    const visit = (node: Ast, offset: number): void => {
      if (node.type === 'definition' || node.type === 'footnoteDefinition') { return; }
      if (prose.has(node.type) && node.children) {
        regions.push({ pieces: inlinePieces(source, node.children, offset), end: range(node, offset)[1] });
      } else {
        for (const child of node.children ?? []) { visit(child, offset); }
      }
    };
    for (const item of current) { visit(item.node as Ast, item.base); }
    const result = [...this.frozen.flatMap(item => item.segments), ...regions.flatMap((region, index) => planRegion(source, region.pieces,
      !running || index < regions.length - 1 || /^(?:\r?\n[\t ]*){2}/u.test(source.slice(region.end)), maxTextChars))];
    if (running && current.length > 2) {
      const stable = current.slice(0, -2);
      this.frozen.push(...stable.map(item => {
        const [start, end] = range(item.node as Ast, item.base);
        return { ...item, segments: result.filter(segment => segment.start >= start && segment.end <= end) };
      }));
      this.frontier = base + (stable.at(-1)!.node.position?.end.offset ?? 0);
      const frozenDefinitions: string[] = [];
      for (const item of stable) {
        collectDefinitions(item.node as Ast, item.base, frozenDefinitions);
      }
      this.definitions += frozenDefinitions.join('\n') + '\n';
    }
    this.source = source;
    return result;
  }
}

/** 忽略译文文字与同级行内单元的顺序，比较 Markdown 类型和受保护属性。 */
export function structuralShape(source: string): string {
  return shapeTree(parseMarkdown(source) as Ast);
}
function shapeTree(root: Ast): string {
  const shape = (node: Ast): unknown => {
    if (node.type === 'text') { return undefined; }
    const children = node.children?.map(shape).filter(value => value !== undefined);
    if (children && (prose.has(node.type) || inlineParents.has(node.type))) { children.sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b))); }
    return [node.type, node.url, node.identifier, node.children ? undefined : node.value, children];
  };
  return JSON.stringify(shape(root));
}

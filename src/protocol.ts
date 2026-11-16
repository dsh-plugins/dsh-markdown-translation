import { structuralShape, type Segment, type MarkPiece } from './markdown.js';

/** 格式失败与网络失败分开，仅格式失败参与自动重试。 */
export class FormatError extends Error {
  override name = 'FormatError';
}
interface Token { value: string; piece?: MarkPiece; parent: string | undefined; synthetic: boolean }
/** 待发送文本与只保存在本地的原始 Markdown 对照表。 */
export interface ProtectedRequest { text: string; segment: Segment; tokens: Token[]; prefix: string }

/** 指纹同时覆盖原文、格式上下文和模型路由，使官方会话缓存保持隔离。 */
export async function prepareTranslation(segment: Segment, route: string, attempt: number): Promise<ProtectedRequest> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(JSON.stringify(['markdown-v1', route, segment.key])));
  const hash = Array.from(new Uint8Array(digest).slice(0, 16), byte => byte.toString(16).padStart(2, '0')).join('');
  const prefix = `D1_${hash}_${attempt.toString(36)}_`;
  const tokens: Token[] = [];
  const stack: string[] = [];
  const ids = new Map<string, string>();
  const add = (piece?: MarkPiece, synthetic = false): string => {
    const value = `⟦${prefix}${tokens.length.toString(36)}⟧`;
    let parent = stack.at(-1);
    if (piece?.role === 'close') {
      if (stack.pop() !== ids.get(piece.id)) { throw new FormatError('原文格式上下文不完整'); }
      parent = stack.at(-1);
    }
    tokens.push({ value, piece, parent, synthetic });
    if (piece?.role === 'open') { ids.set(piece.id, value); stack.push(value); }
    return value;
  };
  let text = add();
  for (const piece of segment.before) { text += add(piece, true); }
  for (const piece of segment.pieces) { text += piece.kind === 'text' ? piece.raw : add(piece); }
  for (const piece of segment.after) { text += add(piece, true); }
  text += add();
  return { text, segment, tokens, prefix };
}

function literalText(text: string): string {
  return text.replace(/[\r\n\t]+/gu, ' ').replace(/[!-/:-@\[-`{-~]/gu, '\\$&');
}
/** 校验身份、配对、祖先关系和最终语法，阻止合法标记被错误地重新嵌套。 */
export function restoreTranslation(request: ProtectedRequest, translated: string): string {
  const { tokens, segment } = request;
  const found = [...translated.matchAll(/⟦[^⟧]*⟧/gu)];
  const lookup = new Map(tokens.map(token => [token.value, token]));
  if (found.length !== tokens.length || new Set(found.map(m => m[0])).size !== tokens.length
    || found.some(match => !lookup.has(match[0])) || found[0]?.[0] !== tokens[0]?.value || found.at(-1)?.[0] !== tokens.at(-1)?.value
    || translated.slice(0, found[0]?.index).trim() || translated.slice((found.at(-1)?.index ?? 0) + (found.at(-1)?.[0].length ?? 0)).trim()) {
    throw new FormatError('翻译标记缺失、重复或出现额外内容');
  }
  const stack: Token[] = [], fixed: string[] = [];
  let output = '', cursor = 0;
  for (const match of found) {
    const token = lookup.get(match[0])!;
    const piece = token.piece;
    if (piece?.role === 'close') {
      const open = stack.pop();
      if (open?.piece?.id !== piece.id) { throw new FormatError('翻译标记配对错误'); }
    }
    if (token.parent !== stack.at(-1)?.value) { throw new FormatError('翻译改变了 Markdown 嵌套关系'); }
    if (piece?.role === 'open') { stack.push(token); }
    if (piece?.fixed) { fixed.push(token.value); }
    output += literalText(translated.slice(cursor, match.index));
    if (piece && !token.synthetic) { output += piece.raw; }
    cursor = match.index + match[0].length;
  }
  if (stack.length || JSON.stringify(fixed) !== JSON.stringify(tokens.filter(t => t.piece?.fixed).map(t => t.value))) {
    throw new FormatError('翻译改变了固定结构的顺序');
  }
  // 原样返回时保留输入的精确转义；实际译文中的新标点必须作为普通文字插入。
  if (translated === request.text) { return segment.source; }
  const leading = segment.source.match(/^\s*/u)![0], trailing = segment.source.match(/\s*$/u)![0];
  output = leading + output.trim() + trailing;
  const before = segment.before.map(p => p.raw).join(''), after = segment.after.map(p => p.raw).join('');
  if (structuralShape(before + output + after) !== structuralShape(before + segment.source + after)) {
    throw new FormatError('译文 Markdown 结构与原文不一致');
  }
  return output;
}

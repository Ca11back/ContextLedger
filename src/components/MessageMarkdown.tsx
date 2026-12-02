import MarkdownIt, { type Token } from 'markdown-it';
import {
  type CSSProperties,
  createElement,
  Fragment,
  type JSX,
  type ReactNode,
  useMemo,
} from 'react';

const maxSourceLength = 128 * 1024;
const maxTokens = 10_000;
const maxDepth = 40;
const safeLink = /^https?:\/\/[^/?#\\]/i;

class BoundedBlocks extends MarkdownIt.StateBlock {
  override push(type: string, tag: string, nesting: Token['nesting']): Token {
    // A sparse table can create many empty cells from a small amount of input.
    if (this.tokens.length >= maxTokens) throw new Error('Markdown block limit exceeded');
    return super.push(type, tag, nesting);
  }
}

// The parser recognizes raw HTML so its tokens can be displayed literally as React text.
// No Markdown-generated HTML or parser attributes are ever applied to the DOM.
const markdown = new MarkdownIt({ html: true, breaks: true });
markdown.block.State = BoundedBlocks;

const elements = new Map<string, keyof JSX.IntrinsicElements>([
  ['paragraph_open', 'p'],
  ['blockquote_open', 'blockquote'],
  ['bullet_list_open', 'ul'],
  ['list_item_open', 'li'],
  ['em_open', 'em'],
  ['strong_open', 'strong'],
  ['s_open', 'del'],
  ['thead_open', 'thead'],
  ['tbody_open', 'tbody'],
  ['tr_open', 'tr'],
]);

const headings = new Map<string, 'h1' | 'h2' | 'h3' | 'h4' | 'h5' | 'h6'>([
  ['h1', 'h1'],
  ['h2', 'h2'],
  ['h3', 'h3'],
  ['h4', 'h4'],
  ['h5', 'h5'],
  ['h6', 'h6'],
]);

function MarkdownScroll({
  label,
  style,
  children,
}: {
  label: string;
  style: 'markdown-table' | 'markdown-code';
  children: ReactNode;
}) {
  return (
    // biome-ignore lint/a11y/noNoninteractiveTabindex: Keyboard users can scroll this region.
    <section className={`markdown-scroll ${style}`} tabIndex={0} aria-label={label}>
      {children}
    </section>
  );
}

function renderContainer(token: Token, children: ReactNode[], key: number): ReactNode {
  if (token.hidden) return <Fragment key={key}>{children}</Fragment>;
  switch (token.type) {
    case 'heading_open':
      return createElement(headings.get(token.tag) ?? 'p', { key }, children);
    case 'ordered_list_open':
      return (
        <ol key={key} start={Number(token.attrGet('start') ?? 1)}>
          {children}
        </ol>
      );
    case 'link_open': {
      const href = token.attrGet('href');
      if (typeof href !== 'string' || !safeLink.test(href) || !URL.canParse(href)) {
        return <Fragment key={key}>{children}</Fragment>;
      }
      return (
        <a key={key} href={href} target="_blank" rel="noopener noreferrer" className="link">
          {children}
        </a>
      );
    }
    case 'table_open':
      return (
        <MarkdownScroll key={key} style="markdown-table" label="表格">
          <table>{children}</table>
        </MarkdownScroll>
      );
    case 'th_open':
    case 'td_open': {
      const alignment = token.attrGet('style');
      const textAlign =
        alignment === 'text-align:center'
          ? 'center'
          : alignment === 'text-align:right'
            ? 'right'
            : undefined;
      const style: CSSProperties | undefined = textAlign ? { textAlign } : undefined;
      return token.type === 'th_open' ? (
        <th key={key} scope="col" style={style}>
          {children}
        </th>
      ) : (
        <td key={key} style={style}>
          {children}
        </td>
      );
    }
    default: {
      const tag = elements.get(token.type);
      return tag ? (
        createElement(tag, { key }, children)
      ) : (
        <Fragment key={key}>{children}</Fragment>
      );
    }
  }
}

function renderLeaf(token: Token, key: number): ReactNode {
  switch (token.type) {
    case 'inline':
      return <Fragment key={key}>{renderTokens(token.children ?? [])}</Fragment>;
    case 'fence':
    case 'code_block':
      return (
        <MarkdownScroll key={key} style="markdown-code" label="代码块">
          <pre>
            <code>{token.content}</code>
          </pre>
        </MarkdownScroll>
      );
    case 'code_inline':
      return <code key={key}>{token.content}</code>;
    case 'softbreak':
    case 'hardbreak':
      return <br key={key} />;
    case 'hr':
      return <hr key={key} />;
    case 'image':
      return (
        <span key={key} className="media-chip">
          图片{token.content ? ` · ${token.content}` : ''}
        </span>
      );
    case 'html_block':
      return (
        <div key={key} className="markdown-literal">
          {token.content}
        </div>
      );
    default:
      return token.content;
  }
}

function renderTokens(tokens: Token[]): ReactNode[] {
  let position = 0;
  function renderGroup(): ReactNode[] {
    const nodes: ReactNode[] = [];
    while (position < tokens.length) {
      const key = position;
      const token = tokens[position++]!;
      if (token.nesting === -1) break;
      nodes.push(
        token.nesting === 1 ? renderContainer(token, renderGroup(), key) : renderLeaf(token, key),
      );
    }
    return nodes;
  }
  return renderGroup();
}

function parse(source: string): ReactNode[] | null {
  if (source.length > maxSourceLength) return null;
  try {
    const tokens = markdown.parse(source, {});
    let count = 0;
    function withinLimit(group: Token[], level = 0): boolean {
      for (const token of group) {
        level += token.nesting;
        if (++count > maxTokens || level > maxDepth) return false;
        if (token.children && !withinLimit(token.children, level + 1)) return false;
      }
      return true;
    }
    return withinLimit(tokens) ? renderTokens(tokens) : null;
  } catch {
    return null;
  }
}

export function SourceToggle({ pressed, onToggle }: { pressed: boolean; onToggle: () => void }) {
  return (
    <button
      type="button"
      className="link small message-source-toggle"
      aria-pressed={pressed}
      onClick={onToggle}
    >
      原文
    </button>
  );
}

export function MessageMarkdown({ text, source }: { text: string; source: boolean }) {
  const rendered = useMemo(() => (source ? null : parse(text)), [source, text]);
  if (source || !rendered?.length) {
    return (
      <>
        <div className="text markdown-source">{text}</div>
        {!source && rendered === null && <p className="note">正文超出排版上限，已显示原文。</p>}
      </>
    );
  }
  return <div className="text markdown-body">{rendered}</div>;
}

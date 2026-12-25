// Consume each opening marker and its contents once. An unclosed comment or
// raw-text block hides the remainder, even if it contains more start tags.
export function stripInert(html: string, scripts?: string[], omitHead = false): string {
  const open = omitHead ? /<!--|<(script|style|head)\b|<(\/?template)(?=[\s/>])[^<>]*>/gi
    : /<!--|<(script|style)\b|<(\/?template)(?=[\s/>])[^<>]*>/gi;
  const close = { script: /<\/script\s*>/gi, style: /<\/style\s*>/gi, head: /<\/head\s*>/gi };
  const chunks: string[] = [];
  let offset = 0, templates = 0;
  for (let match; (match = open.exec(html));) {
    if (!templates) chunks.push(html.slice(offset, match.index));
    if (match[2]) {
      templates = match[2][0] === '/' ? Math.max(0, templates - 1) : templates + 1;
      offset = open.lastIndex;
    } else if (match[0] === '<!--') {
      const end = html.indexOf('-->', open.lastIndex);
      offset = end < 0 ? html.length : end + 3;
    } else {
      const name = match[1].toLowerCase() as keyof typeof close;
      const closing = close[name];
      closing.lastIndex = open.lastIndex;
      offset = closing.test(html) ? closing.lastIndex : html.length;
      if (!templates && name === 'script') scripts?.push(html.slice(match.index, offset));
    }
    open.lastIndex = offset;
  }
  if (!templates) chunks.push(html.slice(offset));
  return chunks.join(' ');
}

const voidElements = new Set('area base br col embed hr img input link meta param source track wbr'.split(' '));

function decode(value: string): string {
  return value.replace(/&(?:amp|lt|gt|quot|#39|#47|#x2f);/gi, entity => {
    switch (entity.toLowerCase()) {
      case '&amp;': return '&';
      case '&lt;': return '<';
      case '&gt;': return '>';
      case '&quot;': return '"';
      case '&#39;': return "'";
      default: return '/';
    }
  });
}

// A static estimate of what survives a text extraction. Consume each tag
// once, including quoted values, and never run JS or load a stylesheet.
export function visibleText(body: string, onLink?: (href: string) => void,
  onTag?: (name: string, attributes: ReadonlyMap<string, string>) => void): string {
  const html = stripInert(body, undefined, true);
  const tags = /<(\/?)([a-z][\w-]*)(?=[\s/>])(?:[^>"']|"[^"]*(?:"|$)|'[^']*(?:'|$))*(?:>|$)/gi;
  const chunks: string[] = [];
  let hidden = '', depth = 0, offset = 0;
  for (let tag; (tag = tags.exec(html));) {
    if (!hidden) chunks.push(html.slice(offset, tag.index));
    offset = tags.lastIndex;
    const name = tag[2].toLowerCase();
    if (hidden) {
      if (hidden === name) depth += tag[1] ? -1 : 1;
      if (!depth) hidden = '';
      continue;
    }
    if (tag[1]) {
      if (onTag && name === 'form') onTag('/form', new Map());
      continue;
    }
    if (!onTag && voidElements.has(name)) continue;

    let href: string | undefined;
    const fields = onTag ? new Map<string, string>() : undefined;
    let omit = name === 'title';
    const attrs = /([^\s=/"'<>]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+)))?/g;
    attrs.lastIndex = name.length + 1;
    for (let attr; (attr = attrs.exec(tag[0]));) {
      const key = attr[1].toLowerCase();
      const value = attr[2] ?? attr[3] ?? attr[4] ?? '';
      if (fields && !fields.has(key)) fields.set(key, decode(value));
      if (key === 'href') href ??= value;
      if (key === 'hidden' || key === 'inert' || (key === 'aria-hidden' && /^true$/i.test(value)) ||
          (key === 'style' && /(?:^|;)\s*(?:display\s*:\s*none|visibility\s*:\s*hidden)\b/i.test(value))) omit = true;
    }
    if (omit) {
      if (!voidElements.has(name)) { hidden = name; depth = 1; }
    } else {
      if (name === 'a' && href) onLink?.(decode(href));
      if (fields) onTag?.(name, fields);
    }
  }
  if (!hidden) chunks.push(html.slice(offset));
  return decode(chunks.join(' '));
}

export function readableText(body: string, format: 'html' | 'markdown', link?: (href: string) => void): string {
  // A Markdown destination such as </mcp> can look like an HTML closing tag.
  if (format === 'markdown') body = body.replace(/(\][(:][ \t]*)<(\/[^\s<>]+)>/g, '$1$2');
  let text = visibleText(body, link);
  if (format === 'markdown') {
    // Reference definitions are destinations, not part of the visible label.
    const references = new Map<string, string>();
    const key = (label: string) => label.trim().toLowerCase().replace(/\s+/g, ' ');
    text = text.replace(/^ {0,3}\[([^\[\]\r\n]+)\]:[ \t]*<?([^\s<>]+)>?[^\r\n]*/gm,
      (_, label, href) => {
        if (!references.has(key(label))) references.set(key(label), href);
        return '';
      });
    // Keep the label as text. A fetcher can discard the link destination.
    text = text.replace(/(!?)\[([^\[\]\r\n]*)\]\(\s*<?([^\s()<>]+)>?(?:\s+(?:"[^"]*"|'[^']*'))?\s*\)/g,
      (_, image, label, href) => {
        if (!image) link?.(href);
        return ' ' + label + ' ';
      });
    if (references.size) {
      text = text.replace(/(!?)\[([^\[\]\r\n]+)\](?:\[([^\[\]\r\n]*)\])?/g,
        (original, image, label, id) => {
          const href = references.get(key(id || label));
          if (!href) return original;
          if (!image) link?.(href);
          return ' ' + label + ' ';
        });
    }
  }

  return text;
}

/** Only classify evidence for the chosen remote. Never return page text or a URL. */
export function textPointer(body: string, format: 'html' | 'markdown', endpoint: URL, pageUrl = new URL('/', endpoint)):
  'url' | 'path' | 'link' | 'none' {
  let linked = false;
  const text = readableText(body, format, href => {
    if (!linked && URL.canParse(href, pageUrl)) linked = new URL(href, pageUrl).href === endpoint.href;
  });
  // Match whole tokens so that a path in someone else's URL or /mcp/docs
  // cannot be mistaken for an endpoint. A root path alone is ambiguous.
  const path = endpoint.pathname + endpoint.search + endpoint.hash;
  const tokens = /(?:^|[\s"'\x60*(<[{])((?:https?:\/\/|\/(?!\/))[^\s"'\x60*()<>{}]*)/gi;
  let relative = false;
  for (const [, token] of text.matchAll(tokens)) {
    for (const value of [token, token.replace(/[.,;!\]]$/, '')]) {
      if (value === endpoint.href) return 'url';
      if (path !== '/' && value === path && endpoint.origin === pageUrl.origin) relative = true;
    }
  }
  return relative ? 'path' : linked ? 'link' : 'none';
}



export function extractTextFromAdf(node: unknown): string {
  if (!node) return '';
  if (typeof node === 'string') return node;
  if (Array.isArray(node)) return node.map(extractTextFromAdf).join(' ');
  if (typeof node === 'object') {
    const rec = node as Record<string, unknown>;
    if (typeof rec.text === 'string') return rec.text;
    if (Array.isArray(rec.content)) return extractTextFromAdf(rec.content);
  }
  return '';
}

export function buildAdfDoc(lines: string[]): Record<string, unknown> {
  const paragraphs = lines.filter((line) => line.trim().length > 0);
  return {
    type: 'doc',
    version: 1,
    content: paragraphs.map((line) => ({
      type: 'paragraph',
      content: [{ type: 'text', text: line }],
    })),
  };
}

export function buildAdfComment(text: string): Record<string, unknown> {
  return {
    body: buildAdfDoc(text.split('\n')),
  };
}

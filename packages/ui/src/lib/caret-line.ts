// Which line on screen a textarea's caret is on, counting the lines a long paragraph wraps onto.
// A textarea doesn't report where its text wraps, so a hidden copy of it, with the same width and
// text styles, is laid out and the caret's place in it measured.

const copiedStyles = [
  'fontFamily',
  'fontSize',
  'fontStyle',
  'fontWeight',
  'fontVariant',
  'fontStretch',
  'fontKerning',
  'fontFeatureSettings',
  'letterSpacing',
  'wordSpacing',
  'lineHeight',
  'textTransform',
  'textIndent',
  'textAlign',
  'tabSize',
  'whiteSpace',
  'overflowWrap',
  'wordBreak',
  'hyphens',
  'direction',
] as const;

function layoutCopy(box: HTMLTextAreaElement) {
  const style = getComputedStyle(box);
  const copy = document.createElement('div');
  for (const name of copiedStyles) copy.style[name] = style[name];
  // clientWidth leaves out the border and a scrollbar, which is the width the text wraps in.
  const width = box.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight);
  Object.assign(copy.style, {
    position: 'absolute',
    top: '0',
    left: '-10000px',
    visibility: 'hidden',
    boxSizing: 'content-box',
    width: `${width}px`,
    padding: '0',
    border: '0',
  });
  return copy;
}

// The top of the line the caret would be on at `position`. The text after the caret stays in the
// copy, so a word the caret sits in wraps exactly as it does in the box. The zero-width space
// marks the end without making the last line any longer.
function caretTop(copy: HTMLElement, text: string, position: number) {
  const marker = document.createElement('span');
  marker.textContent = text.slice(position) || '\u200b';
  copy.replaceChildren(document.createTextNode(text.slice(0, position)), marker);
  return marker.getClientRects()[0]?.top ?? 0;
}

export function caretLine(box: HTMLTextAreaElement) {
  const text = box.value;
  const caret = box.selectionStart;
  const copy = layoutCopy(box);
  document.body.append(copy);
  try {
    const top = caretTop(copy, text, caret);
    // Lines are a whole line-height apart, so half a pixel only absorbs rounding.
    const sameLine = (other: number) => Math.abs(other - top) < 0.5;
    return {
      first: sameLine(caretTop(copy, text, 0)),
      last: sameLine(caretTop(copy, text, text.length)),
    };
  } finally {
    copy.remove();
  }
}

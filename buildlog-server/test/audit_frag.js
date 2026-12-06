// Shared by contrast.js and helpui.js: the in-page contrast audit.
const AUDIT = `(() => {
  const parse = c => {
    const m = String(c).match(/rgba?\\(([^)]+)\\)/);
    if (!m) return null;
    const p = m[1].split(',').map(s => parseFloat(s));
    return { r: p[0], g: p[1], b: p[2], a: p.length > 3 ? p[3] : 1 };
  };
  const over = (fg, bg) => ({            // src-over compositing
    r: fg.r * fg.a + bg.r * (1 - fg.a),
    g: fg.g * fg.a + bg.g * (1 - fg.a),
    b: fg.b * fg.a + bg.b * (1 - fg.a),
    a: 1,
  });
  const lum = c => {
    const f = v => { v /= 255; return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4); };
    return 0.2126 * f(c.r) + 0.7152 * f(c.g) + 0.0722 * f(c.b);
  };
  const ratio = (a, b) => { const l1 = lum(a), l2 = lum(b);
    return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05); };

  // The real backdrop: composite every ancestor fill down to the page.
  const backdrop = el => {
    const stack = [];
    let n = el;
    while (n && n !== document.documentElement) {
      const bg = parse(getComputedStyle(n).backgroundColor);
      if (bg && bg.a > 0) stack.push(bg);
      n = n.parentElement;
    }
    const html = parse(getComputedStyle(document.documentElement).backgroundColor);
    let base = (html && html.a === 1) ? html : { r: 255, g: 255, b: 255, a: 1 };
    for (let i = stack.length - 1; i >= 0; i--) base = over(stack[i], base);
    return base;
  };

  const path = el => {
    const bits = [];
    let n = el, d = 0;
    while (n && d < 4) {
      let s = n.tagName.toLowerCase();
      if (n.id) s += '#' + n.id;
      if (n.className && typeof n.className === 'string') {
        const c = n.className.trim().split(/\\s+/).filter(Boolean).slice(0, 3);
        if (c.length) s += '.' + c.join('.');
      }
      bits.unshift(s); n = n.parentElement; d++;
    }
    return bits.join(' > ');
  };

  const out = [];
  const seen = new Set();
  for (const el of document.querySelectorAll('body *')) {
    const cs = getComputedStyle(el);
    if (cs.display === 'none' || cs.visibility === 'hidden' || parseFloat(cs.opacity) === 0) continue;
    const r = el.getBoundingClientRect();
    if (r.width < 2 || r.height < 2) continue;
    // Only elements that actually paint their own text
    const own = [...el.childNodes].some(n => n.nodeType === 3 && n.textContent.trim().length);
    const ph = el.tagName === 'INPUT' && el.placeholder;
    if (!own && !ph) continue;

    const fg0 = parse(cs.color);
    if (!fg0) continue;
    const bg = backdrop(el);
    const fg = fg0.a < 1 ? over(fg0, bg) : fg0;
    const cr = ratio(fg, bg);

    const size = parseFloat(cs.fontSize);
    const bold = parseInt(cs.fontWeight, 10) >= 700;
    const large = size >= 24 || (bold && size >= 18.66);
    const need = large ? 3 : 4.5;
    if (cr >= need) continue;

    const key = cs.color + '|' + Math.round(bg.r) + ',' + Math.round(bg.g) + ',' + Math.round(bg.b) + '|' + (el.className || el.tagName);
    if (seen.has(key)) continue;
    seen.add(key);

    out.push({
      sel: path(el),
      text: (el.textContent || el.placeholder || '').trim().slice(0, 40),
      color: cs.color,
      bg: 'rgb(' + [bg.r, bg.g, bg.b].map(Math.round).join(', ') + ')',
      ratio: Math.round(cr * 100) / 100,
      need,
      size: Math.round(size * 10) / 10,
    });
  }
  return out.sort((a, b) => a.ratio - b.ratio);
})()`;
module.exports = { AUDIT };

/* ============================================================
   FORM Co. — TEXT RASTERIZER
   js/text.js
   ------------------------------------------------------------
   Renders a text op to a transparent canvas for the 3D preview,
   while the op itself keeps the SEMANTIC values (string, family,
   size, weight, colour, tracking). That split is what lets the
   production export emit a real <text> element instead of a
   picture of text — see js/vector.js.

   Canvas2D has no portable letter-spacing (ctx.letterSpacing is
   Chromium-only), so tracking is applied by drawing glyph by
   glyph and advancing manually. The same per-glyph advance maths
   is reused by the exporter to position SVG glyphs identically.
   ============================================================ */
const TextRender = (() => {
  const PAD = 0.28;    // padding as a fraction of font size — leaves room
                       // for descenders and script-face overshoot
  const MAX_W = 4096;  // clamp so a very long string can't allocate absurdly

  /* Per-glyph advances for a string at a given tracking. Returned
     in the same order as [...str], so the exporter can lay out SVG
     glyphs at exactly the positions the canvas used. */
  function measure(ctx, str, tracking) {
    const chars = [...str];
    const advances = chars.map((ch) => ctx.measureText(ch).width + tracking);
    // Trailing tracking is padding after the last glyph, not part of
    // the visible width.
    const width = advances.reduce((a, b) => a + b, 0) - (chars.length ? tracking : 0);
    return { chars, advances, width };
  }

  /* op: { text, font, size, weight, color, tracking, align }
     Returns { canvas, width, height, baselineY, chars, advances }
     or null when there is nothing to draw. */
  function render(op) {
    const text = (op.text || "").trim();
    if (!text) return null;

    const family = FontCatalog.get(op.font).stack;
    const size = op.size || 48;
    const weight = op.weight || 400;
    const tracking = (op.tracking || 0) * size * 0.01; // % of em → px

    const canvas = document.createElement("canvas");
    const ctx = canvas.getContext("2d");
    const fontSpec = `${weight} ${size}px ${family}`;

    // Measure on a throwaway context first: setting canvas.width
    // resets all context state, so measuring after sizing would be
    // undone anyway.
    ctx.font = fontSpec;
    const m = measure(ctx, text, tracking);

    const padPx = size * PAD;
    const width = Math.min(MAX_W, Math.ceil(m.width + padPx * 2));
    const height = Math.ceil(size * 1.42 + padPx);

    canvas.width = Math.max(1, width);
    canvas.height = Math.max(1, height);

    // Re-apply after the resize wiped state.
    ctx.font = fontSpec;
    ctx.textBaseline = "alphabetic";
    ctx.fillStyle = op.color || "#000000";

    const baselineY = Math.round(size * 1.06);
    let x = padPx;

    for (let i = 0; i < m.chars.length; i++) {
      ctx.fillText(m.chars[i], x, baselineY);
      x += m.advances[i];
    }

    return {
      canvas,
      width: canvas.width,
      height: canvas.height,
      baselineY,
      padPx,
      chars: m.chars,
      advances: m.advances,
      textWidth: m.width,
    };
  }

  /* The picker rows and the 3D surface must agree on what a font
     looks like, so both go through FontCatalog.ensureFont() before
     drawing. Returns the render once the face is genuinely ready. */
  async function renderWhenReady(op) {
    await FontCatalog.ensureFont(op.font, op.weight || 400);
    return render(op);
  }

  return { render, renderWhenReady, measure };
})();

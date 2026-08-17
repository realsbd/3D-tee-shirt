/* ============================================================
   FORM Co. — PRODUCTION VECTOR EXPORT
   js/vector.js
   ------------------------------------------------------------
   Turns the paint document into a print-ready SVG in real
   millimetres.

   The artwork is genuinely vector because the op list stores
   geometry, not pixels: a stroke is a polyline, so it exports as
   a <path>; a text op keeps its string and font, so it exports
   as a real <text> element a print shop can restyle or re-kern.
   Nothing here traces the canvas.

   Uploaded raster (PNG/JPG) is embedded as a base64 <image> at
   full resolution rather than auto-traced — tracing a photograph
   produces posterised garbage, and tracing a logo well is a
   different tool's job. Uploaded SVG is inlined as true vector.

   3D → 2D: the garment's cloth panels are recovered by finding
   edges that border exactly one triangle in UV space. A UV
   boundary is precisely where the 3D surface was slit open to be
   flattened, i.e. a seam — so chaining those edges traces the
   flat pattern pieces. The result is quality-gated (see
   extractPanels) and falls back to a plain print-area rectangle
   if the mesh does not cooperate, because a fragmented outline is
   worse than none for someone cutting cloth.
   ============================================================ */
const VectorExport = (() => {
  const NS = "http://www.w3.org/2000/svg";

  const esc = (s) =>
    String(s)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");

  const n = (v) => {
    // 3dp is ~1µm at garment scale; trims file size without visible loss.
    const r = Math.round(v * 1000) / 1000;
    return Object.is(r, -0) ? 0 : r;
  };

  /* ---------------- panel extraction ---------------- */

  /* Edges used by exactly one triangle in UV space. Vertices are
     quantised before hashing so that verts which are numerically
     coincident but stored separately (very common in glTF, where a
     position is duplicated per UV island) collapse to one key —
     otherwise every shared edge looks like two boundary edges and
     the whole mesh reads as boundary. */
  function boundaryEdges(geometry, epsilon) {
    const uv = geometry.attributes.uv;
    if (!uv) return null;

    const index = geometry.index;
    const triCount = index ? index.count / 3 : uv.count / 3;
    const at = (i) => (index ? index.getX(i) : i);
    const inv = 1 / epsilon;

    const keyOf = (v) =>
      Math.round(uv.getX(v) * inv) + "_" + Math.round(uv.getY(v) * inv);

    const counts = new Map();
    const coords = new Map();

    for (let t = 0; t < triCount; t++) {
      const a = at(t * 3), b = at(t * 3 + 1), c = at(t * 3 + 2);
      const ka = keyOf(a), kb = keyOf(b), kc = keyOf(c);
      if (!coords.has(ka)) coords.set(ka, [uv.getX(a), uv.getY(a)]);
      if (!coords.has(kb)) coords.set(kb, [uv.getX(b), uv.getY(b)]);
      if (!coords.has(kc)) coords.set(kc, [uv.getX(c), uv.getY(c)]);

      for (const [p, q] of [[ka, kb], [kb, kc], [kc, ka]]) {
        if (p === q) continue; // degenerate after quantisation
        const ek = p < q ? p + "|" + q : q + "|" + p;
        counts.set(ek, (counts.get(ek) || 0) + 1);
      }
    }

    const adjacency = new Map();
    let boundaryCount = 0;
    for (const [ek, count] of counts) {
      if (count !== 1) continue;
      boundaryCount++;
      const [p, q] = ek.split("|");
      if (!adjacency.has(p)) adjacency.set(p, []);
      if (!adjacency.has(q)) adjacency.set(q, []);
      adjacency.get(p).push(q);
      adjacency.get(q).push(p);
    }

    return { adjacency, coords, boundaryCount, totalEdges: counts.size };
  }

  /* Walk the boundary graph into closed loops. */
  function chainLoops(adjacency, coords) {
    const visited = new Set();
    const loops = [];

    for (const start of adjacency.keys()) {
      if (visited.has(start)) continue;
      // Only start a walk from a degree-2 node; junctions produce
      // ambiguous chains that tend to zig-zag between islands.
      if ((adjacency.get(start) || []).length !== 2) continue;

      const pts = [];
      let cur = start;
      let prev = null;
      let closed = false;

      while (cur && !visited.has(cur)) {
        visited.add(cur);
        pts.push(coords.get(cur));
        const nbrs = adjacency.get(cur) || [];
        let next = null;
        for (const cand of nbrs) {
          if (cand === prev) continue;
          if (cand === start && pts.length > 2) { closed = true; break; }
          if (!visited.has(cand)) { next = cand; break; }
        }
        if (closed) break;
        prev = cur;
        cur = next;
      }

      if (pts.length >= 8) loops.push({ pts, closed });
    }
    return loops;
  }

  /* Perpendicular-distance simplification (Douglas–Peucker), iterative
     so a 20k-point loop can't blow the call stack. */
  function simplify(points, tolerance) {
    if (points.length < 3) return points.slice();
    const keep = new Uint8Array(points.length);
    keep[0] = keep[points.length - 1] = 1;
    const stack = [[0, points.length - 1]];
    const tol2 = tolerance * tolerance;

    while (stack.length) {
      const [first, last] = stack.pop();
      if (last <= first + 1) continue;

      const [x1, y1] = points[first];
      const [x2, y2] = points[last];
      const dx = x2 - x1, dy = y2 - y1;
      const len2 = dx * dx + dy * dy;

      let maxDist = -1, maxIdx = -1;
      for (let i = first + 1; i < last; i++) {
        const [px, py] = points[i];
        let d2;
        if (len2 === 0) {
          d2 = (px - x1) ** 2 + (py - y1) ** 2;
        } else {
          let t = ((px - x1) * dx + (py - y1) * dy) / len2;
          t = t < 0 ? 0 : t > 1 ? 1 : t;
          d2 = (px - (x1 + t * dx)) ** 2 + (py - (y1 + t * dy)) ** 2;
        }
        if (d2 > maxDist) { maxDist = d2; maxIdx = i; }
      }

      if (maxDist > tol2 && maxIdx > 0) {
        keep[maxIdx] = 1;
        stack.push([first, maxIdx], [maxIdx, last]);
      }
    }

    const out = [];
    for (let i = 0; i < points.length; i++) if (keep[i]) out.push(points[i]);
    return out;
  }

  function polygonArea(pts) {
    let a = 0;
    for (let i = 0, j = pts.length - 1; i < pts.length; j = i++) {
      a += (pts[j][0] + pts[i][0]) * (pts[j][1] - pts[i][1]);
    }
    return Math.abs(a / 2);
  }

  /* Recover flat pattern pieces, quality-gated. Returns null when the
     mesh doesn't produce a usable pattern, so the caller can fall back
     to a print-area rectangle rather than shipping confetti to a
     cutting table. */
  function extractPanels(geometry) {
    if (!geometry || !geometry.attributes || !geometry.attributes.uv) return null;

    // Coarser quantisation welds more near-coincident verts. Too coarse
    // and real detail collapses, so try tight → loose and take the
    // first that yields a sane pattern.
    for (const epsilon of [1e-5, 1e-4, 1e-3]) {
      const graph = boundaryEdges(geometry, epsilon);
      if (!graph) continue;

      // If nearly every edge is "boundary", welding failed — the mesh
      // is fully split and the result would be noise.
      if (graph.boundaryCount > graph.totalEdges * 0.5) continue;

      const loops = chainLoops(graph.adjacency, graph.coords);
      if (!loops.length) continue;

      const panels = loops
        .map((l) => simplify(l.pts, 0.0012))
        .filter((p) => p.length >= 6 && polygonArea(p) > 0.0006)
        .sort((a, b) => polygonArea(b) - polygonArea(a))
        .slice(0, 24); // real garments have a handful of pieces

      if (!panels.length) continue;

      // Panels should cover a meaningful share of the UV square. A few
      // slivers means we found trim, not pattern pieces.
      const covered = panels.reduce((s, p) => s + polygonArea(p), 0);
      if (covered < 0.08) continue;

      return { panels, epsilon, covered };
    }
    return null;
  }

  /* ---------------- SVG assembly ---------------- */

  function strokeToPath(op, mm, res) {
    const parts = [];
    for (const path of op.paths) {
      if (!path.length) continue;
      if (path.length === 1) {
        // A dot: zero-length subpath + round cap renders as a circle.
        const [x, y] = path[0];
        parts.push(`M${n(x * mm)},${n(y * mm)}l0,0`);
      } else {
        let d = `M${n(path[0][0] * mm)},${n(path[0][1] * mm)}`;
        for (let i = 1; i < path.length; i++) {
          d += `L${n(path[i][0] * mm)},${n(path[i][1] * mm)}`;
        }
        parts.push(d);
      }
    }
    if (!parts.length) return "";

    // Same formula as PaintSurface._brushRadius (diameter = 2r),
    // expressed in mm. Uses the passed-in res rather than a literal so
    // the two stay in step if PAINT_RES ever changes.
    const widthMM = (op.size / 512) * res * mm;
    return (
      `<path d="${parts.join(" ")}" fill="none" stroke="${esc(op.color)}" ` +
      `stroke-width="${n(widthMM)}" stroke-linecap="round" stroke-linejoin="round" ` +
      `${op.opacity < 1 ? `stroke-opacity="${n(op.opacity)}" ` : ""}/>`
    );
  }

  /* Real <text>, positioned glyph by glyph so the SVG matches the
     canvas exactly even with tracking applied.

     flipV mirrors the art vertically for the same reason
     PaintSurface._drawPlaced does, and in the same order (mirror, then
     the op's own rotation): this page and the paint canvas are two
     renderings of ONE UV space, so a transform true in one must be
     true in the other. The cut-lines here are traced from UV boundary
     edges, so they inherit the island's handedness too — art without
     the matching mirror would print reversed relative to the cut-line.

     Strokes deliberately skip it: their polylines are recorded at the
     UV each dab was stamped at, so they are already in the island's
     frame and need no correction.

     The mirror is applied to the group, so it flips the glyph shapes
     as well as their placement — which is exactly what the canvas
     does, since there ctx.scale(1,-1) mirrors the whole rendered text
     image. Inner coordinates are therefore left untouched. */
  function textToSVG(op, mm, res, flipV) {
    const render = op._render;
    const w = res * op.scale;
    const scaleFactor = render ? w / render.width : 1;

    const cx = op.u * res * mm;
    const cy = op.v * res * mm;
    const sizeMM = op.size * scaleFactor * mm;

    const family = FontCatalog.get(op.font).stack.replace(/"/g, "'");

    // Local frame: origin at the op's centre, then shift to the text's
    // top-left so glyph advances read naturally.
    const halfW = render ? (render.textWidth * scaleFactor * mm) / 2 : 0;
    const baseline = render
      ? (render.baselineY - render.height / 2) * scaleFactor * mm
      : 0;

    // Same order as the canvas: translate → mirror → rotate. SVG
    // transform lists apply left to right, matching the sequence of
    // ctx calls in _drawPlaced, so the two stay in lockstep.
    const transform =
      `translate(${n(cx)},${n(cy)})` +
      (flipV ? ` scale(1,-1)` : "") +
      (op.rotation ? ` rotate(${n(op.rotation)})` : "");

    const attrs =
      `font-family="${esc(family)}" font-size="${n(sizeMM)}" ` +
      `font-weight="${op.weight || 400}" fill="${esc(op.color)}" ` +
      `xml:space="preserve"`;

    if (!render || !render.chars.length) {
      return (
        `<g transform="${transform}"><text x="${n(-halfW)}" y="${n(baseline)}" ` +
        `${attrs}>${esc(op.text)}</text></g>`
      );
    }

    // Per-glyph x positions mirror TextRender's manual advances. These
    // already encode tracking, so letter-spacing must NOT also be set —
    // an explicit x list plus letter-spacing double-applies it in
    // renderers that honour both.
    let x = -halfW;
    const xs = [];
    for (let i = 0; i < render.chars.length; i++) {
      xs.push(n(x));
      x += render.advances[i] * scaleFactor * mm;
    }

    return (
      `<g transform="${transform}">` +
      `<text x="${xs.join(" ")}" y="${n(baseline)}" ${attrs}>${esc(op.text)}</text>` +
      `</g>`
    );
  }

  function assetToSVG(op, asset, mm, res, flipV) {
    if (!asset) return "";
    const w = res * op.scale;
    const h = w * (asset.img.height / asset.img.width);
    const cx = op.u * res * mm;
    const cy = op.v * res * mm;
    const wMM = w * mm, hMM = h * mm;

    // Matches PaintSurface._drawPlaced — see the note on textToSVG.
    const transform =
      `translate(${n(cx)},${n(cy)})` +
      (flipV ? ` scale(1,-1)` : "") +
      (op.rotation ? ` rotate(${n(op.rotation)})` : "");

    // Uploaded SVG stays true vector — inline it rather than embedding
    // a rasterised copy.
    if (asset.type === "image/svg+xml" && asset.svgText) {
      const inner = asset.svgText
        .replace(/<\?xml[\s\S]*?\?>/gi, "")
        .replace(/<!DOCTYPE[\s\S]*?>/gi, "")
        .trim();
      const viewBox = /viewBox\s*=\s*["']([^"']+)["']/i.exec(inner);
      const vb = viewBox
        ? viewBox[1].trim().split(/[\s,]+/).map(Number)
        : [0, 0, asset.img.width, asset.img.height];
      const sx = wMM / (vb[2] || 1);
      const sy = hMM / (vb[3] || 1);
      const body = inner
        .replace(/^<svg[^>]*>/i, "")
        .replace(/<\/svg>\s*$/i, "");
      return (
        `<g transform="${transform}">` +
        `<g transform="translate(${n(-wMM / 2)},${n(-hMM / 2)}) scale(${n(sx)},${n(sy)}) ` +
        `translate(${n(-vb[0])},${n(-vb[1])})">${body}</g></g>`
      );
    }

    // Raster: embed at native resolution (no tracing — see header).
    let href = asset.img.src;
    if (!/^data:/.test(href)) {
      try {
        const c = document.createElement("canvas");
        c.width = asset.img.naturalWidth || asset.img.width;
        c.height = asset.img.naturalHeight || asset.img.height;
        c.getContext("2d").drawImage(asset.img, 0, 0);
        href = c.toDataURL("image/png");
      } catch (err) {
        console.warn("[Studio] could not inline asset:", asset.name, err);
        return "";
      }
    }

    return (
      `<g transform="${transform}">` +
      `<image href="${href}" x="${n(-wMM / 2)}" y="${n(-hMM / 2)}" ` +
      `width="${n(wMM)}" height="${n(hMM)}" ` +
      `preserveAspectRatio="none"/></g>`
    );
  }

  function buildSVG({ garment, spec, ops, assets, baseColor, res, geometry }) {
    const sizeMM = spec.mmPerUV;      // full UV square edge, in mm
    const mm = sizeMM / res;          // texture px → mm

    const panelData = extractPanels(
      geometry || (typeof paintTarget !== "undefined" && paintTarget
        ? paintTarget.geometry
        : null)
    );

    const artwork = [];
    const flipV = spec.uvFlipV || false;

    /* Two different jobs, deliberately kept apart.

       artBounds is ONE box per placed op, used to draw registration
       marks — so it must be per-op and reasonably tight.

       content is a single running union of everything drawn, used to
       crop the page. Strokes feed only this one: a stroke contributes
       hundreds of points, and pushing each into artBounds would stamp
       a registration box on every dab. */
    const artBounds = [];
    let cx0 = Infinity, cy0 = Infinity, cx1 = -Infinity, cy1 = -Infinity;
    const growContent = (minX, minY, maxX, maxY) => {
      if (minX < cx0) cx0 = minX;
      if (minY < cy0) cy0 = minY;
      if (maxX > cx1) cx1 = maxX;
      if (maxY > cy1) cy1 = maxY;
    };

    const noteBounds = (op, aspect) => {
      const w = res * op.scale * mm;
      const h = w * (aspect || 1);
      /* Exact axis-aligned extent of the rotated rectangle. The paint
         engine uses a hypot() diagonal for its dirty rects, which is
         safe to over-cover but far too loose here — it inflated a
         210×158mm decal to 262×262mm and reported art as off-panel
         that was sitting well inside it. */
      const t = ((op.rotation || 0) * Math.PI) / 180;
      const halfW = (w * Math.abs(Math.cos(t)) + h * Math.abs(Math.sin(t))) / 2;
      const halfH = (w * Math.abs(Math.sin(t)) + h * Math.abs(Math.cos(t))) / 2;
      const x = op.u * res * mm;
      const y = op.v * res * mm;
      const b = {
        minX: x - halfW, minY: y - halfH,
        maxX: x + halfW, maxY: y + halfH,
      };
      artBounds.push(b);
      growContent(b.minX, b.minY, b.maxX, b.maxY);
    };

    for (const op of ops) {
      if (op.kind === "stroke") {
        const p = strokeToPath(op, mm, res);
        if (p) artwork.push(p);
        // Polyline extent grown by half the nib, so the crop can't
        // clip a round cap.
        const half = ((op.size / 512) * res * mm) / 2;
        for (const path of op.paths || []) {
          for (const pt of path) {
            growContent(
              pt[0] * mm - half, pt[1] * mm - half,
              pt[0] * mm + half, pt[1] * mm + half
            );
          }
        }
      } else if (op.kind === "text") {
        artwork.push(textToSVG(op, mm, res, flipV));
        const r = op._render;
        noteBounds(op, r ? r.height / r.width : 0.5);
      } else if (op.kind === "asset") {
        const asset = assets.find((a) => a.id === op.assetId);
        artwork.push(assetToSVG(op, asset, mm, res, flipV));
        if (asset) noteBounds(op, asset.img.height / asset.img.width);
      }
    }

    // Cut lines if the pattern came out clean; otherwise the print area,
    // which is what the shop actually needs to register artwork.
    let panelLayer;
    if (panelData) {
      const paths = panelData.panels
        .map((pts) => {
          let d = `M${n(pts[0][0] * sizeMM)},${n(pts[0][1] * sizeMM)}`;
          for (let i = 1; i < pts.length; i++) {
            d += `L${n(pts[i][0] * sizeMM)},${n(pts[i][1] * sizeMM)}`;
          }
          return `<path d="${d}Z"/>`;
        })
        .join("");
      panelLayer =
        `<g id="cut-lines" fill="none" stroke="#FF00FF" stroke-width="0.5" ` +
        `stroke-dasharray="4 2">${paths}</g>`;
      // Cut-lines are drawn content, so the crop has to cover them or a
      // pattern outline gets sliced by the page edge.
      for (const pts of panelData.panels) {
        for (const p of pts) {
          growContent(p[0] * sizeMM, p[1] * sizeMM, p[0] * sizeMM, p[1] * sizeMM);
        }
      }
    } else {
      /* printArea covers the FRONT chest only, but the atlas holds
         every panel — placing text on the back puts it legitimately
         outside that rectangle. Emitting the front box alone would
         tell the shop that artwork is out of bounds when it is not.

         So the front area is drawn as the primary registration box,
         and any artwork landing outside it gets its own dashed box.
         That keeps the front reference a shop can trust while making
         back/sleeve placements visible rather than silently unmarked.

         Boxes come from the ops' own footprints, so this needs no
         per-garment back-panel coordinates — which are not measured
         and would be a guess. */
      const a = spec.printArea;
      const fx = (a.u - a.w / 2) * sizeMM;
      const fy = (a.v - a.h / 2) * sizeMM;
      const fw = a.w * sizeMM;
      const fh = a.h * sizeMM;

      const boxes = [
        `<rect x="${n(fx)}" y="${n(fy)}" width="${n(fw)}" height="${n(fh)}"/>`,
      ];
      /* Labels sit inside the mirrored print-view group, so each one is
         counter-mirrored about its own baseline to read normally. The
         box outlines need no such treatment — a rectangle is symmetric
         under this flip, which is exactly why the mirror is safe to
         apply to geometry wholesale but never to type.

         Conditional on flipV: without the outer mirror there is nothing
         to cancel, and an unconditional scale(1,-1) would be the very
         defect it exists to prevent. */
      const label = (x, y, s) =>
        flipV
          ? `<text transform="translate(${n(x)},${n(y)}) scale(1,-1)">${esc(s)}</text>`
          : `<text x="${n(x)}" y="${n(y)}">${esc(s)}</text>`;
      const labels = [label(fx, fy - 2, "front print area")];

      const pad = 8;
      for (const b of artBounds) {
        const inside =
          b.minX >= fx && b.maxX <= fx + fw && b.minY >= fy && b.maxY <= fy + fh;
        if (inside) continue;
        const x = b.minX - pad, y = b.minY - pad;
        const w = b.maxX - b.minX + pad * 2;
        const h = b.maxY - b.minY + pad * 2;
        boxes.push(`<rect x="${n(x)}" y="${n(y)}" width="${n(w)}" height="${n(h)}"/>`);
        labels.push(label(x, y - 2, "placement — verify panel"));
      }

      panelLayer =
        `<g id="print-area" fill="none" stroke="#FF00FF" stroke-width="0.5" ` +
        `stroke-dasharray="4 2">${boxes.join("")}` +
        `<g stroke="none" fill="#FF00FF" font-family="monospace" font-size="5" ` +
        `stroke-dasharray="none">${labels.join("")}</g></g>`;

      /* The registration boxes are drawn content too, and the front one
         is large — 210×238mm on the tee. A single small text op would
         otherwise crop to a window well inside it and the page would
         slice the box mid-edge, which reads as a cut-line and is worse
         than not drawing it at all.

         LABEL is the room a 5pt caption needs above its box: the
         baseline sits 2mm clear, and the glyphs rise from there. */
      const LABEL = 8;
      for (const b of artBounds) {
        growContent(b.minX - pad, b.minY - pad - LABEL, b.maxX + pad, b.maxY + pad);
      }
      growContent(fx, fy - LABEL, fx + fw, fy + fh);
    }

    /* Crop the page to the content instead of emitting the whole UV
       atlas. mmPerUV is the full atlas edge — 780mm here — but the
       artwork occupies a fraction of it, so a full-atlas page opens as
       a mostly-empty sheet 2949 CSS px wide (780mm at 96dpi). Every
       viewer then shows it at 1:1 and you land in a blank corner and
       have to zoom out to find the art.

       Cropping changes the page, NOT the scale: the viewBox is still
       in millimetres and width/height still carry mm units, so 46.8mm
       of type stays 46.8mm. The 100mm bar remains the ground truth.

       Everything is computed in unmirrored UV space, then flipped once
       to page space when flipV is set — same convention as print-view,
       so the crop and its contents cannot drift apart. */
    const MARGIN = 20;                 // mm of breathing room around art
    const hasContent = cx0 !== Infinity;
    let px0 = hasContent ? Math.max(0, cx0 - MARGIN) : 0;
    let px1 = hasContent ? Math.min(sizeMM, cx1 + MARGIN) : sizeMM;
    // v grows downward in UV space; mirroring maps [y0,y1] → [S-y1,S-y0].
    const uy0 = hasContent ? Math.max(0, cy0 - MARGIN) : 0;
    const uy1 = hasContent ? Math.min(sizeMM, cy1 + MARGIN) : sizeMM;
    let py0 = flipV ? sizeMM - uy1 : uy0;
    let py1 = flipV ? sizeMM - uy0 : uy1;

    /* The 100mm bar is the shop's only check that the file printed at
       the right scale, so the page must always be able to hold it. A
       single small text op crops to well under 100mm wide, which would
       run the bar off the sheet and lose exactly the guarantee it
       exists to provide. Grow the window around its own centre until it
       fits, clamped to the atlas. */
    const MIN_W = 130;                 // 10 lead-in + 100 bar + 20 trailing
    const MIN_H = 40;                  // bar, its label, and room to breathe
    const fit = (a, b, min) => {
      if (b - a >= min || min > sizeMM) return [a, b];
      const grow = (min - (b - a)) / 2;
      let lo = a - grow;
      let hi = b + grow;
      if (lo < 0) { hi -= lo; lo = 0; }
      if (hi > sizeMM) { lo -= hi - sizeMM; hi = sizeMM; }
      return [Math.max(0, lo), Math.min(sizeMM, hi)];
    };
    [px0, px1] = fit(px0, px1, MIN_W);
    [py0, py1] = fit(py0, py1, MIN_H);

    const pageW = Math.max(1, px1 - px0);
    const pageH = Math.max(1, py1 - py0);

    // The ruler sits just inside the cropped page, not the atlas.
    const barX = px0 + 10;
    const barY = py1 - 12;
    const ruler =
      `<g id="scale-reference" font-family="monospace" font-size="5" fill="#FF00FF">` +
      `<rect x="${n(barX)}" y="${n(barY)}" width="100" height="1.2" stroke="none"/>` +
      `<text x="${n(barX)}" y="${n(barY - 3)}">100 mm reference</text></g>`;

    const meta =
      `<metadata><![CDATA[${JSON.stringify({
        garment,
        baseColor,
        generated: new Date().toISOString(),
        // The sheet as exported, and the full UV atlas it was cropped
        // from. Reporting only the atlas edge here would contradict the
        // svg's own width/height now that the page is cropped.
        pageWidthMM: +pageW.toFixed(2),
        pageHeightMM: +pageH.toFixed(2),
        atlasMM: sizeMM,
        pageOriginMM: [+px0.toFixed(2), +py0.toFixed(2)],
        panelSource: panelData ? "uv-boundary" : "print-area-fallback",
        panelCount: panelData ? panelData.panels.length : 0,
        ops: ops.length,
      })}]]></metadata>`;

    /* UV space is the panel seen from the INSIDE when the island is
       v-flipped: the same mirror that makes art sit upright on the 3D
       garment leaves the flattened atlas reversed. Exporting it raw
       gives a shop a file whose text reads backwards.

       So the whole design space is mirrored back once here, converting
       inside-view to outside-view. Artwork and cut-lines go through the
       SAME transform, which is the point — they are then guaranteed to
       agree, and a mismatch between art and cut-line is the one error
       that cannot be recovered downstream.

       Each art element keeps its own local scale(1,-1) so this file
       still matches the paint canvas element for element; the page
       mirror cancels it, leaving glyphs and images upright on paper.

       The ruler stays OUTSIDE this group — it is page furniture and
       must read normally whichever way the pattern is facing. */
    const design = flipV
      ? `<g id="print-view" transform="translate(0,${n(sizeMM)}) scale(1,-1)">` +
        `<g id="artwork">${artwork.join("")}</g>` + panelLayer + `</g>`
      : `<g id="artwork">${artwork.join("")}</g>` + panelLayer;

    return (
      `<?xml version="1.0" encoding="UTF-8"?>\n` +
      `<svg xmlns="${NS}" xmlns:xlink="http://www.w3.org/1999/xlink" ` +
      /* The page is the cropped window; the coordinate system inside it
         is still full-atlas millimetres, which is what lets print-view
         keep mirroring about sizeMM and lets every element keep the
         coordinates it was computed at. Only the visible frame moves. */
      `width="${n(pageW)}mm" height="${n(pageH)}mm" ` +
      `viewBox="${n(px0)} ${n(py0)} ${n(pageW)} ${n(pageH)}" version="1.1">\n` +
      meta +
      `<title>${esc(spec.label)} — production artwork</title>\n` +
      design + "\n" + ruler + "\n</svg>\n"
    );
  }

  function download(svg, filename) {
    const blob = new Blob([svg], { type: "image/svg+xml;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    // Revoke on the next tick — same-tick revocation can cancel the
    // download in some browsers.
    setTimeout(() => URL.revokeObjectURL(url), 4000);
  }

  return { buildSVG, download, extractPanels, simplify };
})();

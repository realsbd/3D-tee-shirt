/* ============================================================
   FORM Co. — PAINT SURFACE
   js/paint.js
   ------------------------------------------------------------
   ONE texture per garment. The previous build called
   applyPaintMaterial() inside the hoodie's traverse(), which
   minted a fresh CanvasTexture for every one of its 14 meshes
   while only the last one was ever patched — the other 13 froze
   at whatever the canvas held the moment they were created. That
   is what read as "texture ghosting", and it also pinned roughly
   224 MB of GPU memory. A PaintSurface owns exactly one texture
   and hands the same instance to whichever mesh is paintable.

   LAYERS
     baseLayer   solid garment colour
     paintLayer  committed artwork (strokes, art, text)
     strokeLayer the in-progress stroke only
     preview     the uncommitted decal being dragged/scaled
     composite   base → paint → stroke → preview, alpha-over.
                 This is the texture, so material.color stays pure
                 white and never multiplies against the artwork.

   WHY A STROKE LAYER
     Stamping dabs straight onto paintLayer at globalAlpha < 1
     makes every overlap darker, so a 50%-opacity stroke comes out
     beaded with a dark rim. The live stroke is drawn at alpha 1
     into its own layer and composited ONCE at the target opacity
     when the stroke ends — uniform density, no overlap buildup.

   OPS ARE THE SOURCE OF TRUTH
     The canvas is a render of an op list, not the document itself.
     Undo pops an op and replays (the old code kept up to 12 full
     2048² snapshot canvases, ~200 MB), each garment keeps its own
     ops across swaps, and the production exporter reads the same
     list to emit real vectors instead of tracing pixels.
   ============================================================ */
const PAINT_RES = 2048;

class PaintSurface {
  constructor(renderer, baseColor, uvFlipV) {
    this.renderer = renderer;
    this.res = PAINT_RES;

    /* True when this garment's UV island runs with +v pointing UP the
       body (collar at high v) instead of down. Both current models do.

       Any image with an intrinsic top and bottom — a decal or a line of
       text — must therefore be mirrored vertically to sit upright on
       the cloth. "this" came out as "ƨidt" without it.

       This is NOT fixable with texture.flipY. flipY only decides how
       the canvas is uploaded, and we place art at the UV the raycast
       reports, so any flipY setting stays self-consistent and the art
       lands in the right SPOT either way. What is flipped is the
       direction +v travels across the 3D surface, which is baked into
       the mesh's UV attribute — geometry, not upload.

       It was briefly modelled as a 180° rotation. That is a different
       transform: a rotation reverses reading order AND inverts the
       glyphs, a vertical mirror inverts the glyphs while leaving the
       order intact. The rotation turned the vertical flip into a
       horizontal one rather than cancelling it.

       Strokes never need this. Each dab is stamped at the exact UV the
       pointer hit, so a stroke traces the cloth correctly no matter
       which way the axes run — which is why painting looked fine while
       every decal came out inverted. */
    this.uvFlipV = !!uvFlipV;

    this.baseLayer = this._makeCanvas();
    this.paintLayer = this._makeCanvas();
    this.strokeLayer = this._makeCanvas();
    this.previewLayer = this._makeCanvas();
    this.composite = this._makeCanvas();

    this.bctx = this.baseLayer.getContext("2d");
    this.pctx = this.paintLayer.getContext("2d");
    this.sctx = this.strokeLayer.getContext("2d");
    this.vctx = this.previewLayer.getContext("2d");
    this.cctx = this.composite.getContext("2d");

    this.ops = [];          // committed vector ops
    this.activeStroke = null;
    this.previewOp = null;
    this._previewBounds = null; // last-drawn preview footprint

    this.texture = new THREE.CanvasTexture(this.composite);
    this.texture.flipY = false;                 // glTF UV convention
    this.texture.encoding = THREE.sRGBEncoding;
    // copyTextureToTexture() uploads only the dirty rect and does not
    // rebuild the mip chain, so minified views would keep sampling
    // stale mips — the second half of the ghosting. No mips, nothing
    // to go stale. LinearFilter because the default minFilter is
    // LinearMipmapLinear, which is invalid without a mip chain and
    // renders black on some drivers.
    this.texture.generateMipmaps = false;
    this.texture.minFilter = THREE.LinearFilter;
    this.texture.magFilter = THREE.LinearFilter;
    this.texture.anisotropy = 1;

    this.dirty = false;
    this.dirtyFull = true;
    this._resetDirtyRect();

    this.setBaseColor(baseColor || "#FFFFFF");
  }

  _makeCanvas() {
    const c = document.createElement("canvas");
    c.width = c.height = PAINT_RES;
    return c;
  }

  // Empty rect is ±Infinity, so the first markRegionDirty() sets real
  // bounds. The old code reset to (0,0,RES,RES), which is a FULL rect —
  // every partial update silently uploaded the whole 16 MB texture.
  _resetDirtyRect() {
    this.minX = Infinity;
    this.minY = Infinity;
    this.maxX = -Infinity;
    this.maxY = -Infinity;
  }

  markFullDirty() {
    this.dirtyFull = true;
    this.dirty = true;
  }

  markRegionDirty(x0, y0, x1, y1) {
    this.dirty = true;
    if (this.dirtyFull) return;
    if (x0 < this.minX) this.minX = x0;
    if (y0 < this.minY) this.minY = y0;
    if (x1 > this.maxX) this.maxX = x1;
    if (y1 > this.maxY) this.maxY = y1;
  }

  /* ---------------- base colour ---------------- */

  setBaseColor(hex) {
    this.baseColor = hex;
    this.bctx.fillStyle = hex;
    this.bctx.fillRect(0, 0, this.res, this.res);
    this.markFullDirty();
  }

  /* ---------------- compositing ---------------- */

  _compositeRegion(x, y, w, h) {
    const c = this.cctx;
    c.clearRect(x, y, w, h);
    c.drawImage(this.baseLayer, x, y, w, h, x, y, w, h);
    c.drawImage(this.paintLayer, x, y, w, h, x, y, w, h);

    // The live stroke composites at its own opacity so the preview
    // matches exactly what commitStroke() will bake.
    if (this.activeStroke) {
      c.globalAlpha = this.activeStroke.opacity;
      c.drawImage(this.strokeLayer, x, y, w, h, x, y, w, h);
      c.globalAlpha = 1;
    }
    c.drawImage(this.previewLayer, x, y, w, h, x, y, w, h);
  }

  /* The dirty rect drives the CPU composite only; the upload is always
     whole-texture.

     This used to push just the changed region with
     renderer.copyTextureToTexture(). That is the faster call, but it
     writes into an already-allocated GPU texture through a path with
     several silent failure modes (nothing throws — the pixels simply
     never arrive), and it was the single point of failure for anything
     that ONLY ever marks a region: decal and text previews and their
     commits. Base colour and finished strokes both end in
     markFullDirty(), which is exactly why those kept working while
     text and uploaded art never appeared at all.

     Compositing stays incremental, so the expensive part — clearing
     and re-drawing four 2048² layers — is still confined to what
     actually changed. Only the upload is full-surface. */
  sync() {
    if (!this.dirty) return;

    if (this.dirtyFull) {
      this._compositeRegion(0, 0, this.res, this.res);
    } else {
      const x = Math.max(0, Math.floor(this.minX));
      const y = Math.max(0, Math.floor(this.minY));
      const w = Math.min(this.res, Math.ceil(this.maxX)) - x;
      const h = Math.min(this.res, Math.ceil(this.maxY)) - y;
      if (w > 0 && h > 0) this._compositeRegion(x, y, w, h);
    }

    this.texture.needsUpdate = true;

    this.dirtyFull = false;
    this._resetDirtyRect();
    this.dirty = false;
  }

  /* ---------------- strokes ---------------- */

  beginStroke(brush) {
    this.activeStroke = {
      kind: "stroke",
      color: brush.color,
      opacity: brush.opacity,
      size: brush.size,
      // Sub-paths: a seam break starts a new one so the stroke does
      // not connect across a UV discontinuity.
      paths: [[]],
    };
    this.sctx.clearRect(0, 0, this.res, this.res);
    this.sctx.lineCap = "round";
    this.sctx.lineJoin = "round";
    this.sctx.strokeStyle = brush.color;
    this.sctx.fillStyle = brush.color;
    this.sctx.globalAlpha = 1; // opacity is applied once, at composite
  }

  breakStroke() {
    if (!this.activeStroke) return;
    const paths = this.activeStroke.paths;
    if (paths[paths.length - 1].length) paths.push([]);
  }

  /* u,v in 0..1 UV space. */
  addStrokePoint(u, v) {
    if (!this.activeStroke) return;
    const paths = this.activeStroke.paths;
    const path = paths[paths.length - 1];
    const x = u * this.res;
    const y = v * this.res;
    path.push([x, y]);

    const r = this._brushRadius(this.activeStroke.size);
    const n = path.length;

    if (n === 1) {
      // A tap with no movement still needs a mark.
      this.sctx.beginPath();
      this.sctx.arc(x, y, r, 0, Math.PI * 2);
      this.sctx.fill();
      this._dirtyDot(x, y, r);
    } else {
      const [px, py] = path[n - 2];
      this.sctx.lineWidth = r * 2;
      this.sctx.beginPath();
      this.sctx.moveTo(px, py);
      this.sctx.lineTo(x, y);
      this.sctx.stroke();
      this.markRegionDirty(
        Math.min(px, x) - r - 2, Math.min(py, y) - r - 2,
        Math.max(px, x) + r + 2, Math.max(py, y) + r + 2
      );
    }
  }

  _brushRadius(size) {
    return (size / 512) * this.res * 0.5;
  }

  _dirtyDot(x, y, r) {
    this.markRegionDirty(x - r - 2, y - r - 2, x + r + 2, y + r + 2);
  }

  /* Bake the finished stroke into paintLayer in ONE composite at the
     target opacity — the whole reason overlaps don't darken. */
  commitStroke() {
    const s = this.activeStroke;
    if (!s) return;
    s.paths = s.paths.filter((p) => p.length > 0);

    if (s.paths.length) {
      this.pctx.globalAlpha = s.opacity;
      this.pctx.drawImage(this.strokeLayer, 0, 0);
      this.pctx.globalAlpha = 1;
      this.ops.push(s);
    }

    this.activeStroke = null;
    this.sctx.clearRect(0, 0, this.res, this.res);
    this.markFullDirty();
  }

  cancelStroke() {
    this.activeStroke = null;
    this.sctx.clearRect(0, 0, this.res, this.res);
    this.markFullDirty();
  }

  /* ---------------- decal / text preview ---------------- */

  /* Draw an uncommitted op into the preview layer. Keeping it out of
     paintLayer is what makes a placed decal still movable, scalable
     and rotatable instead of being fused into the pixels on contact.

     Only the union of the old and new footprints is marked dirty —
     dragging a decal would otherwise re-composite and re-upload the
     full 2048² surface every frame. */
  setPreview(op, image) {
    const prev = this._previewBounds;

    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    if (prev) {
      minX = prev.minX; minY = prev.minY;
      maxX = prev.maxX; maxY = prev.maxY;
    }

    if (op && image) {
      const b = this.boundsFor(op, image);
      if (b.minX < minX) minX = b.minX;
      if (b.minY < minY) minY = b.minY;
      if (b.maxX > maxX) maxX = b.maxX;
      if (b.maxY > maxY) maxY = b.maxY;
      this._previewBounds = b;
    } else {
      this._previewBounds = null;
    }

    this.previewOp = op || null;

    if (minX === Infinity) {
      // Nothing before, nothing now.
      this.previewOp = null;
      return;
    }

    const pad = 4;
    const x0 = Math.max(0, Math.floor(minX - pad));
    const y0 = Math.max(0, Math.floor(minY - pad));
    const x1 = Math.min(this.res, Math.ceil(maxX + pad));
    const y1 = Math.min(this.res, Math.ceil(maxY + pad));

    this.vctx.clearRect(x0, y0, x1 - x0, y1 - y0);
    if (op && image) this._drawPlaced(this.vctx, op, image);
    this.markRegionDirty(x0, y0, x1, y1);
  }

  clearPreview() {
    this.setPreview(null, null);
  }

  commitPreview(op, image) {
    if (!op || !image) return;
    this._drawPlaced(this.pctx, op, image);
    this.ops.push(op);

    // Mark the committed footprint directly rather than relying on the
    // preview's last bounds — a commit without a preceding setPreview
    // would otherwise leave the new art unuploaded.
    const b = this.boundsFor(op, image);
    this.markRegionDirty(b.minX - 4, b.minY - 4, b.maxX + 4, b.maxY + 4);
    this.clearPreview();
  }

  /* Shared geometry for decals and text. `scale` is the op's width as
     a fraction of the texture; height follows the image aspect.

     Order matters. The mirror is applied BEFORE the op's own rotation
     so that rotation still reads the way the user expects: mirroring
     first means the subsequent rotate() happens in the already-
     corrected frame, so dragging the Rotate slider to +10° tilts the
     art +10° as seen on the garment. Rotating first and mirroring
     after would negate it, and the slider would run backwards.

     Both transforms are about the placement centre, so position is
     unaffected — only orientation. */
  _drawPlaced(ctx, op, image) {
    const w = this.res * op.scale;
    const h = w * (image.height / image.width);
    const cx = op.u * this.res;
    const cy = op.v * this.res;

    ctx.save();
    ctx.translate(cx, cy);
    if (this.uvFlipV) ctx.scale(1, -1);
    if (op.rotation) ctx.rotate((op.rotation * Math.PI) / 180);
    ctx.globalAlpha = op.opacity == null ? 1 : op.opacity;
    ctx.drawImage(image, -w / 2, -h / 2, w, h);
    ctx.restore();
  }

  boundsFor(op, image) {
    const w = this.res * op.scale;
    const h = image ? w * (image.height / image.width) : w;
    const cx = op.u * this.res;
    const cy = op.v * this.res;
    const half = Math.hypot(w, h) / 2; // diagonal — rotation-proof
    return { minX: cx - half, minY: cy - half, maxX: cx + half, maxY: cy + half };
  }

  /* ---------------- history ---------------- */

  /* Replay is O(ops) rather than O(pixels), so undo costs a redraw
     instead of a 16 MB snapshot. */
  replay(resolveImage) {
    this.pctx.clearRect(0, 0, this.res, this.res);

    for (const op of this.ops) {
      if (op.kind === "stroke") {
        this.sctx.clearRect(0, 0, this.res, this.res);
        this.sctx.lineCap = "round";
        this.sctx.lineJoin = "round";
        this.sctx.strokeStyle = op.color;
        this.sctx.fillStyle = op.color;
        this.sctx.globalAlpha = 1;
        const r = this._brushRadius(op.size);

        for (const path of op.paths) {
          if (!path.length) continue;
          if (path.length === 1) {
            this.sctx.beginPath();
            this.sctx.arc(path[0][0], path[0][1], r, 0, Math.PI * 2);
            this.sctx.fill();
          } else {
            this.sctx.lineWidth = r * 2;
            this.sctx.beginPath();
            this.sctx.moveTo(path[0][0], path[0][1]);
            for (let i = 1; i < path.length; i++) {
              this.sctx.lineTo(path[i][0], path[i][1]);
            }
            this.sctx.stroke();
          }
        }
        this.pctx.globalAlpha = op.opacity;
        this.pctx.drawImage(this.strokeLayer, 0, 0);
        this.pctx.globalAlpha = 1;
      } else {
        const img = resolveImage ? resolveImage(op) : null;
        if (img) this._drawPlaced(this.pctx, op, img);
      }
    }

    this.sctx.clearRect(0, 0, this.res, this.res);
    this.markFullDirty();
  }

  undo(resolveImage) {
    if (!this.ops.length) return false;
    this.ops.pop();
    this.replay(resolveImage);
    return true;
  }

  clear() {
    this.ops.length = 0;
    this.activeStroke = null;
    this.pctx.clearRect(0, 0, this.res, this.res);
    this.sctx.clearRect(0, 0, this.res, this.res);
    this.clearPreview();
    this.markFullDirty();
  }

  hasArtwork() {
    return this.ops.length > 0;
  }

  dispose() {
    this.texture.dispose();
    // Zero the canvases so the backing stores can be reclaimed
    // promptly rather than waiting on GC of five 16 MB bitmaps.
    for (const c of [this.baseLayer, this.paintLayer, this.strokeLayer,
                     this.previewLayer, this.composite]) {
      c.width = c.height = 1;
    }
  }
}

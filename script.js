/* ============================================================
   FORM Co. — STUDIO BUILDER
   script.js
   ------------------------------------------------------------
   1. STATE       — single source of truth + tiny pub/sub
   2. SCENE       — Three.js r128 cinematic studio
   3. GARMENTS    — table-driven loading, ONE paint surface each
   4. INTERACTION — raycast painting / decal placement, seam-aware
   5. UI WIRING   — panel controls → state → scene
   ============================================================ */

/* ============================================================
   1. STATE
   ============================================================ */
const Studio = {
  state: {
    mode: "orbit", // orbit | paint | place
    garment: "tee",
    baseColor: "#FFFFFF",
    brush: { size: 24, opacity: 1, color: "#e11d48" },
    decal: { scale: 0.3, rotation: 0, activeAsset: null },
    text: {
      value: "",
      font: "Anton",
      size: 96,
      weight: 400,
      color: "#111111",
      tracking: 0,
      rotation: 0,
    },
    assets: [], // { id, name, img, type, svgText? }
    removeBg: true,
    exportFront: null,
    exportBack: null,
  },
  _subs: {},
  on(event, fn) {
    (this._subs[event] = this._subs[event] || []).push(fn);
  },
  emit(event, payload) {
    (this._subs[event] || []).forEach((fn) => fn(payload));
  },
};

/* ============================================================
   2. SCENE
   ============================================================ */
let scene, camera, renderer, controls;
let paintTarget = null;      // the ONE mesh that receives paint
let currentModelInstance = null;
let surface = null;          // active PaintSurface
const surfaces = {};         // garment key -> PaintSurface (designs persist)

const viewport = document.getElementById("viewport");

function initScene() {
  scene = new THREE.Scene();
  scene.background = new THREE.Color(0x070b14);
  scene.fog = new THREE.Fog(0x070b14);

  camera = new THREE.PerspectiveCamera(38, innerWidth / innerHeight, 0.1, 100);
  camera.position.set(0, 1.35, 4.2);

  renderer = new THREE.WebGLRenderer({ antialias: true });
  renderer.domElement.style.touchAction = "none";
  renderer.setPixelRatio(Math.min(devicePixelRatio, 2));
  renderer.setSize(innerWidth, innerHeight);
  renderer.toneMapping = THREE.ACESFilmicToneMapping;
  renderer.toneMappingExposure = 1.15;
  renderer.outputEncoding = THREE.sRGBEncoding;
  renderer.shadowMap.enabled = true;
  renderer.shadowMap.type = THREE.PCFSoftShadowMap;
  viewport.appendChild(renderer.domElement);

  controls = new THREE.OrbitControls(camera, renderer.domElement);
  controls.enableDamping = true;
  controls.dampingFactor = 0.06;
  controls.target.set(0, 1.15, 0);
  controls.minDistance = 2.2;
  controls.maxDistance = 8;
  controls.maxPolarAngle = Math.PI * 0.55;

  scene.add(new THREE.AmbientLight(0xffffff, 0.5));

  const key = new THREE.SpotLight(0xffe0b0, 1.6, 20, Math.PI / 5, 0.45, 1.2);
  key.position.set(2.5, 5.5, 3);
  key.castShadow = true;
  key.shadow.mapSize.set(1024, 1024);
  scene.add(key);

  const rim = new THREE.DirectionalLight(0x3b82f6, 1.2);
  rim.position.set(-3, 2.5, -3.5);
  scene.add(rim);

  const podium = new THREE.Mesh(
    new THREE.CylinderGeometry(1.25, 1.35, 0.18, 64),
    new THREE.MeshStandardMaterial({ color: 0x161412, roughness: 0.85, metalness: 0.1 })
  );
  podium.position.y = 0.09;
  podium.receiveShadow = true;
  scene.add(podium);

  const halo = new THREE.Mesh(
    new THREE.TorusGeometry(0.95, 0.02, 16, 96),
    new THREE.MeshBasicMaterial({ color: 0xffd9a0 })
  );
  halo.rotation.x = Math.PI / 2;
  halo.position.y = 2.55;
  scene.add(halo);

  const floor = new THREE.Mesh(
    new THREE.CircleGeometry(7, 64),
    new THREE.MeshStandardMaterial({ color: 0x0f0d0b, roughness: 1 })
  );
  floor.rotation.x = -Math.PI / 2;
  floor.receiveShadow = true;
  scene.add(floor);

  const pool = new THREE.PointLight(0xe8b06a, 0.65, 4, 2);
  pool.position.set(0, 0.35, 0);
  scene.add(pool);

  window.addEventListener("resize", onResize);
  animate();
}

function onResize() {
  camera.aspect = innerWidth / innerHeight;
  camera.updateProjectionMatrix();
  renderer.setSize(innerWidth, innerHeight);
}

function animate() {
  requestAnimationFrame(animate);
  controls.update();
  processPendingPaint();
  if (surface) surface.sync();
  renderer.render(scene, camera);
}

/* ============================================================
   3. GARMENTS

   Table-driven so both garments take the identical code path.
   The previous build had loadShirt() and loadHoodie() as separate
   functions and only loadShirt() ever set the raycast target, so
   after switching to the hoodie every ray still hit the tee —
   which scene.remove() had detached but never disposed, leaving
   it a perfectly valid (invisible) raycast target.

   `body` picks the ONE mesh that gets the paint texture. The
   hoodie's parts have heavily overlapping UVs (body 0.02–0.99,
   ribs 0.09–0.99, hood 0.46–0.59) so a shared atlas would bleed
   the chest print onto the hood no matter how carefully it was
   painted. Everything else is tinted with a plain material —
   including the 11 decorative `stitches` meshes, which all share
   one tiny UV strip (0.10,0.17 → 0.20,0.19) and used to smear a
   sliver of the paint canvas along every seam. That was the
   "outlines" artefact.

   mmPerUV maps texture space to millimetres for print output.
   PLACEHOLDER values for a standard adult M — confirm against
   real blanks before production.
   ============================================================ */
const GARMENTS = {
  tee: {
    url: "/streetwear_shirt.glb",
    draco: false,
    label: "Tee",
    body: (mesh) => mesh.name === "shirt",
    hide: () => false,
    mmPerUV: 700,
    // This model's UV island runs +v UP the body, so decals and text
    // are mirrored vertically to sit upright. Confirmed visually.
    uvFlipV: true,
    printArea: { u: 0.5, v: 0.42, w: 0.30, h: 0.34 },
  },
  hoodie: {
    url: "/hoodie-v1.glb",
    draco: true,
    label: "Hoodie",
    body: (mesh) => /Sweat_Rib_1X1_319gsm_hoodie/i.test(mesh.name),
    hide: (mesh) =>
      /flames/i.test(mesh.name) ||
      /flames/i.test((mesh.material && mesh.material.name) || ""),
    mmPerUV: 780,
    // Same handedness as the tee — confirmed visually: uploaded art
    // rendered inverted on the chest while this was off.
    uvFlipV: true,
    printArea: { u: 0.5, v: 0.45, w: 0.28, h: 0.30 },
  },
};

let dracoLoader = null; // one shared instance, not one per load
function getLoader(useDraco) {
  const loader = new THREE.GLTFLoader();
  if (useDraco) {
    if (!dracoLoader) {
      dracoLoader = new THREE.DRACOLoader();
      dracoLoader.setDecoderPath(
        "https://www.gstatic.com/draco/versioned/decoders/1.5.6/"
      );
    }
    loader.setDRACOLoader(dracoLoader);
  }
  return loader;
}

/* Actually free GPU memory. The old clearCurrentModel() only did
   scene.remove(), so every swap leaked geometries, materials and
   textures — and left the detached mesh raycastable. */
function clearCurrentModel() {
  if (!currentModelInstance) return;
  scene.remove(currentModelInstance);
  currentModelInstance.traverse((o) => {
    if (!o.isMesh) return;
    if (o.geometry) o.geometry.dispose();
    const mats = Array.isArray(o.material) ? o.material : [o.material];
    for (const m of mats) {
      if (!m) continue;
      // Never dispose the shared paint texture here — the surface owns it.
      for (const slot of ["map", "normalMap", "roughnessMap", "metalnessMap", "aoMap", "emissiveMap"]) {
        if (m[slot] && m[slot] !== (surface && surface.texture)) m[slot].dispose();
      }
      m.dispose();
    }
  });
  currentModelInstance = null;
  paintTarget = null;
}

let loadToken = 0; // guards against a slow load resolving after a newer one

function loadGarment(key) {
  const spec = GARMENTS[key];
  if (!spec) return;

  const myToken = ++loadToken;
  clearCurrentModel();
  setLoading(true);

  // Each garment keeps its own artwork across swaps.
  if (!surfaces[key]) {
    surfaces[key] = new PaintSurface(renderer, Studio.state.baseColor, spec.uvFlipV);
  }
  surface = surfaces[key];
  surface.setBaseColor(Studio.state.baseColor);

  getLoader(spec.draco).load(
    spec.url,
    (gltf) => {
      if (myToken !== loadToken) return; // superseded

      let body = null;
      const others = [];
      const originalMaterials = new Set();
      gltf.scene.traverse((child) => {
        if (!child.isMesh) return;
        if (child.material) originalMaterials.add(child.material);
        if (spec.hide(child)) {
          child.visible = false;
          return;
        }
        if (!body && spec.body(child)) body = child;
        else others.push(child);
      });

      if (!body) {
        console.warn("[Studio] no body mesh matched for", key, "— using largest");
        let best = null;
        gltf.scene.traverse((c) => {
          if (!c.isMesh || !c.visible) return;
          const n = c.geometry.attributes.position.count;
          if (!best || n > best.geometry.attributes.position.count) best = c;
        });
        body = best;
        const i = others.indexOf(best);
        if (i >= 0) others.splice(i, 1);
      }
      if (!body) {
        console.error("[Studio] GLB has no usable mesh:", spec.url);
        setLoading(false);
        return;
      }

      // The paintable body: the one and only paint texture.
      body.material = new THREE.MeshStandardMaterial({
        color: 0xffffff, // composite already holds final colour — never tint
        map: surface.texture,
        roughness: 0.92,
        metalness: 0.02,
      });
      body.castShadow = true;
      body.receiveShadow = true;
      paintTarget = body;

      // Everything else: flat tint, no paint map, so nothing bleeds.
      for (const m of others) {
        m.material = new THREE.MeshStandardMaterial({
          color: new THREE.Color(Studio.state.baseColor),
          roughness: 0.95,
          metalness: 0.02,
        });
        m.castShadow = true;
        m.receiveShadow = true;
      }
      accentMeshes = others;

      // The GLB's own materials (fabrics, stitching textures) are now
      // unreferenced — dispose them so this swap doesn't leak GPU
      // memory the way the old code did.
      for (const mat of originalMaterials) {
        if (mat.map) mat.map.dispose();
        mat.dispose();
      }

      // Centre, normalise height, seat on the podium.
      const box = new THREE.Box3().setFromObject(gltf.scene);
      const size = box.getSize(new THREE.Vector3());
      gltf.scene.scale.setScalar(1.7 / size.y);
      box.setFromObject(gltf.scene);
      const centre = box.getCenter(new THREE.Vector3());
      gltf.scene.position.y += 0.35 - box.min.y;
      gltf.scene.position.x -= centre.x;
      gltf.scene.position.z -= centre.z;

      scene.add(gltf.scene);
      currentModelInstance = gltf.scene;

      // Repaint this garment's saved ops onto its surface.
      surface.replay(resolveOpImage);
      setLoading(false);
      Studio.emit("garment:loaded", key);
      console.log("[Studio]", spec.url, "loaded — paint target:", body.name);
    },
    undefined,
    (err) => {
      if (myToken !== loadToken) return;
      console.error("[Studio] load failed:", spec.url, err && err.message);
      setLoading(false);
      buildFallback();
    }
  );
}

let accentMeshes = [];

/* Standalone blank so the project still runs if a GLB is missing. */
function buildFallback() {
  clearCurrentModel();
  const mesh = new THREE.Mesh(
    new THREE.CylinderGeometry(0.62, 0.72, 1.5, 64, 32, false),
    new THREE.MeshStandardMaterial({
      color: 0xffffff,
      map: surface.texture,
      roughness: 0.92,
    })
  );
  mesh.position.y = 1.15;
  mesh.castShadow = true;
  scene.add(mesh);
  currentModelInstance = mesh;
  paintTarget = mesh;
  accentMeshes = [];
}

function setLoading(on) {
  const el = document.getElementById("loadingBadge");
  if (el) el.hidden = !on;
}

/* ============================================================
   4. INTERACTION

   Raycast → UV, with a tap-vs-drag guard, seam-aware stroke
   breaking, screen-space sub-sampling and a self-tuning per-frame
   raycast budget. The seam logic and budget are carried over from
   the previous build — both were sound; they just now feed the
   stroke layer instead of stamping dabs straight onto the artwork.

   SEAM THRESHOLDS: a stitched seam is a sharp fold (big normal
   change over a short step), but an armpit crease is a GRADUAL
   bend spread over many triangles where each step's normal change
   is small. A loose angle threshold never trips on that, which is
   why slow strokes still bled across creases. 18° / 0.045 / 0.07
   catch both shapes.
   ============================================================ */
const raycaster = new THREE.Raycaster();
const pointer = new THREE.Vector2();

let painting = false;
let lastHit = null;
let lastClientPos = null;
let downPos = null;
let activePointerId = null;
let draggingDecal = false;
let pinchStartDist = null;
let pinchStartScale = null;
const activePointers = new Map();

const TAP_GUARD_PX = 8;
const SEAM_ANGLE_THRESHOLD = THREE.MathUtils.degToRad(18);
const SEAM_UV_JUMP = 0.045;
const SEAM_WORLD_DIST_MAX = 0.07;
const SCREEN_STEP_PX = 6;
const MAX_SUBDIVISIONS_PER_SEGMENT = 16;

const MIN_EVENTS_PER_FRAME = 3;
const MAX_EVENTS_PER_FRAME_CEILING = 24;
const TARGET_PAINT_MS = 4;
let dynamicEventBudget = 8;
let pendingPointerEvents = [];

/* iOS Safari can fire one stray pointer/click at exactly (0,0) when
   focus returns from the native photo-picker sheet. Filtering on the
   time window AND the exact coordinate — rather than ignoring all
   input for 300ms — keeps a real fast tap after picking working. */
const PHANTOM_EVENT_GUARD_MS = 300;
let phantomGuardUntil = 0;
function armPhantomEventGuard() {
  phantomGuardUntil = performance.now() + PHANTOM_EVENT_GUARD_MS;
}
function isPhantomZeroCoordEvent(e) {
  return performance.now() < phantomGuardUntil && e.clientX === 0 && e.clientY === 0;
}

function resetPointerState() {
  if (painting && surface) surface.cancelStroke();
  painting = false;
  lastHit = null;
  lastClientPos = null;
  activePointerId = null;
  downPos = null;
  draggingDecal = false;
  pinchStartDist = null;
  activePointers.clear();
  pendingPointerEvents.length = 0;
}

function hitFromEvent(e) {
  if (!paintTarget) return null;
  const rect = renderer.domElement.getBoundingClientRect();
  pointer.x = ((e.clientX - rect.left) / rect.width) * 2 - 1;
  pointer.y = -((e.clientY - rect.top) / rect.height) * 2 + 1;
  raycaster.setFromCamera(pointer, camera);
  const hit = raycaster.intersectObject(paintTarget, false)[0];
  if (!hit || !hit.uv || !hit.face) return null;
  const normal = hit.face.normal.clone().transformDirection(hit.object.matrixWorld).normalize();
  return { uv: hit.uv.clone(), point: hit.point.clone(), normal };
}

function queuePointerEvent(e) {
  if (activePointerId !== null && e.pointerId !== activePointerId) return;
  const coalesced =
    typeof e.getCoalescedEvents === "function" ? e.getCoalescedEvents() : null;
  if (coalesced && coalesced.length) {
    for (const c of coalesced) {
      pendingPointerEvents.push({ clientX: c.clientX, clientY: c.clientY });
    }
  } else {
    pendingPointerEvents.push({ clientX: e.clientX, clientY: e.clientY });
  }
}

/* Fill in screen-space points ~SCREEN_STEP_PX apart. A fast flick can
   otherwise put two raw samples on opposite sides of a seam with
   nothing between them; a slow stroke is already denser than the step
   size, so this costs nothing there. */
function subdivideScreenSegment(from, to) {
  if (!from) return [to];
  const dx = to.clientX - from.clientX;
  const dy = to.clientY - from.clientY;
  const dist = Math.hypot(dx, dy);
  if (dist <= SCREEN_STEP_PX) return [to];

  const steps = Math.min(MAX_SUBDIVISIONS_PER_SEGMENT, Math.ceil(dist / SCREEN_STEP_PX));
  const points = new Array(steps);
  for (let s = 1; s <= steps; s++) {
    const t = s / steps;
    points[s - 1] = { clientX: from.clientX + dx * t, clientY: from.clientY + dy * t };
  }
  return points;
}

function processRaycastSample(point) {
  const hit = hitFromEvent(point);
  if (!hit) {
    // Ray left the mesh — break so re-entry doesn't draw a chord
    // straight across the garment.
    if (lastHit) surface.breakStroke();
    lastHit = null;
    return;
  }

  if (lastHit) {
    const normalAngle = lastHit.normal.angleTo(hit.normal);
    const uvDist = Math.hypot(hit.uv.x - lastHit.uv.x, hit.uv.y - lastHit.uv.y);
    const worldDist = lastHit.point.distanceTo(hit.point);
    const crossedSeam =
      normalAngle > SEAM_ANGLE_THRESHOLD ||
      (uvDist > SEAM_UV_JUMP && worldDist < SEAM_WORLD_DIST_MAX);
    if (crossedSeam) surface.breakStroke();
  }

  surface.addStrokePoint(hit.uv.x, hit.uv.y);
  lastHit = hit;
}

function processPendingPaint() {
  if (pendingPointerEvents.length === 0) return;
  if (!painting || Studio.state.mode !== "paint" || !surface) {
    pendingPointerEvents.length = 0;
    return;
  }

  const frameStart = performance.now();
  let events = pendingPointerEvents;
  pendingPointerEvents = [];

  // Bound raw samples per frame — evenly spaced, always keeping the latest.
  if (events.length > dynamicEventBudget) {
    const sampled = [];
    const step = events.length / dynamicEventBudget;
    for (let i = 0; i < dynamicEventBudget - 1; i++) {
      sampled.push(events[Math.floor(i * step)]);
    }
    sampled.push(events[events.length - 1]);
    events = sampled;
  }

  for (const target of events) {
    for (const p of subdivideScreenSegment(lastClientPos, target)) {
      processRaycastSample(p);
    }
    lastClientPos = { clientX: target.clientX, clientY: target.clientY };
  }

  // Adapt next frame's budget — absorbs subdivision cost automatically.
  const elapsed = performance.now() - frameStart;
  if (elapsed > TARGET_PAINT_MS) {
    dynamicEventBudget = Math.max(MIN_EVENTS_PER_FRAME, Math.floor(dynamicEventBudget * 0.8));
  } else if (elapsed < TARGET_PAINT_MS * 0.5) {
    dynamicEventBudget = Math.min(MAX_EVENTS_PER_FRAME_CEILING, dynamicEventBudget + 1);
  }
}

/* ---------------- pending placement (decal or text) ---------------- */

let pendingOp = null;      // uncommitted { kind, u, v, scale, rotation, ... }
let pendingImage = null;   // its rendered bitmap

function resolveOpImage(op) {
  if (op.kind === "asset") {
    const a = Studio.state.assets.find((x) => x.id === op.assetId);
    return a ? a.img : null;
  }
  if (op.kind === "text") return op._img || null;
  return null;
}

function refreshPreview() {
  if (!surface) return;
  surface.setPreview(pendingOp, pendingImage);
}

function placeAt(u, v) {
  if (!surface) return;

  if (pendingOp) {
    pendingOp.u = u;
    pendingOp.v = v;
    refreshPreview();
    return;
  }

  const st = Studio.state;
  if (activeTool === "text") {
    const img = renderPendingText();
    if (!img) return;
    pendingOp = {
      kind: "text",
      u, v,
      scale: textScaleFromSize(img),
      rotation: st.text.rotation,
      text: st.text.value,
      font: st.text.font,
      size: st.text.size,
      weight: st.text.weight,
      color: st.text.color,
      tracking: st.text.tracking,
      _img: img.canvas,
      _render: img,
    };
    pendingImage = img.canvas;
  } else {
    const asset = st.assets.find((a) => a.id === st.decal.activeAsset);
    if (!asset) return;
    pendingOp = {
      kind: "asset",
      u, v,
      scale: st.decal.scale,
      rotation: st.decal.rotation,
      assetId: asset.id,
    };
    pendingImage = asset.img;
  }
  refreshPreview();
}

function commitPending() {
  if (!pendingOp || !surface) return;
  surface.commitPreview(pendingOp, pendingImage);
  pendingOp = null;
  pendingImage = null;
}

function cancelPending() {
  pendingOp = null;
  pendingImage = null;
  if (surface) surface.clearPreview();
}

function clampDecalScale(s) {
  return Math.min(3.0, Math.max(0.02, s));
}

/* ---------------- canvas events ---------------- */

function bindCanvasEvents() {
  const el = renderer.domElement;

  el.addEventListener("pointerdown", (e) => {
    if (isPhantomZeroCoordEvent(e)) return;

    // A second pointer is only a pinch partner if a REAL primary is
    // still tracked. Without the has() check a stale id left behind by
    // an interrupted gesture (the photo-picker sheet is the usual
    // culprit) masqueraded as finger #2 and swallowed the next tap.
    if (
      activePointerId !== null &&
      activePointers.has(activePointerId) &&
      e.pointerId !== activePointerId &&
      Studio.state.mode === "place" &&
      pendingOp
    ) {
      activePointers.set(e.pointerId, { clientX: e.clientX, clientY: e.clientY });
      const a = activePointers.get(activePointerId);
      const b = activePointers.get(e.pointerId);
      pinchStartDist = Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY);
      pinchStartScale = pendingOp.scale;
      draggingDecal = false;
      return;
    }

    if (activePointerId !== null) return;

    activePointers.clear();
    activePointers.set(e.pointerId, { clientX: e.clientX, clientY: e.clientY });

    if (Studio.state.mode !== "orbit") e.preventDefault();
    try {
      el.setPointerCapture(e.pointerId);
    } catch (err) {
      /* capture is best-effort; pointerup on window still cleans up */
    }
    activePointerId = e.pointerId;
    downPos = { x: e.clientX, y: e.clientY };

    if (Studio.state.mode === "paint") {
      const hit = hitFromEvent(e);
      if (!hit) return;
      painting = true;
      surface.beginStroke(Studio.state.brush);
      surface.addStrokePoint(hit.uv.x, hit.uv.y);
      lastHit = hit;
      lastClientPos = { clientX: e.clientX, clientY: e.clientY };
    } else if (Studio.state.mode === "place") {
      const hit = hitFromEvent(e);
      if (!hit) return;
      draggingDecal = true;
      placeAt(hit.uv.x, hit.uv.y);
    }
  });

  el.addEventListener(
    "pointermove",
    (e) => {
      if (isPhantomZeroCoordEvent(e)) return;
      if (activePointers.has(e.pointerId)) {
        activePointers.set(e.pointerId, { clientX: e.clientX, clientY: e.clientY });
      }

      if (activePointers.size === 2 && pinchStartDist && pendingOp) {
        const pts = [...activePointers.values()];
        const dist = Math.hypot(pts[0].clientX - pts[1].clientX, pts[0].clientY - pts[1].clientY);
        pendingOp.scale = clampDecalScale(pinchStartScale * (dist / pinchStartDist));
        refreshPreview();
        syncDecalScaleUI();
        return;
      }

      if (draggingDecal && Studio.state.mode === "place") {
        const hit = hitFromEvent(e);
        if (hit && pendingOp) {
          pendingOp.u = hit.uv.x;
          pendingOp.v = hit.uv.y;
          refreshPreview();
        }
        return;
      }

      queuePointerEvent(e);
    },
    { passive: true }
  );

  el.addEventListener(
    "wheel",
    (e) => {
      if (Studio.state.mode !== "place" || !pendingOp) return;
      e.preventDefault();
      pendingOp.scale = clampDecalScale(pendingOp.scale * Math.exp(-e.deltaY * 0.001));
      refreshPreview();
      syncDecalScaleUI();
    },
    { passive: false }
  );

  el.addEventListener("pointercancel", (e) => {
    activePointers.delete(e.pointerId);
    if (activePointers.size < 2) pinchStartDist = null;
    if (e.pointerId === activePointerId) {
      if (painting) surface.commitStroke();
      resetPointerState();
    }
  });

  window.addEventListener("blur", resetPointerState);
  document.addEventListener("visibilitychange", () => {
    if (document.hidden) resetPointerState();
  });

  window.addEventListener("pointerup", (e) => {
    activePointers.delete(e.pointerId);
    if (activePointers.size < 2) pinchStartDist = null;
    if (activePointerId !== null && e.pointerId !== activePointerId) return;

    const wasDraggingDecal = draggingDecal;
    const wasPainting = painting;

    painting = false;
    lastHit = null;
    lastClientPos = null;
    activePointerId = null;
    draggingDecal = false;
    pendingPointerEvents.length = 0;

    // Bake the stroke in one composite at its opacity.
    if (wasPainting && surface) surface.commitStroke();

    // Tap-to-place fallback: a short tap that never became a drag.
    if (!wasDraggingDecal && Studio.state.mode === "place" && downPos) {
      const hasCoords = typeof e.clientX === "number" && typeof e.clientY === "number";
      if (hasCoords) {
        const travel = Math.hypot(e.clientX - downPos.x, e.clientY - downPos.y);
        if (travel < TAP_GUARD_PX) {
          const hit = hitFromEvent(e);
          if (hit) placeAt(hit.uv.x, hit.uv.y);
        }
      }
    }
    downPos = null;
  });
}

/* ============================================================
   5. UI WIRING
   ============================================================ */
const $ = (sel) => document.querySelector(sel);
const $$ = (sel) => [...document.querySelectorAll(sel)];

let activeTool = "art"; // art | text — which one "place" places

function setMode(mode) {
  // Leaving place bakes whatever was floating, so it isn't lost.
  if (Studio.state.mode === "place" && mode !== "place" && pendingOp) {
    commitPending();
  }
  Studio.state.mode = mode;

  $$(".mode-btn").forEach((b) => b.classList.toggle("is-active", b.dataset.mode === mode));

  // Orbit is the neutral/default mode, so it shows EVERYTHING — hiding
  // both sections there left the panel looking empty on first load and
  // made the text and upload controls impossible to find. Paint and
  // Place each narrow the panel to the tools that mode actually uses.
  const graphics = $('section[data-section="graphics"]');
  const tools = $('section[data-section="tools"]');
  if (graphics) graphics.hidden = mode === "paint";
  if (tools) tools.hidden = mode === "place";

  controls.enabled = mode === "orbit";
  controls.enableRotate = mode === "orbit";

  // Lock button reflects mode — one source of truth. Previously a
  // separate `isLocked` flag (declared after first use) fought setMode.
  const lockBtn = $("#orbitLockBtn");
  const lockIcon = $("#orbitLockIcon");
  if (lockBtn && lockIcon) {
    const locked = mode !== "orbit";
    lockIcon.textContent = locked ? "🔒" : "🔓";
    lockBtn.title = locked ? "Unlock rotation" : "Lock rotation";
    lockBtn.classList.toggle("is-locked", locked);
  }

  const labels = { orbit: "Orbit", paint: "Paint", place: "Place" };
  $("#hudLabel").textContent = labels[mode] || mode;
  Studio.emit("mode:change", mode);
}

function syncRangeFill(input) {
  const pct = ((input.value - input.min) / (input.max - input.min)) * 100;
  input.style.setProperty("--fill", pct + "%");
}

function bindRange(id, outId, onChange, format) {
  const input = document.getElementById(id);
  const out = outId ? document.getElementById(outId) : null;
  if (!input) return null;
  const update = () => {
    if (out) out.textContent = format ? format(input.value) : input.value;
    syncRangeFill(input);
    onChange(+input.value);
  };
  input.addEventListener("input", update);
  syncRangeFill(input);
  if (out) out.textContent = format ? format(input.value) : input.value;
  return input;
}

function syncDecalScaleUI() {
  if (!pendingOp || pendingOp.kind !== "asset") return;
  Studio.state.decal.scale = pendingOp.scale;
  const pct = Math.round(pendingOp.scale * 100);

  const slider = $("#decalScale");
  const numInput = $("#decalScaleNum");

  if (slider) {
    slider.value = Math.min(300, pct);
    syncRangeFill(slider);
  }
  if (numInput) numInput.value = pct;

  // Highlight whichever preset is closest to current value
  $$(`.size-chip`).forEach((btn) => {
    const s = +btn.dataset.scale;
    btn.classList.toggle("is-active", Math.abs(s - pct) < 6);
  });
}

/* ---------------- text ---------------- */

/* Text size is authored in px against a nominal em grid, then
   expressed as a fraction of the texture so it scales with the
   garment rather than the canvas resolution. Takes an existing
   render when the caller already has one — this runs on every
   keystroke and re-rendering to measure would double the work. */
/* Studio.state.text keeps the string in `value` because it mirrors the
   input element, but TextRender — and the op the exporter reads — both
   expect `text`. Passing state straight in meant op.text was undefined,
   so render() returned null on its empty-string guard and no text ever
   reached the garment. Normalising in one place keeps the two shapes
   from drifting apart again. */
function textOpFromState() {
  const st = Studio.state.text;
  return {
    text: st.value,
    font: st.font,
    size: st.size,
    weight: st.weight,
    color: st.color,
    tracking: st.tracking,
    rotation: st.rotation,
  };
}

function textScaleFromSize(render) {
  const st = Studio.state.text;
  const r = render || TextRender.render(textOpFromState());
  if (!r) return 0.3;
  return Math.min(1.4, (r.width / 1400) * (st.size / 96) * 1.6);
}

function renderPendingText() {
  if (!Studio.state.text.value.trim()) return null;
  return TextRender.render(textOpFromState());
}

/* Re-render the live text op in place, preserving position/rotation.
   Font loading is async, so a fast typist can have several of these
   in flight at once; the token makes sure a slow earlier call can't
   land after — and overwrite — a newer one. */
let textRenderToken = 0;

/* Drop a new placement on the chest without waiting for a tap. Raycast
   slightly above viewport centre so it works for any model without
   hardcoding UVs. Returns false when the ray misses (garment still
   loading, or rotated away). */
function autoPlaceOnChest() {
  if (!paintTarget || !renderer) return false;
  const rect = renderer.domElement.getBoundingClientRect();
  const hit = hitFromEvent({
    clientX: rect.left + rect.width / 2,
    clientY: rect.top + rect.height * 0.42,
  });
  if (!hit) return false;
  placeAt(hit.uv.x, hit.uv.y);
  return true;
}

async function updateTextPreview() {
  const st = Studio.state.text;

  if (!st.value.trim()) {
    if (pendingOp && pendingOp.kind === "text") cancelPending();
    return;
  }

  const myToken = ++textRenderToken;
  await FontCatalog.ensureFont(st.font, st.weight);
  if (myToken !== textRenderToken) return; // superseded while loading

  const render = TextRender.render(textOpFromState());
  if (!render) return;

  if (pendingOp && pendingOp.kind === "text") {
    Object.assign(pendingOp, {
      text: st.value, font: st.font, size: st.size, weight: st.weight,
      color: st.color, tracking: st.tracking, rotation: st.rotation,
      scale: textScaleFromSize(render),
      _img: render.canvas, _render: render,
    });
    pendingImage = render.canvas;
    refreshPreview();
  } else {
    // Nothing placed yet — drop it on the chest. If an ASSET is pending,
    // bake it first: placeAt() treats any live pendingOp as "move me", so
    // without this the typed text would silently never be created and the
    // uploaded art would jump to the chest instead. Only became reachable
    // once uploads started auto-placing.
    if (pendingOp) commitPending();
    activeTool = "text";
    if (Studio.state.mode !== "place") setMode("place");
    autoPlaceOnChest();
  }
}

function buildFontPicker() {
  const list = $("#fontList");
  const btn = $("#fontPickerBtn");
  const label = $("#fontPickerLabel");
  const popover = $("#fontPopover");
  if (!list || !btn || !popover) return;

  // A native <select> can't render each option in its own face
  // cross-browser, which is the whole point of a font picker.
  for (const font of FontCatalog.FONTS) {
    const row = document.createElement("button");
    row.type = "button";
    row.className = "font-row";
    row.dataset.font = font.name;
    row.innerHTML =
      `<span class="font-row__name" style="font-family:${font.stack}">${font.name}</span>` +
      `<span class="font-row__cat">${font.cat}</span>`;
    row.addEventListener("click", () => {
      Studio.state.text.font = font.name;
      if (label) label.textContent = font.name;
      if (label) label.style.fontFamily = font.stack;
      $$(".font-row").forEach((r) => r.classList.toggle("is-active", r === row));
      closeFontPopover();
      // Bold is synthesised (and prints badly) on single-weight faces.
      const boldBtn = $("#textBold");
      if (boldBtn) {
        const can = FontCatalog.hasBold(font.name);
        boldBtn.disabled = !can;
        if (!can) {
          boldBtn.classList.remove("is-active");
          Studio.state.text.weight = 400;
        }
      }
      updateTextPreview();
    });
    list.appendChild(row);
  }

  // Lazy-load faces as rows scroll in — 30 webfonts up front is a
  // needless stall, and the rows are the only place they're needed.
  if ("IntersectionObserver" in window) {
    const io = new IntersectionObserver(
      (entries) => {
        for (const en of entries) {
          if (!en.isIntersecting) continue;
          FontCatalog.ensureFont(en.target.dataset.font);
          io.unobserve(en.target);
        }
      },
      { root: list, rootMargin: "120px" }
    );
    $$(".font-row").forEach((r) => io.observe(r));
  } else {
    FontCatalog.FONTS.forEach((f) => FontCatalog.ensureFont(f.name));
  }

  btn.addEventListener("click", (e) => {
    e.stopPropagation();
    popover.hidden ? openFontPopover() : closeFontPopover();
  });
  document.addEventListener("click", (e) => {
    if (!popover.hidden && !popover.contains(e.target) && e.target !== btn) closeFontPopover();
  });
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && !popover.hidden) closeFontPopover();
  });

  const initial = FontCatalog.get(Studio.state.text.font);
  if (label) {
    label.textContent = initial.name;
    label.style.fontFamily = initial.stack;
  }
}

function openFontPopover() {
  const p = $("#fontPopover");
  const b = $("#fontPickerBtn");
  if (!p) return;
  p.hidden = false;
  if (b) b.setAttribute("aria-expanded", "true");
  const active = $(".font-row.is-active");
  if (active) active.scrollIntoView({ block: "nearest" });
}

function closeFontPopover() {
  const p = $("#fontPopover");
  const b = $("#fontPickerBtn");
  if (!p) return;
  p.hidden = true;
  if (b) b.setAttribute("aria-expanded", "false");
}

/* ---------------- assets ---------------- */

/* Chroma-key a flat background out of raster art. Only worth running
   when the image has no real alpha of its own — see ingestAsset. */
function stripBackground(image, { tolerance = 30, feather = 12 } = {}) {
  const canvas = document.createElement("canvas");
  canvas.width = image.naturalWidth || image.width;
  canvas.height = image.naturalHeight || image.height;
  const ctx = canvas.getContext("2d", { willReadFrequently: true });
  ctx.drawImage(image, 0, 0);

  const { width, height } = canvas;
  const imageData = ctx.getImageData(0, 0, width, height);
  const data = imageData.data;

  const colorDist = (a, b) =>
    Math.sqrt((a[0] - b[0]) ** 2 + (a[1] - b[1]) ** 2 + (a[2] - b[2]) ** 2);

  // Corners + edge midpoints. A flattened checkerboard averages to two
  // close greys, so cluster rather than trusting one pixel.
  const pts = [
    [0, 0], [width - 1, 0], [0, height - 1], [width - 1, height - 1],
    [(width / 2) | 0, 0], [(width / 2) | 0, height - 1],
    [0, (height / 2) | 0], [width - 1, (height / 2) | 0],
  ];
  const samples = pts.map(([x, y]) => {
    const i = (y * width + x) * 4;
    return [data[i], data[i + 1], data[i + 2]];
  });

  const clusters = [];
  for (const s of samples) {
    const hit = clusters.find((c) => colorDist(c.color, s) < 40);
    if (hit) {
      hit.count++;
      hit.color = [
        hit.color[0] + (s[0] - hit.color[0]) / hit.count,
        hit.color[1] + (s[1] - hit.color[1]) / hit.count,
        hit.color[2] + (s[2] - hit.color[2]) / hit.count,
      ];
    } else {
      clusters.push({ color: s, count: 1 });
    }
  }
  // Seen at least twice — one stray corner pixel probably isn't the bg.
  const bg = clusters.filter((c) => c.count >= 2).map((c) => c.color);
  if (!bg.length) bg.push(samples[0]);

  for (let p = 0; p < data.length; p += 4) {
    const px = [data[p], data[p + 1], data[p + 2]];
    let nearest = Infinity;
    for (const c of bg) {
      const d = colorDist(c, px);
      if (d < nearest) nearest = d;
    }
    if (nearest < tolerance) data[p + 3] = 0;
    else if (nearest < tolerance + feather) {
      data[p + 3] = Math.round(data[p + 3] * ((nearest - tolerance) / feather));
    }
  }

  ctx.putImageData(imageData, 0, 0);
  return canvas;
}

/* True when a meaningful number of pixels are already transparent —
   in which case chroma-keying would only chew holes in real artwork. */
function hasRealAlpha(image) {
  const w = Math.min(160, image.naturalWidth || image.width);
  const h = Math.min(160, image.naturalHeight || image.height);
  const c = document.createElement("canvas");
  c.width = w;
  c.height = h;
  const ctx = c.getContext("2d", { willReadFrequently: true });
  ctx.drawImage(image, 0, 0, w, h);
  const d = ctx.getImageData(0, 0, w, h).data;
  let clear = 0;
  for (let i = 3; i < d.length; i += 4) if (d[i] < 250) clear++;
  return clear > d.length / 4 * 0.02;
}

function canvasToImage(canvas) {
  return new Promise((resolve, reject) => {
    const out = new Image();
    out.onload = () => resolve(out);
    out.onerror = reject;
    out.src = canvas.toDataURL("image/png");
  });
}

function readFileText(file) {
  return new Promise((resolve, reject) => {
    const fr = new FileReader();
    fr.onload = () => resolve(fr.result);
    fr.onerror = reject;
    fr.readAsText(file);
  });
}

async function ingestAsset(file) {
  if (!/image\/(png|svg\+xml|jpeg|webp)/.test(file.type)) {
    console.warn("[Studio] unsupported file type:", file.type);
    return;
  }

  // Keep the SVG source so the exporter can inline real vector
  // instead of embedding a rasterised copy of it.
  let svgText = null;
  if (file.type === "image/svg+xml") {
    try {
      svgText = await readFileText(file);
    } catch (err) {
      console.warn("[Studio] could not read SVG source:", err);
    }
  }

  const url = URL.createObjectURL(file);
  const img = new Image();

  img.onload = async () => {
    URL.revokeObjectURL(url);
    let finalImg = img;

    const isRaster = /image\/(png|jpeg|webp)/.test(file.type);
    if (isRaster && Studio.state.removeBg) {
      try {
        if (!hasRealAlpha(img)) {
          finalImg = await canvasToImage(stripBackground(img));
        }
      } catch (err) {
        console.warn("[Studio] background removal failed, using original:", err);
      }
    }

    const id = "asset_" + Date.now() + "_" + Math.random().toString(36).slice(2, 6);
    Studio.state.assets.push({
      id, name: file.name, img: finalImg, type: file.type, svgText,
    });
    Studio.state.decal.activeAsset = id;
    activeTool = "art";

    addAssetThumb(id, finalImg.src, file.name);
    setMode("place");
    // Show it immediately. Previously an upload only armed the asset and
    // waited for a tap on the garment, so it looked like nothing had
    // happened — the file was accepted, the thumbnail appeared, and the
    // shirt stayed blank. Any existing placement is baked first so this
    // never silently replaces it.
    if (pendingOp) commitPending();
    autoPlaceOnChest();
    Studio.emit("asset:upload", { id, name: file.name });
  };

  img.onerror = () => {
    URL.revokeObjectURL(url);
    console.error("[Studio] failed to decode image:", file.name);
  };
  img.src = url;
}

function addAssetThumb(id, src, name) {
  const strip = $("#assetStrip");
  if (!strip) return;

  const wrap = document.createElement("div");
  wrap.className = "asset-thumb-wrap";

  const thumb = document.createElement("button");
  thumb.type = "button";
  thumb.className = "asset-thumb is-active";
  thumb.style.backgroundImage = `url("${src}")`;
  thumb.title = name;
  thumb.addEventListener("click", () => {
    Studio.state.decal.activeAsset = id;
    activeTool = "art";
    $$(".asset-thumb").forEach((t) => t.classList.remove("is-active"));
    thumb.classList.add("is-active");
    if (Studio.state.mode !== "place") setMode("place");
    // Selecting a thumb should show that art, not just arm it.
    if (pendingOp) commitPending();
    autoPlaceOnChest();
  });

  const del = document.createElement("button");
  del.type = "button";
  del.className = "asset-del";
  del.title = "Remove " + name;
  del.setAttribute("aria-label", "Remove " + name);
  del.textContent = "×";
  del.addEventListener("click", (e) => {
    e.stopPropagation();
    const st = Studio.state;
    st.assets = st.assets.filter((a) => a.id !== id);

    // Drop any committed ops that referenced it, then repaint.
    if (surface) {
      surface.ops = surface.ops.filter((o) => o.assetId !== id);
      surface.replay(resolveOpImage);
    }
    if (pendingOp && pendingOp.assetId === id) cancelPending();
    if (st.decal.activeAsset === id) st.decal.activeAsset = st.assets.length ? st.assets[0].id : null;

    wrap.remove();
    if (!st.assets.length) $("#assetStrip").hidden = true;
  });

  $$(".asset-thumb").forEach((t) => t.classList.remove("is-active"));
  wrap.appendChild(thumb);
  wrap.appendChild(del);
  strip.appendChild(wrap);
  strip.hidden = false;
}

/* ---------------- panel ---------------- */

function bindUI() {
  const panel = $("#panel");

  // Keep panel gestures off the 3D canvas.
  ["pointerdown", "pointermove", "pointerup", "wheel", "touchstart", "touchmove"].forEach(
    (evt) => panel.addEventListener(evt, (e) => e.stopPropagation())
  );

  $$(".mode-btn").forEach((btn) =>
    btn.addEventListener("click", () => setMode(btn.dataset.mode))
  );

  // --- Garment ---
  $$("#garmentRow .chip").forEach((chip) =>
    chip.addEventListener("click", () => {
      if (Studio.state.garment === chip.dataset.garment) return;
      $$("#garmentRow .chip").forEach((c) => c.classList.remove("is-active"));
      chip.classList.add("is-active");
      Studio.state.garment = chip.dataset.garment;
      cancelPending();
      loadGarment(chip.dataset.garment);
      Studio.emit("garment:change", chip.dataset.garment);
    })
  );

  // --- Base colour ---
  const applyBase = (hex, el) => {
    Studio.state.baseColor = hex;
    if (surface) surface.setBaseColor(hex);
    for (const m of accentMeshes) {
      if (m.material && m.material.color) m.material.color.set(hex);
    }
    $$(".swatch").forEach((s) => s.classList.remove("is-active"));
    if (el) el.classList.add("is-active");
    Studio.emit("color:change", hex);
  };
  $$(".swatch[data-color]").forEach((sw) =>
    sw.addEventListener("click", () => applyBase(sw.dataset.color, sw))
  );
  const custom = $("#customColor");
  if (custom) {
    custom.addEventListener("input", (e) =>
      applyBase(e.target.value, e.target.closest(".swatch"))
    );
  }

  // --- Upload ---
  const dropzone = $("#dropzone");
  const assetInput = $("#assetInput");

  dropzone.addEventListener("click", () => {
    // Clear canvas pointer state BEFORE the native picker sheet takes
    // over — on iOS the interrupted touch otherwise never gets its
    // pointerup and poisons the next tap.
    resetPointerState();
    armPhantomEventGuard();
    assetInput.click();
  });
  dropzone.addEventListener("keydown", (e) => {
    if (e.key === "Enter" || e.key === " ") {
      e.preventDefault();
      resetPointerState();
      armPhantomEventGuard();
      assetInput.click();
    }
  });
  dropzone.addEventListener("dragover", (e) => {
    e.preventDefault();
    dropzone.classList.add("is-drag");
  });
  dropzone.addEventListener("dragleave", () => dropzone.classList.remove("is-drag"));
  dropzone.addEventListener("drop", (e) => {
    e.preventDefault();
    dropzone.classList.remove("is-drag");
    const f = e.dataTransfer.files[0];
    if (f) ingestAsset(f);
  });
  assetInput.addEventListener("change", () => {
    resetPointerState();
    armPhantomEventGuard();
    if (assetInput.files[0]) ingestAsset(assetInput.files[0]);
    assetInput.value = "";
    assetInput.blur();
  });

  const removeBg = $("#removeBg");
  if (removeBg) {
    removeBg.checked = Studio.state.removeBg;
    removeBg.addEventListener("change", () => {
      Studio.state.removeBg = removeBg.checked;
    });
  }

  // --- Decal transform (live on the pending op) ---
  // Helper that pushes a new scale value to state, slider, numeric input and preset highlight.
  // Only applies to the pendingOp when it is an artwork (asset) op — text size is set
  // through the text-size slider, not here. Before this fix, typing text after uploading
  // art left activeTool = "text" and a text pendingOp, so the resize controls silently
  // rescaled the floating text instead of the artwork the user was looking at.
  function applyDecalScale(pct) {
    const clamped = clampDecalScale(pct / 100);
    Studio.state.decal.scale = clamped;

    const slider   = $("#decalScale");
    const numInput = $("#decalScaleNum");
    const pctRound = Math.round(clamped * 100);

    if (slider) { slider.value = Math.min(300, pctRound); syncRangeFill(slider); }
    if (numInput) numInput.value = pctRound;

    $$(`.size-chip`).forEach((btn) => {
      btn.classList.toggle("is-active", Math.abs(+btn.dataset.scale - pctRound) < 6);
    });

    // Guard: only update a pending ASSET op, not a pending text op.
    if (pendingOp && pendingOp.kind === "asset") {
      pendingOp.scale = clamped;
      refreshPreview();
    }
  }

  // Slider
  const scaleSlider = $("#decalScale");
  if (scaleSlider) {
    scaleSlider.addEventListener("input", () => applyDecalScale(+scaleSlider.value));
    syncRangeFill(scaleSlider);
  }

  // Numeric input — apply on Enter or blur
  const scaleNum = $("#decalScaleNum");
  if (scaleNum) {
    const commitNum = () => {
      let v = parseInt(scaleNum.value, 10);
      if (isNaN(v)) v = 30;
      v = Math.min(300, Math.max(4, v));
      applyDecalScale(v);
    };
    scaleNum.addEventListener("change", commitNum);
    scaleNum.addEventListener("keydown", (e) => { if (e.key === "Enter") commitNum(); });
  }

  // Quick-size preset chips
  $$(`.size-chip`).forEach((btn) => {
    btn.addEventListener("click", () => applyDecalScale(+btn.dataset.scale));
  });


  bindRange("decalRotation", "decalRotationOut", (v) => {
    Studio.state.decal.rotation = v;
    Studio.state.text.rotation = v;
    if (pendingOp) {
      pendingOp.rotation = v;
      refreshPreview();
    }
  }, (v) => v + "°");

  // --- Text ---
  const textBtn = $("#textToolBtn");
  const textPanel = $("#textPanel");
  if (textBtn && textPanel) {
    textBtn.addEventListener("click", () => {
      // classList.toggle returns true when the class was ADDED, i.e.
      // when the panel just became collapsed.
      const collapsed = textPanel.classList.toggle("is-collapsed");
      textBtn.setAttribute("aria-expanded", String(!collapsed));
      textBtn.title = collapsed ? "Show text panel" : "Collapse text panel";
      if (!collapsed) {
        activeTool = "text";
        const input = $("#textInput");
        if (input) input.focus();
      }
    });
  }

  const textInput = $("#textInput");
  if (textInput) {
    textInput.addEventListener("input", () => {
      Studio.state.text.value = textInput.value;
      activeTool = "text";
      updateTextPreview();
    });
  }

  bindRange("textSize", "textSizeOut", (v) => {
    Studio.state.text.size = v;
    updateTextPreview();
  });

  bindRange("textTracking", "textTrackingOut", (v) => {
    Studio.state.text.tracking = v;
    updateTextPreview();
  }, (v) => v + "%");

  const textColor = $("#textColor");
  if (textColor) {
    textColor.addEventListener("input", () => {
      Studio.state.text.color = textColor.value;
      updateTextPreview();
    });
  }

  const boldBtn = $("#textBold");
  if (boldBtn) {
    boldBtn.addEventListener("click", () => {
      const on = boldBtn.classList.toggle("is-active");
      Studio.state.text.weight = on ? 700 : 400;
      updateTextPreview();
    });
  }

  const applyTextBtn = $("#applyTextBtn");
  if (applyTextBtn) {
    applyTextBtn.addEventListener("click", () => {
      commitPending();
      if (textInput) {
        textInput.value = "";
        Studio.state.text.value = "";
      }
    });
  }

  buildFontPicker();

  // --- Brush ---
  const brushDot = $("#brushDot");
  bindRange("brushSize", "brushSizeOut", (v) => {
    Studio.state.brush.size = v;
    if (brushDot) {
      brushDot.style.width = brushDot.style.height =
        Math.min(56, Math.max(6, v * 0.45)) + "px";
    }
  });
  bindRange("brushOpacity", "brushOpacityOut", (v) => {
    Studio.state.brush.opacity = v / 100;
    if (brushDot) brushDot.style.opacity = v / 100;
  }, (v) => v + "%");

  const brushColor = $("#brushColor");
  if (brushColor) {
    brushColor.value = Studio.state.brush.color;
    if (brushDot) brushDot.style.background = Studio.state.brush.color;
    brushColor.addEventListener("input", (e) => {
      Studio.state.brush.color = e.target.value;
      if (brushDot) brushDot.style.background = e.target.value;
    });
  }

  // --- Actions ---
  $("#undoBtn").addEventListener("click", () => {
    // A floating decal is the most recent thing — drop that first.
    if (pendingOp) {
      cancelPending();
      return;
    }
    if (surface) surface.undo(resolveOpImage);
  });

  $("#clearBtn").addEventListener("click", () => {
    cancelPending();
    if (surface) surface.clear();
  });

  // --- Panel collapse / mobile sheet ---
  const openPanel = () => {
    panel.classList.remove("is-collapsed");
    document.body.classList.add("sheet-open");
  };
  const closePanel = () => {
    panel.classList.add("is-collapsed");
    document.body.classList.remove("sheet-open");
  };
  $("#collapseBtn").addEventListener("click", closePanel);
  $("#sheetTab").addEventListener("click", openPanel);
  $("#panelGrip").addEventListener("click", closePanel);

  // --- Orbit lock ---
  const lockBtn = $("#orbitLockBtn");
  if (lockBtn) {
    lockBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      setMode(Studio.state.mode === "orbit" ? "paint" : "orbit");
    });
  }

  $("#previewExportBtn").addEventListener("click", openExportPreview);
  $("#exportBtn").addEventListener("click", openExportPreview);
  $("#exportModalCartBtn").addEventListener("click", confirmAndAddToCart);
  $("#exportModalClose").addEventListener("click", closeExportPreview);
  $("#exportModalCancelBtn").addEventListener("click", closeExportPreview);
  // Click outside the modal card to dismiss
  $("#exportModalBackdrop").addEventListener("click", (e) => {
    if (e.target === e.currentTarget) closeExportPreview();
  });
  // Escape key to dismiss
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && !$("#exportModalBackdrop").hidden) closeExportPreview();
  });

  $$('input[type="range"]').forEach(syncRangeFill);
}

/* ============================================================
   EXPORT PREVIEW MODAL
   ============================================================ */

const EXPORT_SNAP_W = 900;   // offscreen render resolution (px)
const EXPORT_SNAP_H = 1200;

/* Snapshot the current scene from a given camera position.
   We resize the renderer temporarily to get a portrait crop that
   frames the garment tightly, then restore everything. */
function snapshotFromAngle(camPos, targetPos) {
  return new Promise((resolve) => {
    // Save current camera & renderer state
    const prevPos = camera.position.clone();
    const prevTarget = controls.target.clone();
    const prevW = renderer.domElement.width;
    const prevH = renderer.domElement.height;
    const prevAspect = camera.aspect;
    const prevExposure = renderer.toneMappingExposure;

    // Point camera to the requested angle
    camera.position.copy(camPos);
    controls.target.copy(targetPos);
    controls.update();

    // Upsize to portrait crop for a clean print-quality snapshot
    renderer.setSize(EXPORT_SNAP_W, EXPORT_SNAP_H, false);
    camera.aspect = EXPORT_SNAP_W / EXPORT_SNAP_H;
    camera.updateProjectionMatrix();

    // Sync & render
    if (surface) surface.sync();
    renderer.toneMappingExposure = 1.3; // slightly brighter for 2D export
    renderer.render(scene, camera);

    const dataURL = renderer.domElement.toDataURL("image/png");

    // Restore
    renderer.setSize(prevW, prevH, false);
    camera.aspect = prevAspect;
    camera.updateProjectionMatrix();
    camera.position.copy(prevPos);
    controls.target.copy(prevTarget);
    controls.update();
    renderer.toneMappingExposure = prevExposure;

    // One more render to restore the live view
    renderer.render(scene, camera);

    resolve(dataURL);
  });
}

function downloadDataURL(dataURL, filename) {
  const a = document.createElement("a");
  a.href = dataURL;
  a.download = filename;
  a.click();
}

async function openExportPreview() {
  // Bake anything floating
  if (pendingOp) commitPending();
  if (surface) surface.sync();

  const backdrop = $("#exportModalBackdrop");
  const frontImg  = $("#frontImg");
  const backImg   = $("#backImg");
  const frontSpin = $("#frontSpinner");
  const backSpin  = $("#backSpinner");

  // Reset state
  frontImg.hidden = true;
  backImg.hidden  = true;
  frontSpin.hidden = false;
  backSpin.hidden  = false;
  frontImg.src = "";
  backImg.src  = "";
  Studio.state.exportFront = null;
  Studio.state.exportBack = null;

  // Ensure buttons are active and text is reset
  const cartBtn = $("#exportModalCartBtn");
  const cancelBtn = $("#exportModalCancelBtn");
  if (cartBtn) {
    cartBtn.disabled = false;
    cartBtn.textContent = "Confirm & Add To Cart";
  }
  if (cancelBtn) cancelBtn.disabled = false;

  // Show modal
  backdrop.hidden = false;

  // Camera positions — same distance as the orbit default, just flipped
  const frontCamPos   = new THREE.Vector3(0, 1.35, 4.2);
  const backCamPos    = new THREE.Vector3(0, 1.35, -4.2);
  const orbitTarget   = new THREE.Vector3(0, 1.15, 0);

  // Render front first, then back — sequential so only one resize happens at a time
  try {
    const frontURL = await snapshotFromAngle(frontCamPos, orbitTarget);
    frontSpin.hidden = true;
    frontImg.hidden  = false;
    frontImg.src     = frontURL;
    Studio.state.exportFront = frontURL;
  } catch (err) {
    console.error("[Studio] front snapshot failed:", err);
    frontSpin.hidden = true;
  }

  try {
    const backURL = await snapshotFromAngle(backCamPos, orbitTarget);
    backSpin.hidden = true;
    backImg.hidden  = false;
    backImg.src     = backURL;
    Studio.state.exportBack = backURL;
  } catch (err) {
    console.error("[Studio] back snapshot failed:", err);
    backSpin.hidden = true;
  }
}

function closeExportPreview() {
  $("#exportModalBackdrop").hidden = true;
  Studio.state.exportFront = null;
  Studio.state.exportBack = null;
}

/* ============================================================
   CONFIRM & ADD TO CART
   ============================================================ */

const CUSTOMIZER_RETURN_URL = "/";
const GARMENT_BASE_PRICES = { tee: 12.5, hoodie: 18.0 }; // BHD placeholders
const PRICE_PER_GRAPHIC = 2.0;

function calculatePrice(garment, opCount) {
  const base = GARMENT_BASE_PRICES[garment] ?? GARMENT_BASE_PRICES.tee;
  return +(base + opCount * PRICE_PER_GRAPHIC).toFixed(3);
}

async function confirmAndAddToCart() {
  if (pendingOp) commitPending();
  if (surface) surface.sync();

  const garment = Studio.state.garment;
  const spec = GARMENTS[garment] || GARMENTS.tee;
  const garmentLabel = spec.label.toLowerCase();

  // Render immediately before reading pixels. With
  // preserveDrawingBuffer:false the buffer is cleared after each
  // composite, so a toDataURL() in a click handler (as the old code
  // did) reliably returned a blank image.
  renderer.render(scene, camera);
  const thumbnail = renderer.domElement.toDataURL("image/jpeg", 0.72);

  let svg = "";
  try {
    svg = VectorExport.buildSVG({
      garment,
      spec,
      ops: surface ? surface.ops : [],
      assets: Studio.state.assets,
      baseColor: Studio.state.baseColor,
      res: PAINT_RES,
      geometry: paintTarget ? paintTarget.geometry : null,
    });
  } catch (err) {
    console.error("[Studio] SVG export failed:", err);
  }

  const decorCount = surface ? surface.ops.filter((o) => o.kind !== "stroke").length : 0;

  const cartItem = {
    id: `item_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
    title: `Custom ${spec.label}`,
    unitPrice: calculatePrice(garment, decorCount),
    quantity: 1,
    thumbnail,
    production: { format: "svg", svg },
    options: {
      garmentType: garment,
      baseColor: Studio.state.baseColor,
      graphics: Studio.state.assets.map((a) => a.name),
    },
  };

  let cart = [];
  try {
    cart = JSON.parse(localStorage.getItem("yb_cart_v1")) || [];
  } catch (e) {
    cart = [];
  }
  cart.push(cartItem);

  try {
    localStorage.setItem("yb_cart_v1", JSON.stringify(cart));
  } catch (err) {
    // Quota is ~5MB and the SVG can be large with embedded raster.
    // Keep the order rather than losing it: retry without the
    // production file, which the download below still delivers.
    console.warn("[Studio] cart too large, storing without production file:", err);
    cartItem.production = { format: "svg", svg: "", omitted: "quota" };
    try {
      localStorage.setItem("yb_cart_v1", JSON.stringify(cart));
    } catch (err2) {
      console.error("[Studio] could not persist cart:", err2);
    }
  }

  if (svg) VectorExport.download(svg, `production-${garment}-${Date.now()}.svg`);

  Studio.emit("cart:add", cartItem);
  window.location.href = CUSTOMIZER_RETURN_URL;
}

/* ============ BOOT ============ */
initScene();
bindCanvasEvents();
bindUI();
FontCatalog.preloadCommon();
setMode("orbit");
loadGarment(Studio.state.garment);

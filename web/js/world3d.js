// The 3D world: circuit, scenery, cars, effects and cameras (three.js).
// Simulation x/y map to three.js x/z; a heading h faces (cos h, 0, sin h).
import * as THREE from "../vendor/three.module.min.js";
import { RAY_ANGLES, MAX_STEER, V_MAX } from "./sim.js";

const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
const lerp = (a, b, t) => a + (b - a) * t;
const lerpAngle = (a, b, t) => a + ((((b - a) % (2 * Math.PI)) + 3 * Math.PI) % (2 * Math.PI) - Math.PI) * t;

// Seeded random so scenery is the same every visit to a circuit
function rng(seed) {
  let s = seed >>> 0 || 1;
  return () => {
    s ^= s << 13;
    s ^= s >>> 17;
    s ^= s << 5;
    return ((s >>> 0) % 100000) / 100000;
  };
}

function canvasTexture(w, h, paint, repeat = true) {
  const c = document.createElement("canvas");
  c.width = w;
  c.height = h;
  paint(c.getContext("2d"), w, h);
  const t = new THREE.CanvasTexture(c);
  t.colorSpace = THREE.SRGBColorSpace;
  if (repeat) t.wrapS = t.wrapT = THREE.RepeatWrapping;
  t.anisotropy = 8;
  return t;
}

function speckle(g, w, h, n, colors, size = 1) {
  const r = rng(w * 31 + h);
  for (let i = 0; i < n; i++) {
    g.fillStyle = colors[Math.floor(r() * colors.length)];
    g.fillRect(r() * w, r() * h, size, size);
  }
}

const TEX = {
  asphalt: () => canvasTexture(256, 512, (g, w, h) => {
    g.fillStyle = "#3b3e43";
    g.fillRect(0, 0, w, h);
    speckle(g, w, h, 9000, ["#45484e", "#33363a", "#4d5056", "#2c2f33"], 2);
    // Racing line rubber, slightly darker through the middle
    const grd = g.createLinearGradient(0, 0, w, 0);
    grd.addColorStop(0.25, "rgba(0,0,0,0)");
    grd.addColorStop(0.5, "rgba(0,0,0,.12)");
    grd.addColorStop(0.75, "rgba(0,0,0,0)");
    g.fillStyle = grd;
    g.fillRect(0, 0, w, h);
    g.fillStyle = "#eceff1";
    g.fillRect(5, 0, 6, h);
    g.fillRect(w - 11, 0, 6, h);
    g.fillRect(w / 2 - 2, 0, 4, h * 0.3);
  }),
  kerb: () => canvasTexture(32, 64, (g, w, h) => {
    g.fillStyle = "#d7262b";
    g.fillRect(0, 0, w, h / 2);
    g.fillStyle = "#f4f4f4";
    g.fillRect(0, h / 2, w, h / 2);
  }),
  sand: () => canvasTexture(128, 128, (g, w, h) => {
    g.fillStyle = "#cdb88f";
    g.fillRect(0, 0, w, h);
    speckle(g, w, h, 2500, ["#bfa97f", "#d8c49c", "#b49e74"], 2);
  }),
  grass: () => canvasTexture(256, 256, (g, w, h) => {
    g.fillStyle = "#4a8a3a";
    g.fillRect(0, 0, w, h);
    g.fillStyle = "#51933f";
    g.fillRect(0, 0, w / 2, h); // mowing stripes
    speckle(g, w, h, 7000, ["#3f7d33", "#5aa047", "#467f36", "#62a64d"], 2);
  }),
  checker: () => canvasTexture(128, 16, (g, w, h) => {
    for (let x = 0; x < 16; x++) for (let y = 0; y < 2; y++) {
      g.fillStyle = (x + y) % 2 ? "#111" : "#fafafa";
      g.fillRect(x * 8, y * 8, 8, 8);
    }
  }, false),
  banner: () => canvasTexture(1024, 128, (g, w, h) => {
    g.fillStyle = "#16181b";
    g.fillRect(0, 0, w, h);
    g.fillStyle = "#7a3cf0";
    g.fillRect(0, h - 14, w, 14);
    g.fillStyle = "#fff";
    g.font = "800 84px 'Saira Condensed', 'Arial Narrow', sans-serif";
    g.textAlign = "center";
    g.textBaseline = "middle";
    g.fillText("NeuroPilot Grand Prix", w / 2, h / 2 - 4);
  }, false),
  soft: () => canvasTexture(64, 64, (g, w, h) => {
    const grd = g.createRadialGradient(w / 2, h / 2, 0, w / 2, h / 2, w / 2);
    grd.addColorStop(0, "rgba(255,255,255,1)");
    grd.addColorStop(1, "rgba(255,255,255,0)");
    g.fillStyle = grd;
    g.fillRect(0, 0, w, h);
  }, false),
};

// A ribbon following the track between two lateral offsets, optionally only on some segments
function ribbon(track, latA, latB, y, vScale, keep = null) {
  const N = track.centerline.length;
  const pos = [];
  const uv = [];
  const idx = [];
  const at = (i, lat) => {
    const j = i % N;
    const p = track.centerline[j];
    const n = track.normals[j];
    return [p[0] + n[0] * lat, y, p[1] + n[1] * lat];
  };
  for (let i = 0; i <= N; i++) {
    const v = (i < N ? track.arcLengths[i] : track.totalLength) / vScale;
    pos.push(...at(i, latA), ...at(i, latB));
    uv.push(0, v, 1, v);
  }
  for (let i = 0; i < N; i++) {
    if (keep && !keep(i)) continue;
    const a = 2 * i;
    idx.push(a, a + 2, a + 1, a + 1, a + 2, a + 3);
  }
  const geo = new THREE.BufferGeometry();
  geo.setAttribute("position", new THREE.Float32BufferAttribute(pos, 3));
  geo.setAttribute("uv", new THREE.Float32BufferAttribute(uv, 2));
  geo.setIndex(idx);
  geo.computeVertexNormals();
  return geo;
}

function wall(track, lat, height) {
  const N = track.centerline.length;
  const pos = [];
  const idx = [];
  for (let i = 0; i <= N; i++) {
    const j = i % N;
    const p = track.centerline[j];
    const n = track.normals[j];
    const x = p[0] + n[0] * lat;
    const z = p[1] + n[1] * lat;
    pos.push(x, 0.15, z, x, height, z);
  }
  for (let i = 0; i < N; i++) {
    const a = 2 * i;
    idx.push(a, a + 2, a + 1, a + 1, a + 2, a + 3);
  }
  const geo = new THREE.BufferGeometry();
  geo.setAttribute("position", new THREE.Float32BufferAttribute(pos, 3));
  geo.setIndex(idx);
  geo.computeVertexNormals();
  return geo;
}

// ---- Cars ---------------------------------------------------------------

function makeCar(color) {
  const root = new THREE.Group();
  const chassis = new THREE.Group();
  root.add(chassis);
  const paint = new THREE.MeshPhysicalMaterial({ color, metalness: 0.35, roughness: 0.32, clearcoat: 1, clearcoatRoughness: 0.15 });
  const carbon = new THREE.MeshStandardMaterial({ color: 0x1a1c1f, metalness: 0.4, roughness: 0.55 });
  const white = new THREE.MeshStandardMaterial({ color: 0xf2f2f2, roughness: 0.4 });
  const add = (geo, mat, x, y, z, parent = chassis) => {
    const m = new THREE.Mesh(geo, mat);
    m.position.set(x, y, z);
    m.castShadow = true;
    m.receiveShadow = true;
    parent.add(m);
    return m;
  };

  // Tub: the tapered single-seater outline, extruded upward
  const shape = new THREE.Shape();
  const outline = [[2.1, 0], [1.4, 0.3], [0.2, 0.45], [-1.6, 0.5], [-1.95, 0.35], [-1.95, -0.35], [-1.6, -0.5], [0.2, -0.45], [1.4, -0.3]];
  outline.forEach(([x, y], i) => (i ? shape.lineTo(x, y) : shape.moveTo(x, y)));
  shape.closePath();
  const tub = new THREE.ExtrudeGeometry(shape, { depth: 0.38, bevelEnabled: true, bevelThickness: 0.08, bevelSize: 0.06, bevelSegments: 2 });
  tub.rotateX(-Math.PI / 2);
  add(tub, paint, 0, 0.18, 0);
  // Sidepods, engine cover and airbox
  add(new THREE.BoxGeometry(1.5, 0.34, 0.42), paint, -0.55, 0.42, 0.62);
  add(new THREE.BoxGeometry(1.5, 0.34, 0.42), paint, -0.55, 0.42, -0.62);
  const cover = add(new THREE.BoxGeometry(1.6, 0.36, 0.5), paint, -0.85, 0.7, 0);
  cover.scale.set(1, 1, 1);
  add(new THREE.BoxGeometry(0.5, 0.32, 0.32), carbon, -0.35, 0.95, 0);
  // White stripe along the nose
  add(new THREE.BoxGeometry(1.6, 0.02, 0.14), white, 1.0, 0.68, 0);
  // Cockpit, helmet and halo
  add(new THREE.BoxGeometry(0.75, 0.2, 0.46), carbon, 0.1, 0.62, 0);
  const helmet = add(new THREE.SphereGeometry(0.17, 16, 12), new THREE.MeshPhysicalMaterial({ color: 0xffffff, roughness: 0.2, clearcoat: 1 }), 0.05, 0.86, 0);
  add(new THREE.BoxGeometry(0.12, 0.06, 0.26), new THREE.MeshStandardMaterial({ color: 0x111111, metalness: 0.8, roughness: 0.1 }), 0.16, 0.88, 0, helmet.parent);
  const halo = add(new THREE.TorusGeometry(0.34, 0.035, 6, 16, Math.PI), carbon, 0.18, 0.78, 0);
  halo.rotation.set(Math.PI / 2, 0, Math.PI / 2);
  // Front wing with endplates
  add(new THREE.BoxGeometry(0.45, 0.06, 1.9), carbon, 1.95, 0.2, 0);
  add(new THREE.BoxGeometry(0.42, 0.05, 1.9), paint, 1.9, 0.3, 0);
  add(new THREE.BoxGeometry(0.5, 0.22, 0.04), carbon, 1.95, 0.27, 0.95);
  add(new THREE.BoxGeometry(0.5, 0.22, 0.04), carbon, 1.95, 0.27, -0.95);
  // Rear wing on pylons
  add(new THREE.BoxGeometry(0.42, 0.07, 1.6), paint, -2.0, 1.05, 0);
  add(new THREE.BoxGeometry(0.32, 0.05, 1.6), carbon, -1.98, 0.9, 0);
  add(new THREE.BoxGeometry(0.5, 0.65, 0.04), carbon, -2.0, 0.8, 0.8);
  add(new THREE.BoxGeometry(0.5, 0.65, 0.04), carbon, -2.0, 0.8, -0.8);
  add(new THREE.BoxGeometry(0.08, 0.5, 0.08), carbon, -1.85, 0.68, 0);
  // Rain light
  const rain = add(new THREE.BoxGeometry(0.04, 0.08, 0.16), new THREE.MeshStandardMaterial({ color: 0x330000, emissive: 0xff2020, emissiveIntensity: 0 }), -2.2, 0.5, 0);

  // Wheels: front ones sit in steering pivots
  const tyre = new THREE.MeshStandardMaterial({ color: 0x151515, roughness: 0.85 });
  const rim = new THREE.MeshStandardMaterial({ color: 0x9aa0a6, metalness: 0.8, roughness: 0.3 });
  const wheelGeo = new THREE.CylinderGeometry(0.34, 0.34, 0.36, 20);
  wheelGeo.rotateX(Math.PI / 2);
  const rimGeo = new THREE.CylinderGeometry(0.2, 0.2, 0.38, 12);
  rimGeo.rotateX(Math.PI / 2);
  const spokeGeo = new THREE.BoxGeometry(0.36, 0.05, 0.39);
  const wheels = [];
  const pivots = [];
  for (const [x, z, front] of [[1.35, 0.85, true], [1.35, -0.85, true], [-1.35, 0.88, false], [-1.35, -0.88, false]]) {
    const pivot = new THREE.Group();
    pivot.position.set(x, 0.34, z);
    root.add(pivot);
    const wheel = new THREE.Group();
    pivot.add(wheel);
    add(wheelGeo, tyre, 0, 0, 0, wheel);
    add(rimGeo, rim, 0, 0, 0, wheel);
    add(spokeGeo, rim, 0, 0, 0, wheel);
    wheels.push(wheel);
    if (front) pivots.push(pivot);
  }
  root.userData = { chassis, wheels, pivots, rain, roll: 0, pitch: 0, spin: 0, lastV: 0 };
  root.traverse((o) => { o.userData.carRoot = root; });
  return root;
}

// ---- World --------------------------------------------------------------

export class World {
  constructor(canvas) {
    this.canvas = canvas;
    this.renderer = new THREE.WebGLRenderer({ canvas, antialias: true, powerPreference: "high-performance" });
    this.renderer.setPixelRatio(Math.min(2, window.devicePixelRatio || 1));
    this.renderer.shadowMap.enabled = true;
    this.renderer.shadowMap.type = THREE.PCFSoftShadowMap;
    this.renderer.toneMapping = THREE.ACESFilmicToneMapping;
    this.renderer.toneMappingExposure = 1.05;
    this.renderer.outputColorSpace = THREE.SRGBColorSpace;
    this.camera = new THREE.PerspectiveCamera(62, 1, 0.5, 3000);
    this.raycaster = new THREE.Raycaster();
    this.cameraMode = "chase";
    this.camState = { pos: new THREE.Vector3(0, 40, 0), look: new THREE.Vector3(), fov: 62, tvIndex: -1 };
    this.textures = Object.fromEntries(Object.entries(TEX).map(([k, f]) => [k, f()]));
    this.labels = new Map();
    this.reduceMotion = matchMedia("(prefers-reduced-motion: reduce)").matches;
  }

  build(race, labelLayer) {
    const old = this.scene;
    if (old) old.traverse((o) => { o.geometry?.dispose?.(); });
    const scene = (this.scene = new THREE.Scene());
    const track = (this.track = race.track);
    this.race = race;
    const hw = track.halfWidth;
    const T = this.textures;

    // Sky dome with a horizon glow, fog to the same colour
    const horizon = new THREE.Color("#d9e6f2");
    const skyGeo = new THREE.SphereGeometry(2000, 32, 16);
    const top = new THREE.Color("#3f78c9");
    const colors = [];
    const p = skyGeo.attributes.position;
    for (let i = 0; i < p.count; i++) {
      const k = clamp(p.getY(i) / 2000, 0, 1) ** 0.6;
      const c = horizon.clone().lerp(top, k);
      colors.push(c.r, c.g, c.b);
    }
    skyGeo.setAttribute("color", new THREE.Float32BufferAttribute(colors, 3));
    scene.add(new THREE.Mesh(skyGeo, new THREE.MeshBasicMaterial({ vertexColors: true, side: THREE.BackSide, fog: false, depthWrite: false })));
    scene.fog = new THREE.Fog(horizon, 220, 1500);

    // Light: one warm afternoon sun
    scene.add(new THREE.HemisphereLight(0xcfe3ff, 0x4b6b35, 1.15));
    const sun = (this.sun = new THREE.DirectionalLight(0xfff1dc, 2.6));
    sun.castShadow = true;
    sun.shadow.mapSize.set(2048, 2048);
    Object.assign(sun.shadow.camera, { left: -70, right: 70, top: 70, bottom: -70, near: 1, far: 400 });
    sun.shadow.bias = -0.0004;
    sun.shadow.normalBias = 0.02;
    this.sunOffset = new THREE.Vector3(-120, 160, 80);
    scene.add(sun, sun.target);
    const sunDisc = new THREE.Sprite(new THREE.SpriteMaterial({ map: T.soft, color: 0xfff6dd, fog: false, depthWrite: false, transparent: true }));
    sunDisc.scale.set(260, 260, 1);
    sunDisc.position.copy(this.sunOffset).normalize().multiplyScalar(1800);
    this.sunDisc = sunDisc;
    scene.add(sunDisc);

    // Ground
    const grass = T.grass.clone();
    grass.needsUpdate = true;
    grass.repeat.set(300, 300);
    const ground = new THREE.Mesh(new THREE.PlaneGeometry(6000, 6000), new THREE.MeshStandardMaterial({ map: grass, roughness: 1, polygonOffset: true, polygonOffsetFactor: 4, polygonOffsetUnits: 8 }));
    ground.rotation.x = -Math.PI / 2;
    ground.receiveShadow = true;
    ground.name = "ground";
    scene.add(ground);
    this.ground = ground;

    // Run-off, road, kerbs, barriers
    const mk = (geo, mat) => {
      mat.side = THREE.DoubleSide;
      const m = new THREE.Mesh(geo, mat);
      m.receiveShadow = true;
      scene.add(m);
      return m;
    };
    mk(ribbon(track, -hw - 4.5, hw + 4.5, 0.02, 6), new THREE.MeshStandardMaterial({ map: T.sand, roughness: 1, polygonOffset: true, polygonOffsetFactor: 2, polygonOffsetUnits: 4 }));
    mk(ribbon(track, -hw, hw, 0.05, 10), new THREE.MeshStandardMaterial({ map: T.asphalt, roughness: 0.92 }));
    const N = track.centerline.length;
    const turn = (i) => (track.headings[(i + 3) % N] - track.headings[i] + 3 * Math.PI) % (2 * Math.PI) - Math.PI;
    const kerbMat = new THREE.MeshStandardMaterial({ map: T.kerb, roughness: 0.7 });
    mk(ribbon(track, -hw - 1.1, -hw, 0.07, 2, (i) => turn(i) > 0.012), kerbMat);
    mk(ribbon(track, hw, hw + 1.1, 0.07, 2, (i) => turn(i) < -0.012), kerbMat);
    const armco = new THREE.MeshStandardMaterial({ color: 0xc3c8ce, metalness: 0.7, roughness: 0.35, side: THREE.DoubleSide });
    for (const lat of [-hw - 7, hw + 7]) {
      const w = mk(wall(track, lat, 0.85), armco);
      w.castShadow = true;
    }

    // Start line, grid boxes and gantry with the start lights
    const [sx, sy] = track.centerline[0];
    const h0 = track.headings[0];
    const line = new THREE.Mesh(new THREE.PlaneGeometry(1.6, hw * 2), new THREE.MeshStandardMaterial({ map: T.checker, roughness: 0.8 }));
    line.rotation.set(-Math.PI / 2, 0, -h0);
    line.position.set(sx, 0.08, sy);
    scene.add(line);
    const boxMat = new THREE.MeshBasicMaterial({ color: 0xf0f0f0 });
    for (let slot = 0; slot < 4; slot++) {
      const [gx, gy, gh] = track.pointAt(track.totalLength - 8 - slot * 7 + 2.6, slot % 2 === 0 ? -2.5 : 2.5);
      const bar = new THREE.Mesh(new THREE.PlaneGeometry(0.25, 2.2), boxMat);
      bar.rotation.set(-Math.PI / 2, 0, -gh);
      bar.position.set(gx, 0.08, gy);
      scene.add(bar);
    }
    const gantry = new THREE.Group();
    gantry.position.set(sx, 0, sy);
    gantry.rotation.y = -h0;
    const steel = new THREE.MeshStandardMaterial({ color: 0x2b2e33, metalness: 0.6, roughness: 0.4 });
    for (const z of [-hw - 2, hw + 2]) {
      const leg = new THREE.Mesh(new THREE.BoxGeometry(0.6, 8, 0.6), steel);
      leg.position.set(0, 4, z);
      leg.castShadow = true;
      gantry.add(leg);
    }
    const beam = new THREE.Mesh(new THREE.BoxGeometry(1.2, 1.6, hw * 2 + 4.6), steel);
    beam.position.set(0, 7.6, 0);
    beam.castShadow = true;
    gantry.add(beam);
    for (const side of [1, -1]) {
      const banner = new THREE.Mesh(new THREE.PlaneGeometry(hw * 2 + 3, 1.4), new THREE.MeshBasicMaterial({ map: T.banner }));
      banner.position.set(side * 0.62, 7.6, 0);
      banner.rotation.y = side * Math.PI / 2;
      gantry.add(banner);
    }
    this.lightBulbs = [];
    for (let i = 0; i < 5; i++) {
      const bulb = new THREE.Mesh(new THREE.SphereGeometry(0.28, 12, 8), new THREE.MeshStandardMaterial({ color: 0x300000, emissive: 0xff1a1a, emissiveIntensity: 0 }));
      bulb.position.set(-0.65, 6.4, (i - 2) * 0.9);
      gantry.add(bulb);
      this.lightBulbs.push(bulb);
    }
    scene.add(gantry);

    // Grandstand with a crowd along the start straight
    const stand = new THREE.Group();
    const standMat = new THREE.MeshStandardMaterial({ color: 0x8d949c, roughness: 0.8 });
    const roofMat = new THREE.MeshStandardMaterial({ color: 0xf4f4f4, roughness: 0.6 });
    const crowdGeo = new THREE.BoxGeometry(0.45, 0.7, 0.45);
    const crowd = new THREE.InstancedMesh(crowdGeo, new THREE.MeshStandardMaterial({ roughness: 0.9 }), 900);
    const r0 = rng(track.centerline.length * 7);
    const palette = ["#e8453c", "#2c6be0", "#7a3cf0", "#f2c230", "#ffffff", "#1f9e74", "#ff8a1f", "#222222"].map((c) => new THREE.Color(c));
    let ci = 0;
    const dummy = new THREE.Object3D();
    for (let s = -48; s <= 48; s += 8) {
      const [cx, cy, ch] = track.pointAt(s, -hw - 15);
      const chunk = new THREE.Group();
      chunk.position.set(cx, 0, cy);
      chunk.rotation.y = -ch;
      for (let tier = 0; tier < 4; tier++) {
        const step = new THREE.Mesh(new THREE.BoxGeometry(8.2, 1.1 + tier * 1.1, 2), standMat);
        step.position.set(0, (1.1 + tier * 1.1) / 2, -tier * 2);
        step.castShadow = step.receiveShadow = true;
        chunk.add(step);
        for (let k = 0; k < 14 && ci < 900; k++) {
          if (r0() < 0.18) continue;
          dummy.position.set(-3.6 + k * 0.55, 1.1 + tier * 1.1 + 0.35, -tier * 2 + (r0() - 0.5) * 0.4);
          dummy.updateMatrix();
          chunk.updateMatrix();
          const m = new THREE.Matrix4().multiplyMatrices(chunk.matrix, dummy.matrix);
          crowd.setMatrixAt(ci, m);
          crowd.setColorAt(ci, palette[Math.floor(r0() * palette.length)]);
          ci++;
        }
      }
      const roof = new THREE.Mesh(new THREE.BoxGeometry(8.4, 0.25, 9), roofMat);
      roof.position.set(0, 7.4, -3);
      roof.castShadow = true;
      chunk.add(roof);
      for (const x of [-4, 4]) {
        const post = new THREE.Mesh(new THREE.BoxGeometry(0.25, 7.4, 0.25), steel);
        post.position.set(x, 3.7, -7);
        chunk.add(post);
      }
      stand.add(chunk);
    }
    crowd.count = ci;
    crowd.castShadow = true;
    scene.add(stand, crowd);

    // Trees: scattered outside the barriers, away from the grandstand
    const [x0, z0, x1, z1] = this.bounds();
    const treeR = rng(Math.round(track.totalLength * 13));
    const trunkGeo = new THREE.CylinderGeometry(0.25, 0.35, 2.2, 6);
    const crownGeo = new THREE.ConeGeometry(2.2, 6, 8);
    const roundGeo = new THREE.IcosahedronGeometry(2.4, 0);
    const trunks = new THREE.InstancedMesh(trunkGeo, new THREE.MeshStandardMaterial({ color: 0x5b4330, roughness: 1 }), 700);
    const pines = new THREE.InstancedMesh(crownGeo, new THREE.MeshStandardMaterial({ color: 0x2f6b34, roughness: 0.9, flatShading: true }), 400);
    const oaks = new THREE.InstancedMesh(roundGeo, new THREE.MeshStandardMaterial({ color: 0x4c8a3a, roughness: 0.9, flatShading: true }), 400);
    let nt = 0;
    let np = 0;
    let no = 0;
    for (let tries = 0; tries < 4000 && nt < 700; tries++) {
      const x = lerp(x0 - 120, x1 + 120, treeR());
      const z = lerp(z0 - 120, z1 + 120, treeR());
      const [, lat] = track.project(x, z);
      if (Math.abs(lat) < hw + 12) continue;
      if (Math.hypot(x - sx, z - sy) < 80) continue;
      const s = 0.7 + treeR() * 0.8;
      dummy.position.set(x, 1.1 * s, z);
      dummy.rotation.set(0, treeR() * 6, 0);
      dummy.scale.set(s, s, s);
      dummy.updateMatrix();
      trunks.setMatrixAt(nt++, dummy.matrix);
      const pine = treeR() < 0.5;
      dummy.position.y = (pine ? 4.8 : 4.2) * s;
      dummy.updateMatrix();
      if (pine && np < 400) pines.setMatrixAt(np++, dummy.matrix);
      else if (no < 400) oaks.setMatrixAt(no++, dummy.matrix);
    }
    trunks.count = nt;
    pines.count = np;
    oaks.count = no;
    for (const m of [trunks, pines, oaks]) {
      m.castShadow = true;
      scene.add(m);
    }

    // Hills on the horizon
    const hillMat = new THREE.MeshStandardMaterial({ color: 0x6f8aa0, roughness: 1, flatShading: true });
    const hr = rng(99);
    const cx0 = (x0 + x1) / 2;
    const cz0 = (z0 + z1) / 2;
    for (let i = 0; i < 46; i++) {
      const a = (i / 46) * Math.PI * 2 + hr() * 0.1;
      const d = 950 + hr() * 300;
      const hgt = 90 + hr() * 220;
      const hill = new THREE.Mesh(new THREE.ConeGeometry(180 + hr() * 160, hgt, 7), hillMat);
      hill.position.set(cx0 + Math.cos(a) * d, hgt / 2 - 5, cz0 + Math.sin(a) * d);
      scene.add(hill);
    }

    // Obstacles: stacks of tyres with a red-and-white wrap
    this.obstacleGroup = new THREE.Group();
    scene.add(this.obstacleGroup);
    this.obstacleCount = 0;
    this.syncObstacles();

    // Cars and name tags
    this.cars = new Map();
    labelLayer.replaceChildren();
    this.labels.clear();
    for (const r of race.racers) {
      const car = makeCar(r.color);
      car.userData.id = r.id;
      scene.add(car);
      this.cars.set(r.id, car);
      const tag = document.createElement("div");
      tag.className = "tag";
      tag.textContent = r.name;
      tag.style.setProperty("--c", r.color);
      labelLayer.append(tag);
      this.labels.set(r.id, tag);
    }

    // Focus overlays: sensor rays, A* line, target ring
    this.rays = new THREE.LineSegments(new THREE.BufferGeometry(), new THREE.LineBasicMaterial({ vertexColors: true, transparent: true, opacity: 0.9, fog: false }));
    this.rays.geometry.setAttribute("position", new THREE.Float32BufferAttribute(new Float32Array(7 * 6), 3));
    this.rays.geometry.setAttribute("color", new THREE.Float32BufferAttribute(new Float32Array(7 * 6), 3));
    this.rays.frustumCulled = false;
    scene.add(this.rays);
    this.planLine = new THREE.Line(new THREE.BufferGeometry(), new THREE.LineDashedMaterial({ color: 0xb48cff, dashSize: 0.9, gapSize: 0.6, fog: false }));
    this.planLine.frustumCulled = false;
    scene.add(this.planLine);
    this.target = new THREE.Mesh(new THREE.RingGeometry(0.5, 0.8, 24), new THREE.MeshBasicMaterial({ color: 0xb48cff, side: THREE.DoubleSide }));
    this.target.rotation.x = -Math.PI / 2;
    scene.add(this.target);

    // Effects: tyre smoke, sparks and skid marks
    this.smoke = [];
    for (let i = 0; i < 90; i++) {
      const sp = new THREE.Sprite(new THREE.SpriteMaterial({ map: T.soft, color: 0xdddddd, transparent: true, opacity: 0, depthWrite: false }));
      sp.visible = false;
      scene.add(sp);
      this.smoke.push({ sp, t: 99, vx: 0, vz: 0 });
    }
    this.sparks = [];
    for (let i = 0; i < 60; i++) {
      const sp = new THREE.Sprite(new THREE.SpriteMaterial({ map: T.soft, color: 0xffb347, transparent: true, opacity: 0, depthWrite: false, blending: THREE.AdditiveBlending }));
      sp.visible = false;
      scene.add(sp);
      this.sparks.push({ sp, t: 99, v: new THREE.Vector3() });
    }
    this.smokeI = 0;
    this.sparkI = 0;
    this.skids = new THREE.InstancedMesh(new THREE.PlaneGeometry(0.9, 0.28), new THREE.MeshBasicMaterial({ color: 0x111111, transparent: true, opacity: 0.45, depthWrite: false }), 1200);
    this.skids.count = 0;
    this.skidI = 0;
    this.skids.frustumCulled = false;
    scene.add(this.skids);

    this.setLights(0);
    this.camState.tvIndex = -1;
  }

  bounds() {
    const xs = this.track.centerline.map((p) => p[0]);
    const zs = this.track.centerline.map((p) => p[1]);
    return [Math.min(...xs), Math.min(...zs), Math.max(...xs), Math.max(...zs)];
  }

  syncObstacles() {
    const obs = this.race.obstacles;
    const tyreMat = new THREE.MeshStandardMaterial({ color: 0x1b1c1e, roughness: 0.9 });
    const red = new THREE.MeshStandardMaterial({ color: 0xd7262b, roughness: 0.6 });
    const white = new THREE.MeshStandardMaterial({ color: 0xf2f2f2, roughness: 0.6 });
    for (let i = this.obstacleCount; i < obs.length; i++) {
      const [x, z, r] = obs[i];
      const stack = new THREE.Group();
      stack.position.set(x, 0, z);
      for (let level = 0; level < 3; level++) {
        const ring = new THREE.Mesh(new THREE.TorusGeometry(r * 0.72, r * 0.28, 10, 20), tyreMat);
        ring.rotation.x = Math.PI / 2;
        ring.position.y = 0.3 + level * 0.5;
        ring.castShadow = ring.receiveShadow = true;
        stack.add(ring);
      }
      const wrap = new THREE.Mesh(new THREE.CylinderGeometry(r * 1.01, r * 1.01, 0.45, 20, 1, true), level0Stripe(red, white));
      wrap.position.y = 0.8;
      wrap.castShadow = true;
      stack.add(wrap);
      stack.userData.born = performance.now();
      this.obstacleGroup.add(stack);
    }
    this.obstacleCount = obs.length;
  }

  setLights(n) {
    this.lightBulbs?.forEach((b, i) => { b.material.emissiveIntensity = i < n ? 4 : 0; });
  }

  resize() {
    const w = this.canvas.clientWidth;
    const h = this.canvas.clientHeight;
    const c = this.renderer.domElement;
    if (c.width !== Math.round(w * this.renderer.getPixelRatio()) || c.height !== Math.round(h * this.renderer.getPixelRatio())) {
      this.renderer.setSize(w, h, false);
      this.camera.aspect = w / Math.max(1, h);
      this.camera.updateProjectionMatrix();
    }
  }

  // Draw one frame. pose(r) gives the interpolated {x, y, h, v, steer} for a racer.
  render(race, focusId, pose, dt, opts) {
    this.resize();
    const now = performance.now();
    const focus = race.racers.find((r) => r.id === focusId) || race.racers[0];
    if (this.obstacleCount !== race.obstacles.length) this.syncObstacles();
    // Dropped stacks fall in from above
    for (const st of this.obstacleGroup.children) {
      const k = clamp((now - st.userData.born) / 500, 0, 1);
      st.position.y = (1 - k * k) * 12;
    }

    for (const r of race.racers) {
      const car = this.cars.get(r.id);
      const p = pose(r);
      const u = car.userData;
      car.position.set(p.x, 0, p.y);
      car.rotation.y = -p.h;
      car.visible = !(r.respawn > 0 && Math.sin(now / 60) > 0.2);
      // Body pitch under braking and acceleration, roll in corners
      const accel = (p.v - u.lastV) / Math.max(dt, 1e-3);
      u.lastV = p.v;
      const latAcc = (p.v * p.v * Math.tan(p.steer)) / 2.5;
      u.pitch = lerp(u.pitch, clamp(-accel * 0.004, -0.05, 0.05), 0.1);
      u.roll = lerp(u.roll, clamp(-latAcc * 0.004, -0.06, 0.06), 0.1);
      u.chassis.rotation.set(u.roll, 0, u.pitch);
      u.spin -= (p.v * dt) / 0.34;
      for (const w of u.wheels) w.rotation.z = u.spin;
      for (const pv of u.pivots) pv.rotation.y = -p.steer;
      const braking = r.last && r.last.final.brake > 0.3;
      u.rain.material.emissiveIntensity = braking ? 3 : 0.4;
      if (r.last && r.last.final.brake > 0.55 && p.v > 8 && !r.respawn) this.emitSkid(car, p);
    }

    for (const ev of race.events.splice(0)) {
      if (ev.type === "crash") this.burst(ev.x, ev.y);
      if (ev.type === "drop") this.burst(ev.x, ev.y, 0xffffff);
    }
    this.updateEffects(dt);
    this.updateOverlays(focus, pose(focus), opts.sensors);
    this.updateCamera(focus, pose(focus), dt, opts);

    // Sun and its shadow box follow the action
    const tgt = this.camState.look;
    this.sun.position.copy(tgt).add(this.sunOffset);
    this.sun.target.position.copy(tgt);
    this.sunDisc.position.copy(this.camera.position).add(this.sunOffset.clone().normalize().multiplyScalar(1700));

    this.renderer.render(this.scene, this.camera);
    this.placeLabels(race, pose);
  }

  emitSkid(car, p) {
    const s = this.smoke[this.smokeI++ % this.smoke.length];
    const back = -1.4;
    s.sp.position.set(p.x + Math.cos(p.h) * back, 0.4, p.y + Math.sin(p.h) * back);
    s.t = 0;
    s.vx = (Math.random() - 0.5) * 1.5;
    s.vz = (Math.random() - 0.5) * 1.5;
    s.sp.visible = true;
    const m = new THREE.Matrix4();
    const q = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 1, 0), -p.h)
      .multiply(new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(1, 0, 0), -Math.PI / 2));
    const one = new THREE.Vector3(1, 1, 1);
    for (const side of [0.88, -0.88]) {
      const x = p.x + Math.cos(p.h) * -1.35 - Math.sin(p.h) * side;
      const z = p.y + Math.sin(p.h) * -1.35 + Math.cos(p.h) * side;
      m.compose(new THREE.Vector3(x, 0.09, z), q, one);
      this.skids.setMatrixAt(this.skidI % 1200, m);
      this.skidI++;
    }
    this.skids.count = Math.min(1200, this.skidI);
    this.skids.instanceMatrix.needsUpdate = true;
  }

  burst(x, z, color = 0xffb347) {
    for (let i = 0; i < 24; i++) {
      const s = this.sparks[this.sparkI++ % this.sparks.length];
      s.sp.material.color.set(color);
      s.sp.position.set(x, 0.8, z);
      s.v.set((Math.random() - 0.5) * 14, Math.random() * 8 + 2, (Math.random() - 0.5) * 14);
      s.t = 0;
      s.sp.visible = true;
    }
  }

  updateEffects(dt) {
    for (const s of this.smoke) {
      if (!s.sp.visible) continue;
      s.t += dt;
      const k = s.t / 1.6;
      if (k >= 1) { s.sp.visible = false; continue; }
      s.sp.position.x += s.vx * dt;
      s.sp.position.z += s.vz * dt;
      s.sp.position.y += dt * 0.8;
      const size = 1.2 + k * 4;
      s.sp.scale.set(size, size, 1);
      s.sp.material.opacity = 0.45 * (1 - k);
    }
    for (const s of this.sparks) {
      if (!s.sp.visible) continue;
      s.t += dt;
      if (s.t > 0.7) { s.sp.visible = false; continue; }
      s.v.y -= 20 * dt;
      s.sp.position.addScaledVector(s.v, dt);
      if (s.sp.position.y < 0.05) { s.sp.position.y = 0.05; s.v.y *= -0.3; }
      const size = 0.5 * (1 - s.t / 0.7) + 0.1;
      s.sp.scale.set(size, size, 1);
      s.sp.material.opacity = 1 - s.t / 0.7;
    }
  }

  updateOverlays(focus, p, show) {
    const l = focus.last;
    this.rays.visible = !!(show && l);
    this.planLine.visible = !!(show && l && l.plan);
    this.target.visible = this.planLine.visible;
    if (!l || !show) return;
    const pos = this.rays.geometry.attributes.position;
    const col = this.rays.geometry.attributes.color;
    l.s.rays.forEach((d, i) => {
      const a = p.h + RAY_ANGLES[i];
      pos.setXYZ(2 * i, p.x, 0.7, p.y);
      pos.setXYZ(2 * i + 1, p.x + Math.cos(a) * d, 0.7, p.y + Math.sin(a) * d);
      const near = d < 20;
      const c = near ? [1, 0.35, 0.3] : [1, 1, 1];
      col.setXYZ(2 * i, ...c);
      col.setXYZ(2 * i + 1, ...c);
    });
    pos.needsUpdate = true;
    col.needsUpdate = true;
    if (l.plan) {
      const pts = l.plan.path.map(([ds, lat]) => {
        const [x, z] = this.track.pointAt(l.s.s + ds, lat);
        return new THREE.Vector3(x, 0.25, z);
      });
      this.planLine.geometry.setFromPoints(pts);
      this.planLine.computeLineDistances();
      const end = l.plan.path.find(([, lat]) => lat === l.plan.target) || l.plan.path[l.plan.path.length - 1];
      const [tx, tz] = this.track.pointAt(l.s.s + end[0], l.plan.target);
      this.target.position.set(tx, 0.27, tz);
    }
  }

  updateCamera(focus, p, dt, opts) {
    const cam = this.camera;
    const st = this.camState;
    const k = this.reduceMotion ? 1 : 1 - Math.exp(-dt * 6);
    const fwd = new THREE.Vector3(Math.cos(p.h), 0, Math.sin(p.h));
    const carPos = new THREE.Vector3(p.x, 0, p.y);
    let wantPos;
    let wantLook;
    let fov = 62;
    const mode = opts.overview ? "heli" : this.cameraMode;
    if (mode === "chase") {
      const speedK = p.v / V_MAX;
      wantPos = carPos.clone().addScaledVector(fwd, -8.5 - speedK * 2).setY(3.1 + speedK * 0.4);
      wantLook = carPos.clone().addScaledVector(fwd, 6).setY(1.0);
      fov = 60 + speedK * 14;
    } else if (mode === "cockpit") {
      wantPos = carPos.clone().addScaledVector(fwd, 0.65).setY(1.18);
      wantLook = carPos.clone().addScaledVector(fwd, 20).setY(0.9);
      fov = 72;
    } else if (mode === "tv") {
      // Trackside cameras every 70 m, switch to the next one as the car passes
      const spacing = 70;
      const [s] = this.track.project(p.x, p.y);
      const idx = Math.floor((s + spacing * 0.4) / spacing);
      if (idx !== st.tvIndex) {
        st.tvIndex = idx;
        const [cx, cz] = this.track.pointAt(idx * spacing + spacing * 0.45, (idx % 2 ? 1 : -1) * (this.track.halfWidth + 11));
        st.tvPos = new THREE.Vector3(cx, 5.5, cz);
        st.pos.copy(st.tvPos);
      }
      wantPos = st.tvPos;
      wantLook = carPos.clone().setY(0.8);
      const dist = st.tvPos.distanceTo(carPos);
      fov = clamp(1600 / Math.max(dist, 8), 12, 55);
    } else {
      const [x0, z0, x1, z1] = this.bounds();
      const span = Math.max(x1 - x0, z1 - z0);
      const c = new THREE.Vector3((x0 + x1) / 2, 0, (z0 + z1) / 2);
      const t = performance.now() / 1000;
      const orbit = this.reduceMotion ? 0.6 : t * 0.05;
      wantPos = c.clone().add(new THREE.Vector3(Math.cos(orbit) * span * 0.55, span * 0.75, Math.sin(orbit) * span * 0.55));
      wantLook = c;
      fov = 50;
    }
    const snap = mode === "tv" || mode === "cockpit";
    st.pos.lerp(wantPos, snap ? 1 : k);
    st.look.lerp(wantLook, mode === "cockpit" ? 1 : k * 1.4 > 1 ? 1 : k * 1.4);
    st.fov = lerp(st.fov, fov, k);
    cam.position.copy(st.pos);
    cam.lookAt(st.look);
    if (Math.abs(cam.fov - st.fov) > 0.01) {
      cam.fov = st.fov;
      cam.updateProjectionMatrix();
    }
  }

  placeLabels(race, pose) {
    const w = this.canvas.clientWidth;
    const h = this.canvas.clientHeight;
    const v = new THREE.Vector3();
    for (const r of race.racers) {
      const tag = this.labels.get(r.id);
      const p = pose(r);
      v.set(p.x, 2.2, p.y).project(this.camera);
      const visible = v.z < 1 && Math.abs(v.x) < 1.1 && Math.abs(v.y) < 1.1 && this.camera.position.distanceTo(new THREE.Vector3(p.x, 0, p.y)) > 3;
      tag.hidden = !visible;
      if (visible) tag.style.transform = `translate(${((v.x + 1) / 2) * w}px, ${((1 - v.y) / 2) * h}px) translate(-50%, -100%)`;
    }
  }

  // Click: a car id, or a ground point {x, y} in simulation coordinates
  pick(clientX, clientY) {
    const rect = this.canvas.getBoundingClientRect();
    const ndc = new THREE.Vector2(((clientX - rect.left) / rect.width) * 2 - 1, -((clientY - rect.top) / rect.height) * 2 + 1);
    this.raycaster.setFromCamera(ndc, this.camera);
    const hits = this.raycaster.intersectObjects([...this.cars.values()], true);
    if (hits.length) return { id: hits[0].object.userData.carRoot?.userData.id };
    const g = this.raycaster.intersectObject(this.ground);
    if (g.length) return { x: g[0].point.x, y: g[0].point.z };
    return null;
  }
}

function level0Stripe(red, white) {
  const c = document.createElement("canvas");
  c.width = 128;
  c.height = 16;
  const g = c.getContext("2d");
  for (let i = 0; i < 8; i++) {
    g.fillStyle = i % 2 ? "#f2f2f2" : "#d7262b";
    g.fillRect(i * 16, 0, 16, 16);
  }
  const t = new THREE.CanvasTexture(c);
  t.colorSpace = THREE.SRGBColorSpace;
  return new THREE.MeshStandardMaterial({ map: t, roughness: 0.6, side: THREE.DoubleSide });
}

export { MAX_STEER };

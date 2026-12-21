// The 3D world: circuit, scenery, cars, effects and cameras (three.js).
// Simulation x/y map to three.js x/z; a heading h faces (cos h, 0, sin h).
import * as THREE from "../vendor/three.module.min.js";
import { EffectComposer } from "../vendor/addons/postprocessing/EffectComposer.js";
import { RenderPass } from "../vendor/addons/postprocessing/RenderPass.js";
import { UnrealBloomPass } from "../vendor/addons/postprocessing/UnrealBloomPass.js";
import { OutputPass } from "../vendor/addons/postprocessing/OutputPass.js";
import { RAY_ANGLES, MAX_STEER, V_MAX } from "./sim.js";

// Day, sunset and night: sky, light and fog for each
export const ATMOSPHERES = {
  day: { top: "#3f78c9", horizon: "#d9e6f2", sun: 0xfff1dc, sunI: 2.6, hemiSky: 0xcfe3ff, hemiGround: 0x4b6b35, hemiI: 1.15, sunDir: [-120, 160, 80], exposure: 1.05, bloom: 0.25, disc: 0xfff6dd, headlights: 0, hills: 0x6f8aa0 },
  sunset: { top: "#2b3f86", horizon: "#f4a36b", sun: 0xffb070, sunI: 2.2, hemiSky: 0xf0c4a8, hemiGround: 0x3e4a2c, hemiI: 0.8, sunDir: [-220, 45, 60], exposure: 1.0, bloom: 0.45, disc: 0xffc58a, headlights: 6, hills: 0x6a5a78 },
  night: { top: "#050a1c", horizon: "#1c2a48", sun: 0xb4c4ff, sunI: 0.9, hemiSky: 0x6a7ab0, hemiGround: 0x1c2618, hemiI: 0.9, sunDir: [80, 170, -60], exposure: 1.15, bloom: 0.9, disc: 0xdfe6ff, headlights: 60, hills: 0x1e2636 },
};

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

function liveryTexture(color, number) {
  return canvasTexture(256, 128, (g, w, h) => {
    g.fillStyle = color;
    g.fillRect(0, 0, w, h);
    // A pale centre stripe and a number roundel
    g.fillStyle = "rgba(255,255,255,.92)";
    g.fillRect(0, h / 2 - 9, w, 18);
    g.fillStyle = "rgba(0,0,0,.25)";
    g.fillRect(0, h / 2 + 9, w, 4);
    g.fillStyle = "#fff";
    g.beginPath();
    g.arc(w * 0.68, h / 2, 26, 0, Math.PI * 2);
    g.fill();
    g.fillStyle = "#111";
    g.font = "800 34px 'Saira Condensed', 'Arial Narrow', sans-serif";
    g.textAlign = "center";
    g.textBaseline = "middle";
    g.fillText(String(number), w * 0.68, h / 2 + 2);
  }, false);
}

function makeCar(color, number = 7) {
  const root = new THREE.Group();
  const chassis = new THREE.Group();
  root.add(chassis);
  const livery = liveryTexture(color, number);
  const paint = new THREE.MeshPhysicalMaterial({ color, metalness: 0.4, roughness: 0.28, clearcoat: 1, clearcoatRoughness: 0.08 });
  const decal = new THREE.MeshPhysicalMaterial({ map: livery, metalness: 0.35, roughness: 0.3, clearcoat: 1, clearcoatRoughness: 0.08 });
  const carbon = new THREE.MeshStandardMaterial({ color: 0x17191c, metalness: 0.5, roughness: 0.45 });
  const add = (geo, mat, x, y, z, parent = chassis) => {
    const m = new THREE.Mesh(geo, mat);
    m.position.set(x, y, z);
    m.castShadow = true;
    m.receiveShadow = true;
    parent.add(m);
    return m;
  };
  // Side profile (x forward, y up): low nose rising to the cockpit, engine cover sloping to the rear
  const side = new THREE.Shape();
  [[2.25, 0.2], [2.25, 0.3], [1.2, 0.48], [0.45, 0.62], [0.25, 0.78], [-0.35, 0.98], [-0.6, 0.96], [-1.6, 0.62], [-2.0, 0.45], [-2.0, 0.18], [-1.4, 0.12], [1.6, 0.12]]
    .forEach(([x, y], i) => (i ? side.lineTo(x, y) : side.moveTo(x, y)));
  side.closePath();
  const bodyGeo = new THREE.ExtrudeGeometry(side, { depth: 0.5, bevelEnabled: true, bevelThickness: 0.12, bevelSize: 0.08, bevelSegments: 4, curveSegments: 8 });
  bodyGeo.translate(0, 0, -0.25);
  // Taper the width toward the nose and the gearbox
  const bp = bodyGeo.attributes.position;
  for (let i = 0; i < bp.count; i++) {
    const x = bp.getX(i);
    const taper = x > 0.6 ? 1 - ((x - 0.6) / 1.75) * 0.55 : x < -1.5 ? 1 - ((-1.5 - x) / 0.6) * 0.3 : 1;
    bp.setZ(i, bp.getZ(i) * taper);
  }
  bodyGeo.computeVertexNormals();
  // UVs from the side so the livery stripe runs nose to tail
  const uv = bodyGeo.attributes.uv;
  for (let i = 0; i < bp.count; i++) uv.setXY(i, (bp.getX(i) + 2.3) / 4.6, (bp.getY(i) - 0.1) / 0.9);
  add(bodyGeo, decal, 0, 0.05, 0);
  // Sidepods with rounded inlets
  const podShape = new THREE.Shape();
  [[0.55, 0.0], [0.45, 0.3], [-0.5, 0.36], [-1.45, 0.16], [-1.45, 0.0]].forEach(([x, y], i) => (i ? podShape.lineTo(x, y) : podShape.moveTo(x, y)));
  podShape.closePath();
  const podGeo = new THREE.ExtrudeGeometry(podShape, { depth: 0.36, bevelEnabled: true, bevelThickness: 0.06, bevelSize: 0.06, bevelSegments: 3 });
  for (const zs of [1, -1]) {
    const pod = add(podGeo, paint, 0, 0.2, zs > 0 ? 0.42 : -0.78);
    pod.scale.z = 1;
    add(new THREE.BoxGeometry(0.04, 0.2, 0.3), carbon, 0.6, 0.38, zs * 0.6);
  }
  // Floor and diffuser
  add(new THREE.BoxGeometry(3.2, 0.05, 1.45), carbon, -0.3, 0.12, 0);
  add(new THREE.BoxGeometry(0.4, 0.18, 1.1), carbon, -2.05, 0.2, 0).rotation.z = -0.35;
  // Cockpit opening, helmet and halo
  add(new THREE.BoxGeometry(0.7, 0.08, 0.42), carbon, 0.0, 0.7, 0);
  const helmet = add(new THREE.SphereGeometry(0.17, 20, 14), new THREE.MeshPhysicalMaterial({ color: 0xffffff, roughness: 0.2, clearcoat: 1 }), -0.05, 0.86, 0);
  add(new THREE.BoxGeometry(0.1, 0.07, 0.27), new THREE.MeshStandardMaterial({ color: 0x0e0e10, metalness: 0.9, roughness: 0.1 }), 0.08, 0.88, 0, helmet.parent);
  const halo = add(new THREE.TorusGeometry(0.32, 0.035, 8, 20, Math.PI), carbon, 0.12, 0.8, 0);
  halo.rotation.set(Math.PI / 2, 0, Math.PI / 2);
  add(new THREE.CylinderGeometry(0.03, 0.03, 0.25, 6), carbon, 0.42, 0.75, 0);
  // Mirrors
  for (const zs of [1, -1]) add(new THREE.BoxGeometry(0.12, 0.07, 0.16), paint, 0.35, 0.85, zs * 0.42);
  // Front wing: two curved elements and endplates
  for (const [y, w, d, mat] of [[0.16, 0.5, 1.95, carbon], [0.24, 0.34, 1.9, paint]]) {
    const el = add(new THREE.BoxGeometry(w, 0.04, d), mat, 2.0, y, 0);
    el.rotation.z = 0.08;
  }
  for (const zs of [1, -1]) add(new THREE.BoxGeometry(0.55, 0.24, 0.035), carbon, 2.0, 0.26, zs * 0.97);
  // Rear wing on a swan-neck pylon
  add(new THREE.BoxGeometry(0.44, 0.06, 1.55), paint, -2.0, 1.08, 0).rotation.z = 0.12;
  add(new THREE.BoxGeometry(0.3, 0.05, 1.55), carbon, -1.98, 0.93, 0).rotation.z = 0.2;
  for (const zs of [1, -1]) add(new THREE.BoxGeometry(0.55, 0.7, 0.035), decal, -2.0, 0.82, zs * 0.78);
  add(new THREE.BoxGeometry(0.08, 0.45, 0.06), carbon, -1.85, 0.75, 0);
  // Rain light and headlights (used at night)
  const rain = add(new THREE.BoxGeometry(0.04, 0.08, 0.16), new THREE.MeshStandardMaterial({ color: 0x330000, emissive: 0xff2020, emissiveIntensity: 0 }), -2.22, 0.45, 0);
  const lampMat = new THREE.MeshStandardMaterial({ color: 0xffffff, emissive: 0xfff4e0, emissiveIntensity: 0 });
  for (const zs of [1, -1]) add(new THREE.BoxGeometry(0.04, 0.05, 0.12), lampMat, 2.27, 0.26, zs * 0.25);

  // Wheels: front ones sit in steering pivots; suspension arms to the tub
  const tyre = new THREE.MeshStandardMaterial({ color: 0x161616, roughness: 0.82 });
  const rim = new THREE.MeshStandardMaterial({ color: 0xa8aeb4, metalness: 0.85, roughness: 0.25 });
  const band = new THREE.MeshStandardMaterial({ color: number === 7 ? 0xf2c230 : 0xe8453c, roughness: 0.6 });
  const wheelGeo = new THREE.CylinderGeometry(0.34, 0.34, 0.38, 28);
  wheelGeo.rotateX(Math.PI / 2);
  const bandGeo = new THREE.TorusGeometry(0.27, 0.012, 6, 28);
  const rimGeo = new THREE.CylinderGeometry(0.21, 0.21, 0.4, 14);
  rimGeo.rotateX(Math.PI / 2);
  const spokeGeo = new THREE.BoxGeometry(0.38, 0.045, 0.41);
  const wheels = [];
  const pivots = [];
  for (const [x, z, front] of [[1.4, 0.86, true], [1.4, -0.86, true], [-1.4, 0.9, false], [-1.4, -0.9, false]]) {
    const pivot = new THREE.Group();
    pivot.position.set(x, 0.34, z);
    root.add(pivot);
    const wheel = new THREE.Group();
    pivot.add(wheel);
    add(wheelGeo, tyre, 0, 0, 0, wheel);
    add(rimGeo, rim, 0, 0, 0, wheel);
    add(spokeGeo, rim, 0, 0, 0, wheel);
    for (const zs of [0.2, -0.2]) add(bandGeo, band, 0, 0, zs, wheel);
    wheels.push(wheel);
    if (front) pivots.push(pivot);
    const arm = add(new THREE.BoxGeometry(0.05, 0.04, Math.abs(z) - 0.3), carbon, x, 0.4, z / 2 + Math.sign(z) * 0.15);
    arm.castShadow = false;
  }
  root.userData = { chassis, wheels, pivots, rain, lampMat, roll: 0, pitch: 0, spin: 0, lastV: 0 };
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
    this.quality = "high";
    this.atmosphere = { time: "day", rain: false };
    this.composer = new EffectComposer(this.renderer);
    this.renderPass = new RenderPass(new THREE.Scene(), this.camera);
    this.bloom = new UnrealBloomPass(new THREE.Vector2(256, 256), 0.25, 0.6, 0.85);
    this.composer.addPass(this.renderPass);
    this.composer.addPass(this.bloom);
    this.composer.addPass(new OutputPass());
    this.reduceMotion = matchMedia("(prefers-reduced-motion: reduce)").matches;
  }

  build(race, labelLayer) {
    this.ghosts = [];
    const old = this.scene;
    if (old) old.traverse((o) => { o.geometry?.dispose?.(); });
    const scene = (this.scene = new THREE.Scene());
    const track = (this.track = race.track);
    this.race = race;
    const hw = track.halfWidth;
    const T = this.textures;

    // Sky dome with a horizon glow (colours set by setAtmosphere), fog to match
    const skyGeo = new THREE.SphereGeometry(2000, 32, 16);
    skyGeo.setAttribute("color", new THREE.Float32BufferAttribute(new Float32Array(skyGeo.attributes.position.count * 3), 3));
    this.sky = new THREE.Mesh(skyGeo, new THREE.MeshBasicMaterial({ vertexColors: true, side: THREE.BackSide, fog: false, depthWrite: false }));
    scene.add(this.sky);
    scene.fog = new THREE.Fog(0xd9e6f2, 220, 1500);
    const stars = new THREE.BufferGeometry();
    const sp = [];
    const sr = rng(7);
    for (let i = 0; i < 900; i++) {
      const th = sr() * Math.PI * 2;
      const ph = Math.acos(0.15 + sr() * 0.85);
      sp.push(Math.cos(th) * Math.sin(ph) * 1900, Math.cos(ph) * 1900, Math.sin(th) * Math.sin(ph) * 1900);
    }
    stars.setAttribute("position", new THREE.Float32BufferAttribute(sp, 3));
    this.stars = new THREE.Points(stars, new THREE.PointsMaterial({ color: 0xffffff, size: 2.2, sizeAttenuation: false, fog: false, transparent: true, opacity: 0.85 }));
    scene.add(this.stars);

    // Light: one sun (or moon), plus sky light
    this.hemi = new THREE.HemisphereLight(0xcfe3ff, 0x4b6b35, 1.15);
    scene.add(this.hemi);
    const sun = (this.sun = new THREE.DirectionalLight(0xfff1dc, 2.6));
    sun.castShadow = true;
    const shadowSize = this.quality === "low" ? 1024 : 2048;
    sun.shadow.mapSize.set(shadowSize, shadowSize);
    Object.assign(sun.shadow.camera, { left: -70, right: 70, top: 70, bottom: -70, near: 1, far: 500 });
    sun.shadow.bias = -0.0004;
    sun.shadow.normalBias = 0.02;
    this.sunOffset = new THREE.Vector3(-120, 160, 80);
    scene.add(sun, sun.target);
    const sunDisc = new THREE.Sprite(new THREE.SpriteMaterial({ map: T.soft, color: 0xfff6dd, fog: false, depthWrite: false, transparent: true }));
    sunDisc.scale.set(260, 260, 1);
    this.sunDisc = sunDisc;
    scene.add(sunDisc);

    // Ground
    const grass = T.grass.clone();
    grass.needsUpdate = true;
    grass.repeat.set(300, 300);
    const grassMat = new THREE.MeshStandardMaterial({ map: grass, roughness: 1, polygonOffset: true, polygonOffsetFactor: 4, polygonOffsetUnits: 8 });
    const far = new THREE.Mesh(new THREE.PlaneGeometry(6000, 6000), grassMat);
    far.rotation.x = -Math.PI / 2;
    far.position.y = -0.3;
    scene.add(far);
    // Rolling terrain: flat where the circuit runs, hills rising away from it
    const [bx0, bz0, bx1, bz1] = this.bounds();
    const tcx = (bx0 + bx1) / 2;
    const tcz = (bz0 + bz1) / 2;
    const tsize = Math.max(bx1 - bx0, bz1 - bz0) + 700;
    const seg = this.quality === "low" ? 90 : 150;
    const tgeo = new THREE.PlaneGeometry(tsize, tsize, seg, seg);
    tgeo.rotateX(-Math.PI / 2);
    const tp = tgeo.attributes.position;
    for (let i = 0; i < tp.count; i++) {
      const x = tp.getX(i) + tcx;
      const z = tp.getZ(i) + tcz;
      tp.setXYZ(i, x, this.heightAt(x, z, tcx, tcz, tsize), z);
    }
    tgeo.computeVertexNormals();
    this.terrainInfo = [tcx, tcz, tsize];
    const ground = new THREE.Mesh(tgeo, grassMat);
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
      const gy = this.heightAt(x, z, ...this.terrainInfo);
      dummy.position.set(x, 1.1 * s + gy, z);
      dummy.rotation.set(0, treeR() * 6, 0);
      dummy.scale.set(s, s, s);
      dummy.updateMatrix();
      trunks.setMatrixAt(nt++, dummy.matrix);
      const pine = treeR() < 0.5;
      dummy.position.y = (pine ? 4.8 : 4.2) * s + gy;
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

    // Floodlight towers along the circuit; their lamps glow at night
    const poleGeo = new THREE.CylinderGeometry(0.15, 0.2, 9, 6);
    const headGeo = new THREE.BoxGeometry(1.4, 0.5, 0.6);
    const poles = new THREE.InstancedMesh(poleGeo, steel, 80);
    this.lampHeads = new THREE.InstancedMesh(headGeo, new THREE.MeshStandardMaterial({ color: 0xdddddd, emissive: 0xfff2d0, emissiveIntensity: 0 }), 80);
    let nl = 0;
    for (let sAlong = 20; sAlong < track.totalLength - 10 && nl < 80; sAlong += 45) {
      const side = nl % 2 ? 1 : -1;
      const [lx, lz, lh] = track.pointAt(sAlong, side * (hw + 8.5));
      dummy.position.set(lx, 4.5, lz);
      dummy.rotation.set(0, 0, 0);
      dummy.scale.set(1, 1, 1);
      dummy.updateMatrix();
      poles.setMatrixAt(nl, dummy.matrix);
      dummy.position.set(lx - Math.sin(lh) * side * -0.8, 9, lz + Math.cos(lh) * side * -0.8);
      dummy.rotation.set(0, -lh, side * 0.35);
      dummy.updateMatrix();
      this.lampHeads.setMatrixAt(nl, dummy.matrix);
      nl++;
    }
    poles.count = nl;
    this.lampHeads.count = nl;
    poles.castShadow = true;
    scene.add(poles, this.lampHeads);

    // Hills on the horizon
    const hillMat = (this.hillMat = new THREE.MeshStandardMaterial({ color: 0x6f8aa0, roughness: 1, flatShading: true }));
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
      const car = makeCar(r.color, r.number ?? { hybrid: 7, rl: 21, rules: 44, human: 1 }[r.id] ?? 9);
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

    // Headlights, lit at sunset and night
    for (const car of this.cars.values()) {
      const spot = new THREE.SpotLight(0xfff4e0, 0, 70, 0.5, 0.5, 1.2);
      spot.position.set(1.9, 0.6, 0);
      spot.target.position.set(18, 0, 0);
      car.add(spot, spot.target);
      car.userData.headlight = spot;
    }

    // Rain: streaks in a box that follows the camera
    const drops = 2600;
    const rp = new Float32Array(drops * 6);
    const rr = rng(3);
    for (let i = 0; i < drops; i++) {
      const x = (rr() - 0.5) * 80;
      const y = rr() * 40;
      const z = (rr() - 0.5) * 80;
      rp.set([x, y, z, x + 0.15, y - 1.1, z], i * 6);
    }
    const rgeo = new THREE.BufferGeometry();
    rgeo.setAttribute("position", new THREE.Float32BufferAttribute(rp, 3));
    this.rain = new THREE.LineSegments(rgeo, new THREE.LineBasicMaterial({ color: 0xaec4dc, transparent: true, opacity: 0.45, fog: false }));
    this.rain.frustumCulled = false;
    scene.add(this.rain);
    this.roadMat = scene.children.find((m) => m.material?.map === T.asphalt)?.material;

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
    this.renderPass.scene = scene;
    this.setAtmosphere(this.atmosphere);
  }

  // Ground height: zero near the circuit, rolling hills further out, back to zero at the edge
  heightAt(x, z, cx, cz, size) {
    const [, lat] = this.track.project(x, z);
    const d = Math.abs(lat);
    const near = this.track.halfWidth + 30;
    const k = clamp((d - near) / 90, 0, 1);
    if (k === 0) return 0;
    const edge = clamp((size / 2 - Math.max(Math.abs(x - cx), Math.abs(z - cz))) / 120, 0, 1);
    const n = Math.sin(x * 0.011) * Math.cos(z * 0.013) + 0.6 * Math.sin(x * 0.027 + z * 0.019 + 1.3) + 0.35 * Math.cos(x * 0.051 - z * 0.043);
    return k * k * (3 - 2 * k) * edge * (10 + n * 9);
  }

  setAtmosphere({ time = "day", rain = false } = {}) {
    this.atmosphere = { time, rain };
    if (!this.scene) return;
    const A = ATMOSPHERES[time] || ATMOSPHERES.day;
    const top = new THREE.Color(A.top);
    const hor = new THREE.Color(A.horizon);
    if (rain) {
      const grey = new THREE.Color(time === "night" ? "#0b0f18" : "#7d8794");
      top.lerp(grey, 0.75);
      hor.lerp(grey, 0.7);
    }
    const p = this.sky.geometry.attributes.position;
    const c = this.sky.geometry.attributes.color;
    for (let i = 0; i < p.count; i++) {
      const k = clamp(p.getY(i) / 2000, 0, 1) ** 0.6;
      const col = hor.clone().lerp(top, k);
      c.setXYZ(i, col.r, col.g, col.b);
    }
    c.needsUpdate = true;
    this.scene.fog.color.copy(hor);
    this.scene.fog.near = rain ? 40 : 220;
    this.scene.fog.far = rain ? 420 : 1500;
    this.renderer.setClearColor(hor);
    this.hemi.color.set(A.hemiSky);
    this.hemi.groundColor.set(A.hemiGround);
    this.hemi.intensity = A.hemiI * (rain ? 0.8 : 1);
    this.sun.color.set(A.sun);
    this.sun.intensity = A.sunI * (rain ? 0.25 : 1);
    this.sunOffset.set(...A.sunDir);
    this.sunDisc.material.color.set(A.disc);
    this.sunDisc.visible = !rain;
    this.sunDisc.scale.setScalar(time === "night" ? 90 : 260);
    this.stars.visible = time === "night" && !rain;
    this.hillMat.color.set(A.hills);
    this.lampHeads.material.emissiveIntensity = time === "night" ? 4 : time === "sunset" ? 1.5 : 0;
    this.renderer.toneMappingExposure = A.exposure;
    this.bloom.strength = A.bloom;
    for (const car of this.cars.values()) {
      car.userData.headlight.intensity = A.headlights * (rain ? 1.5 : 1) + (rain ? 8 : 0);
      car.userData.lampMat.emissiveIntensity = A.headlights || rain ? 3 : 0;
    }
    this.rain.visible = rain;
    if (this.roadMat) {
      this.roadMat.roughness = rain ? 0.35 : 0.92;
      this.roadMat.metalness = rain ? 0.25 : 0;
      this.roadMat.color.set(rain ? 0x9aa0a8 : 0xffffff);
    }
  }

  setQuality(q) {
    this.quality = q;
    this.renderer.setPixelRatio(q === "low" ? 1 : Math.min(2, window.devicePixelRatio || 1));
    this.renderer.shadowMap.enabled = q !== "low";
    this.scene?.traverse((o) => { if (o.material) o.material.needsUpdate = true; });
    this.resizeForce = true;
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

  // Ghost cars replay a recorded run: [{ name, color, trace: [[x, y, h], ...] }]
  setGhosts(list) {
    for (const g of this.ghosts || []) this.scene.remove(g.mesh);
    this.ghosts = list.map((g) => {
      const mesh = makeCar(g.color, g.number ?? 0);
      mesh.traverse((o) => {
        if (o.material) {
          o.material = o.material.clone();
          o.material.transparent = true;
          o.material.opacity = 0.35;
          o.material.depthWrite = false;
        }
        o.castShadow = false;
      });
      this.scene.add(mesh);
      return { ...g, mesh };
    });
  }

  placeGhosts(raceT) {
    for (const g of this.ghosts || []) {
      const f = raceT / (1 / 30);
      const i = Math.min(g.trace.length - 1, Math.floor(f));
      const a = g.trace[Math.max(0, i)];
      const b = g.trace[Math.min(g.trace.length - 1, i + 1)];
      if (!a) { g.mesh.visible = false; continue; }
      const t = f - Math.floor(f);
      g.mesh.visible = true;
      g.mesh.position.set(lerp(a[0], b[0], t), 0, lerp(a[1], b[1], t));
      g.mesh.rotation.y = -lerpAngle(a[2], b[2], t);
    }
  }

  setLights(n) {
    this.lightBulbs?.forEach((b, i) => { b.material.emissiveIntensity = i < n ? 4 : 0; });
  }

  resize() {
    const w = this.canvas.clientWidth;
    const h = this.canvas.clientHeight;
    const c = this.renderer.domElement;
    if (this.resizeForce || c.width !== Math.round(w * this.renderer.getPixelRatio()) || c.height !== Math.round(h * this.renderer.getPixelRatio())) {
      this.resizeForce = false;
      this.renderer.setSize(w, h, false);
      this.composer.setPixelRatio(this.renderer.getPixelRatio());
      this.composer.setSize(w, h);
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
      u.rain.material.emissiveIntensity = braking ? 3 : this.atmosphere.rain ? 2.2 : 0.4;
      if (r.last && r.last.final.brake > 0.55 && p.v > 8 && !r.respawn) this.emitSkid(car, p);
    }

    for (const ev of race.events.splice(0)) {
      this.onEvent?.(ev);
      if (ev.type === "crash") this.burst(ev.x, ev.y);
      if (ev.type === "drop") this.burst(ev.x, ev.y, 0xffffff);
      if (ev.type === "contact") this.burst(ev.x, ev.y, 0xffd27a);
    }
    this.updateEffects(dt);
    this.placeGhosts(race.raceT);
    this.updateOverlays(focus, pose(focus), opts.sensors);
    this.updateCamera(focus, pose(focus), dt, opts);

    // Sun and its shadow box follow the action
    const tgt = this.camState.look;
    this.sun.position.copy(tgt).add(this.sunOffset);
    this.sun.target.position.copy(tgt);
    this.sunDisc.position.copy(this.camera.position).add(this.sunOffset.clone().normalize().multiplyScalar(1700));

    if (this.rain.visible) {
      const rp = this.rain.geometry.attributes.position;
      const fall = 30 * dt;
      for (let i = 0; i < rp.count; i += 2) {
        let y = rp.getY(i) - fall;
        if (y < 0) y += 40;
        rp.setY(i, y);
        rp.setY(i + 1, y - 1.1);
      }
      rp.needsUpdate = true;
      this.rain.position.set(this.camera.position.x, this.camera.position.y - 20, this.camera.position.z);
    }
    if (this.quality === "low") this.renderer.render(this.scene, this.camera);
    else this.composer.render(dt);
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

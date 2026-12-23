/** Everything visible: the warehouse, the RECOBOT, scanned props and paper. */
import * as THREE from 'three';
import { RoomEnvironment } from 'three/examples/jsm/environments/RoomEnvironment.js';
import { RoundedBoxGeometry } from 'three/examples/jsm/geometries/RoundedBoxGeometry.js';
import { MeshoptDecoder } from 'three/examples/jsm/libs/meshopt_decoder.module.js';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import { PAPER, ROBOT } from './pipeline';
import { ARENA, type Prop } from './sim';

const MODELS = '/models/jetbot/';

const std = (color: THREE.ColorRepresentation, extra: THREE.MeshStandardMaterialParameters = {}) => new THREE.MeshStandardMaterial({ color, roughness: 0.7, ...extra });

function mesh(geo: THREE.BufferGeometry, mat: THREE.Material, x = 0, y = 0, z = 0, shadow = true) {
  const m = new THREE.Mesh(geo, mat);
  m.position.set(x, y, z);
  m.castShadow = shadow;
  m.receiveShadow = true;
  return m;
}
const box = (w: number, h: number, d: number, mat: THREE.Material, x: number, y: number, z: number, r = 0) =>
  mesh(r ? new RoundedBoxGeometry(w, h, d, 3, r) : new THREE.BoxGeometry(w, h, d), mat, x, y, z);

function canvasTexture(w: number, h: number, draw: (g: CanvasRenderingContext2D) => void) {
  const canvas = document.createElement('canvas');
  canvas.width = w;
  canvas.height = h;
  draw(canvas.getContext('2d')!);
  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}

function tube(points: [number, number, number][], radius: number, mat: THREE.Material) {
  return mesh(new THREE.TubeGeometry(new THREE.CatmullRomCurve3(points.map((p) => new THREE.Vector3(...p))), 32, radius, 8), mat);
}

// ---------- warehouse ----------
function buildWarehouse(scene: THREE.Scene, models: THREE.Group, floorTex: THREE.Texture, wallTex: THREE.Texture) {
  for (const [t, n] of [[floorTex, 5], [wallTex, 3]] as const) {
    t.colorSpace = THREE.SRGBColorSpace;
    t.wrapS = t.wrapT = THREE.RepeatWrapping;
    t.repeat.set(n, n);
    t.anisotropy = 8;
  }
  const floor = mesh(new THREE.PlaneGeometry(14, 14), std('#a8aaad', { map: floorTex, bumpMap: floorTex, bumpScale: 0.3, roughness: 0.6 }), 0, 0, 0, false);
  floor.rotation.x = -Math.PI / 2;
  scene.add(floor);

  const yellow = std('#d9a514', { roughness: 0.8, map: floorTex, polygonOffset: true, polygonOffsetFactor: -2 });
  const A = ARENA - 0.1;
  for (const [x, z, w, d] of [[0, A, 2 * A + 0.07, 0.07], [0, -A, 2 * A + 0.07, 0.07], [A, 0, 0.07, 2 * A], [-A, 0, 0.07, 2 * A]]) {
    const line = mesh(new THREE.PlaneGeometry(w, d), yellow, x, 0.002, z, false);
    line.rotation.x = -Math.PI / 2;
    scene.add(line);
  }

  const wall = std('#9aa3ab', { map: wallTex, roughness: 0.95 });
  const band = std('#4a6577', { map: wallTex, roughness: 0.9 });
  for (const [x, z, ry] of [[0, -6, 0], [6, 0, -Math.PI / 2], [-6, 0, Math.PI / 2], [0, 6, Math.PI]]) {
    const w = mesh(new THREE.PlaneGeometry(12, 5), wall, x, 2.5, z, false);
    w.rotation.y = ry;
    const b = mesh(new THREE.PlaneGeometry(12, 1), band, x * 0.999, 0.5, z * 0.999, false);
    b.rotation.y = ry;
    scene.add(w, b);
  }
  // Dark ceiling with light panels: the white sheet has to stand out in the robot's camera
  const ceiling = mesh(new THREE.PlaneGeometry(12, 12), new THREE.MeshBasicMaterial({ color: '#46525e', fog: false }), 0, 5, 0, false);
  ceiling.rotation.x = Math.PI / 2;
  scene.add(ceiling);
  for (const x of [-3, 0, 3]) {
    const lamp = mesh(new THREE.PlaneGeometry(0.22, 9), new THREE.MeshBasicMaterial({ color: '#cdd8e2', fog: false }), x, 4.98, 0, false);
    lamp.rotation.x = Math.PI / 2;
    scene.add(lamp);
  }

  // name, x, z, heading. The models are in centimetres with z up.
  const layout: [string, number, number, number][] = [
    ['shelfA', -1.75, -3.35, 0], ['shelfB', 2.3, -3.35, 0], ['shelfB', 3.55, 0.35, -90], ['shelfA', -3.75, 0.2, 90], ['shelfB', 1.9, 3.75, 180],
    ['boxesA', 4.7, -3.4, 30], ['boxesB', -4.6, -4.1, 0], ['boxesC', 3.5, 3.4, -90], ['palletJack', 3.15, -2.45, 150], ['bin', -3.3, -2.35, 60],
    ['desk', -1.4, 3.4, 90], ['crates', -3.4, 3.2, 90], ['boxesC', 5.2, -1.2, 0],
  ];
  for (const [name, x, z, deg] of layout) {
    const m = models.getObjectByName(name)!.clone();
    const g = new THREE.Group();
    m.rotation.set(-Math.PI / 2, 0, 0);
    m.scale.setScalar(0.01);
    g.add(m);
    g.rotation.y = (deg * Math.PI) / 180;
    g.position.set(x, 0, z);
    g.updateMatrixWorld(true);
    g.position.y = -new THREE.Box3().setFromObject(g).min.y;
    scene.add(g);
  }
}

// ---------- robot: modelled on the RECOBOT in the project photos ----------
/** The 200 × 200 × 75 mm printed basket: hexagon floor, panelled walls, open slot at the back for the mount. */
function buildBasket() {
  const S = ROBOT.basketSize;
  const H = ROBOT.basketRim - ROBOT.basketFloor;
  const blue = std('#1546c9', { roughness: 0.42 });
  const g = new THREE.Group();
  const T = 0.004;

  const shape = new THREE.Shape([new THREE.Vector2(-S / 2, -S / 2), new THREE.Vector2(S / 2, -S / 2), new THREE.Vector2(S / 2, S / 2), new THREE.Vector2(-S / 2, S / 2)]);
  const R = 0.0102;
  for (let col = 0; col < 10; col++)
    for (let row = 0; row < 9; row++) {
      const x = -0.084 + col * 0.01867;
      const y = -0.0815 + row * 0.0212 + (col % 2 ? 0.0106 : 0);
      if (y > 0.09) continue;
      const pts = Array.from({ length: 6 }, (_, k) => new THREE.Vector2(x + R * Math.cos((k * Math.PI) / 3), y + R * Math.sin((k * Math.PI) / 3)));
      shape.holes.push(new THREE.Path(pts));
    }
  const floor = mesh(new THREE.ExtrudeGeometry(shape, { depth: 0.003, bevelEnabled: false }), blue);
  floor.rotation.x = -Math.PI / 2;
  g.add(floor);

  // Walls: a thin panel with raised ribs (7 × 2 panels), as in the drawing
  const wall = (x: number, z: number, ry: number, from = -S / 2, to = S / 2) => {
    const w = new THREE.Group();
    const len = to - from;
    const mid = (from + to) / 2;
    w.add(box(len, H, 0.0022, blue, mid, H / 2, 0));
    for (const y of [0.002, H / 2, H - 0.002]) w.add(box(len, 0.004, T, blue, mid, y, 0));
    const n = Math.max(1, Math.round(len / (S / 7)));
    for (let i = 0; i <= n; i++) w.add(box(0.0035, H, T, blue, from + (len * i) / n, H / 2, 0));
    w.position.set(x, 0, z);
    w.rotation.y = ry;
    g.add(w);
  };
  wall(S / 2, 0, Math.PI / 2);
  wall(0, S / 2, 0);
  wall(0, -S / 2, 0);
  wall(-S / 2, 0, Math.PI / 2, -S / 2, -0.032);
  wall(-S / 2, 0, Math.PI / 2, 0.032, S / 2);
  // Mount plate and dovetail
  g.add(box(0.006, H, 0.066, blue, -S / 2, H / 2, 0, 0.001));
  for (const z of [-0.016, 0.016]) g.add(box(0.012, 0.025, 0.026, blue, -S / 2 - 0.007, H - 0.016, z, 0.002));
  g.position.set(ROBOT.basketCenter, ROBOT.basketFloor, 0);
  return g;
}

function buildRobot() {
  const robot = new THREE.Group();
  const green = std('#79c81e', { roughness: 0.38, metalness: 0.15 });
  const black = std('#17191d', { roughness: 0.55 });
  const rubber = std('#101113', { roughness: 0.92 });
  const steel = std('#c3c9cf', { metalness: 0.9, roughness: 0.3 });
  const white = std('#e9e7df', { roughness: 0.5 });
  const pcb = std('#14181c', { roughness: 0.45 });
  const gold = std('#c9a545', { metalness: 0.8, roughness: 0.35 });

  // Folded green tray, open at the top
  robot.add(box(0.165, 0.004, 0.092, green, -0.008, 0.04, 0, 0.001));
  for (const z of [-0.046, 0.046]) robot.add(box(0.165, 0.036, 0.003, green, -0.008, 0.057, z, 0.001));
  robot.add(box(0.003, 0.036, 0.095, green, -0.0905, 0.057, 0, 0.001));
  robot.add(box(0.003, 0.026, 0.095, green, 0.0745, 0.052, 0, 0.001));
  robot.add(box(0.08, 0.018, 0.07, black, -0.03, 0.051, 0, 0.004)); // battery pack
  for (const x of [-0.08, 0.064]) for (const z of [-0.0478, 0.0478]) {
    const screw = mesh(new THREE.CylinderGeometry(0.003, 0.003, 0.002, 14), steel, x, 0.064, z);
    screw.rotation.x = Math.PI / 2;
    robot.add(screw);
  }

  // Carrier board, module, heat sink and fan
  robot.add(box(0.1, 0.0018, 0.08, pcb, 0.012, 0.077, 0));
  for (const x of [-0.032, 0.056]) for (const z of [-0.035, 0.035]) robot.add(mesh(new THREE.CylinderGeometry(0.0022, 0.0022, 0.018, 10), gold, x, 0.068, z));
  robot.add(box(0.07, 0.003, 0.046, pcb, 0.018, 0.084, 0.008));
  const sink = std('#22262b', { metalness: 0.6, roughness: 0.4 });
  robot.add(box(0.042, 0.005, 0.042, sink, 0.03, 0.088, 0.012));
  for (let i = 0; i < 9; i++) robot.add(box(0.042, 0.011, 0.0014, sink, 0.03, 0.096, 0.012 + (i - 4) * 0.005));
  const fan = new THREE.Group();
  const frame = new THREE.Shape([new THREE.Vector2(-0.02, -0.02), new THREE.Vector2(0.02, -0.02), new THREE.Vector2(0.02, 0.02), new THREE.Vector2(-0.02, 0.02)]);
  frame.holes.push(new THREE.Path().absarc(0, 0, 0.0182, 0, Math.PI * 2, true) as THREE.Path);
  const ring = mesh(new THREE.ExtrudeGeometry(frame, { depth: 0.009, bevelEnabled: false, curveSegments: 28 }), black);
  ring.rotation.x = -Math.PI / 2;
  const rotor = new THREE.Group();
  rotor.add(mesh(new THREE.CylinderGeometry(0.0075, 0.0075, 0.007, 24), black, 0, 0.0045, 0));
  for (let i = 0; i < 7; i++) {
    const blade = new THREE.Group();
    const b = box(0.011, 0.0008, 0.008, std('#2b2f35', { roughness: 0.4 }), 0.012, 0.0045, 0);
    b.rotation.x = 0.6;
    blade.add(b);
    blade.rotation.y = (i * Math.PI * 2) / 7;
    rotor.add(blade);
  }
  fan.add(ring, rotor);
  for (const x of [-0.0165, 0.0165]) for (const z of [-0.0165, 0.0165]) fan.add(mesh(new THREE.CylinderGeometry(0.0019, 0.0019, 0.0104, 10), steel, x, 0.0052, z));
  fan.position.set(0.03, 0.102, 0.012);
  robot.add(fan);

  // Ports along the left edge, header pins, OLED at the back
  for (const [x, w, metal] of [[0.052, 0.014, 0], [0.032, 0.014, 0], [0.013, 0.014, 0], [-0.008, 0.016, 1]] as const) robot.add(box(w, 0.012, 0.015, metal ? steel : white, x, 0.084, -0.031, 0.0008));
  robot.add(box(0.009, 0.008, 0.052, black, -0.03, 0.083, 0.008));
  const pins = new THREE.InstancedMesh(new THREE.BoxGeometry(0.0007, 0.005, 0.0007), gold, 40);
  for (let i = 0; i < 40; i++) pins.setMatrixAt(i, new THREE.Matrix4().makeTranslation(-0.0315 + (i % 2) * 0.003, 0.089, -0.0155 + Math.floor(i / 2) * 0.00254));
  robot.add(pins);
  robot.add(box(0.03, 0.0016, 0.05, std('#1a2230'), -0.066, 0.078, 0.004));
  const oled = canvasTexture(256, 96, (g) => {
    g.fillStyle = '#02060a';
    g.fillRect(0, 0, 256, 96);
    g.fillStyle = '#7fd4ff';
    g.font = '600 24px monospace';
    ['RECOBOT', 'CPU 41%  GPU 73%', 'YOLOv5n + KF'].forEach((line, i) => g.fillText(line, 10, 28 + i * 28));
  });
  const screen = mesh(new THREE.PlaneGeometry(0.032, 0.012), new THREE.MeshBasicMaterial({ map: oled }), -0.069, 0.0815, 0.004, false);
  screen.rotation.set(-Math.PI / 2, 0, -Math.PI / 2);
  robot.add(box(0.016, 0.002, 0.036, black, -0.069, 0.08, 0.004), screen);

  // Antennas, tilted back over the tray as on the real robot
  for (const side of [-1, 1]) {
    const a = new THREE.Group();
    a.position.set(-0.074, 0.08, side * 0.04);
    a.add(box(0.011, 0.012, 0.011, black, 0, 0, 0, 0.002));
    const rod = mesh(new THREE.CapsuleGeometry(0.0046, 0.088, 6, 14), black, 0, 0.055, 0);
    a.add(rod);
    a.rotation.set(side * 0.16, 0, 0.28);
    robot.add(a);
  }

  // Wires and the camera's ribbon cable
  robot.add(tube([[0.05, 0.088, -0.036], [0.072, 0.108, -0.05], [0.02, 0.1, -0.056], [-0.018, 0.07, -0.05]], 0.0011, std('#b5651d')));
  robot.add(tube([[0.048, 0.088, -0.034], [0.07, 0.104, -0.046], [0.018, 0.096, -0.053], [-0.02, 0.07, -0.05]], 0.0011, std('#8c1f1f')));
  for (const [i, c] of (['#d9b51c', '#b3261e', '#222222'] as const).entries()) robot.add(tube([[-0.028, 0.088, -0.02 - i * 0.002], [-0.04, 0.1, -0.03 - i * 0.002], [-0.058, 0.09, -0.024 - i * 0.003], [-0.062, 0.079, -0.018 - i * 0.002]], 0.0009, std(c)));

  const mountX = ROBOT.camForward + 0.012;
  const ribbon = new THREE.PlaneGeometry(1, 0.016, 24, 1);
  const curve = new THREE.CatmullRomCurve3([[mountX - 0.008, 0.112, 0], [mountX - 0.02, 0.128, 0.002], [0.034, 0.119, 0.006], [0.018, 0.112, 0.004], [-0.004, 0.09, -0.002]].map((p) => new THREE.Vector3(...(p as [number, number, number]))));
  const rp = ribbon.attributes.position;
  for (let i = 0; i < rp.count; i++) {
    const p = curve.getPoint(rp.getX(i) + 0.5);
    rp.setXYZ(i, p.x, p.y, p.z + rp.getY(i));
  }
  ribbon.computeVertexNormals();
  robot.add(mesh(ribbon, std('#d8dde2', { side: THREE.DoubleSide, roughness: 0.45 })));

  // Camera and its green bracket, pitched like the simulated camera
  for (const z of [-0.0145, 0.0145]) robot.add(box(0.006, 0.05, 0.003, green, mountX - 0.004, 0.1, z, 0.001));
  robot.add(box(0.014, 0.003, 0.032, green, mountX - 0.006, 0.077, 0));
  const cam = new THREE.Group();
  cam.position.set(ROBOT.camForward, ROBOT.camHeight, 0);
  cam.rotation.z = ROBOT.camPitch;
  cam.add(box(0.003, 0.026, 0.026, pcb, -0.005, 0, 0), box(0.012, 0.014, 0.014, black, 0.001, 0, 0, 0.002));
  const barrel = mesh(new THREE.CylinderGeometry(0.0095, 0.0075, 0.013, 28), black, 0.0125, 0, 0);
  barrel.rotation.z = -Math.PI / 2;
  const glass = mesh(new THREE.SphereGeometry(0.0078, 24, 12, 0, Math.PI * 2, 0, 0.9), new THREE.MeshPhysicalMaterial({ color: '#0c1c33', roughness: 0.04, metalness: 0.2, clearcoat: 1 }), 0.014, 0, 0, false);
  glass.rotation.z = -Math.PI / 2;
  cam.add(barrel, glass);
  for (const z of [-0.0175, 0.0175]) {
    const nut = mesh(new THREE.CylinderGeometry(0.0032, 0.0032, 0.005, 6), steel, -0.002, 0, z);
    nut.rotation.x = Math.PI / 2;
    cam.add(nut);
  }
  robot.add(cam);

  // Motors, caster and basket
  for (const side of [-1, 1]) robot.add(box(0.06, 0.02, 0.018, std('#d9b426', { roughness: 0.5 }), -0.018, ROBOT.wheelRadius, side * 0.036, 0.002));
  robot.add(box(0.03, 0.02, 0.036, black, -0.066, 0.03, 0, 0.004), mesh(new THREE.SphereGeometry(0.012, 24, 16), steel, -0.06, 0.0125, 0));
  robot.add(buildBasket());

  const wheel = (side: number) => {
    const g = new THREE.Group();
    const r = ROBOT.wheelRadius;
    const w = 0.026;
    const profile = [[r - 0.009, -w / 2], [r - 0.003, -w / 2], [r - 0.0006, -w / 2 + 0.003], [r - 0.0006, w / 2 - 0.003], [r - 0.003, w / 2], [r - 0.009, w / 2]].map((p) => new THREE.Vector2(p[0], p[1]));
    const tyre = mesh(new THREE.LatheGeometry(profile, 56), rubber);
    tyre.rotation.x = Math.PI / 2;
    const tread = new THREE.InstancedMesh(new THREE.BoxGeometry(0.0016, 0.0014, w * 0.82), rubber, 40);
    const m = new THREE.Object3D();
    for (let i = 0; i < 40; i++) {
      const a = (i / 40) * Math.PI * 2;
      m.position.set(Math.cos(a) * (r - 0.0005), Math.sin(a) * (r - 0.0005), 0);
      m.rotation.set(0, 0, a + Math.PI / 2);
      m.updateMatrix();
      tread.setMatrixAt(i, m.matrix);
    }
    tread.castShadow = true;
    const hub = std('#24272c', { roughness: 0.5 });
    const rim = mesh(new THREE.TorusGeometry(r - 0.0095, 0.0022, 10, 40), hub, 0, 0, side * 0.009);
    const disc = mesh(new THREE.CylinderGeometry(r - 0.009, r - 0.009, 0.003, 40), std('#1b1e22'), 0, 0, 0);
    disc.rotation.x = Math.PI / 2;
    g.add(tyre, tread, rim, disc);
    for (let i = 0; i < 6; i++) {
      const spoke = new THREE.Group();
      spoke.add(box(r - 0.011, 0.0055, 0.005, hub, (r - 0.011) / 2, 0, side * 0.007, 0.0012));
      spoke.rotation.z = (i * Math.PI) / 3;
      g.add(spoke);
    }
    const cap = mesh(new THREE.CylinderGeometry(0.006, 0.006, 0.009, 24), white, 0, 0, side * 0.007);
    cap.rotation.x = Math.PI / 2;
    g.add(cap);
    return g;
  };
  return { robot, left: wheel(-1), right: wheel(1), rotor };
}

export function buildPaper() {
  const geo = new THREE.PlaneGeometry(PAPER.size, PAPER.size, 10, 10).rotateX(-Math.PI / 2);
  // A gentle curl, so it reads as a sheet and catches the light
  const pos = geo.attributes.position;
  for (let i = 0; i < pos.count; i++) pos.setY(i, 0.005 * Math.cos((pos.getX(i) / PAPER.size) * Math.PI * 1.4) - 0.001);
  geo.computeVertexNormals();
  return mesh(geo, std('#ffffff', { side: THREE.DoubleSide, roughness: 0.85, emissive: '#ffffff', emissiveIntensity: 0.18 }));
}

export async function buildScene(renderer: THREE.WebGLRenderer, props: Prop[]) {
  const gltf = new GLTFLoader().setMeshoptDecoder(MeshoptDecoder);
  const tex = new THREE.TextureLoader();
  const [warehouse, objects, floorTex, wallTex] = await Promise.all([
    gltf.loadAsync(`${MODELS}warehouse.glb`),
    gltf.loadAsync(`${MODELS}props.glb`),
    tex.loadAsync(`${MODELS}floor.webp`),
    tex.loadAsync(`${MODELS}wall.webp`),
  ]);
  for (const g of [warehouse.scene, objects.scene]) {
    g.traverse((o) => {
      if (!(o instanceof THREE.Mesh)) return;
      o.castShadow = o.receiveShadow = true;
      const m = o.material as THREE.MeshStandardMaterial;
      if (m.map) m.map.anisotropy = 4;
    });
  }
  // The warehouse textures are very saturated; tone them down so the robot stands out
  warehouse.scene.traverse((o) => o instanceof THREE.Mesh && (o.material as THREE.MeshStandardMaterial).color.set('#e2dcd2'));

  const scene = new THREE.Scene();
  scene.background = new THREE.Color('#aab3ba');
  scene.fog = new THREE.Fog('#aab3ba', 6, 16);
  const pmrem = new THREE.PMREMGenerator(renderer);
  scene.environment = pmrem.fromScene(new RoomEnvironment(), 0.04).texture;
  scene.environmentIntensity = 0.75;
  pmrem.dispose();

  const sun = new THREE.DirectionalLight('#fff4e0', 2.2);
  sun.position.set(-1.6, 5, 2.2);
  sun.castShadow = true;
  sun.shadow.mapSize.set(2048, 2048);
  const s = sun.shadow.camera;
  s.left = s.bottom = -3.2;
  s.right = s.top = 3.2;
  s.far = 9;
  sun.shadow.bias = -0.0004;
  sun.shadow.normalBias = 0.004;
  sun.shadow.radius = 4;
  scene.add(sun);

  buildWarehouse(scene, warehouse.scene, floorTex, wallTex);
  const bot = buildRobot();
  scene.add(bot.robot, bot.left, bot.right);
  const propMeshes = props.map((p) => {
    const g = new THREE.Group();
    g.add(objects.scene.getObjectByName(p.kind)!.clone());
    scene.add(g);
    return g;
  });
  return { scene, ...bot, propMeshes };
}

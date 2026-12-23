/** Everything visible: the warehouse, the JetBot, props and paper. All geometry and textures are generated here. */
import * as THREE from 'three';
import { RoomEnvironment } from 'three/examples/jsm/environments/RoomEnvironment.js';
import { RoundedBoxGeometry } from 'three/examples/jsm/geometries/RoundedBoxGeometry.js';
import { PAPER, ROBOT } from './pipeline';
import { ARENA, mulberry32, type Prop } from './sim';

function canvasTexture(w: number, h: number, draw: (g: CanvasRenderingContext2D) => void, repeat?: [number, number]) {
  const canvas = document.createElement('canvas');
  canvas.width = w;
  canvas.height = h;
  draw(canvas.getContext('2d')!);
  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.anisotropy = 8;
  if (repeat) {
    tex.wrapS = tex.wrapT = THREE.RepeatWrapping;
    tex.repeat.set(...repeat);
  }
  return tex;
}

const std = (color: THREE.ColorRepresentation, extra: THREE.MeshStandardMaterialParameters = {}) => new THREE.MeshStandardMaterial({ color, roughness: 0.7, ...extra });

function mesh(geo: THREE.BufferGeometry, mat: THREE.Material, x = 0, y = 0, z = 0, shadow = true) {
  const m = new THREE.Mesh(geo, mat);
  m.position.set(x, y, z);
  m.castShadow = shadow;
  m.receiveShadow = true;
  return m;
}

const cardboard = () =>
  canvasTexture(256, 256, (g) => {
    g.fillStyle = '#b98a57';
    g.fillRect(0, 0, 256, 256);
    const r = mulberry32(5);
    for (let i = 0; i < 900; i++) {
      g.fillStyle = `rgba(${r() < 0.5 ? '90,60,30' : '230,190,140'},0.06)`;
      g.fillRect(r() * 256, r() * 256, 40 * r(), 1.5);
    }
    g.fillStyle = 'rgba(226,205,170,0.85)';
    g.fillRect(0, 112, 256, 32);
    g.fillStyle = '#f3efe6';
    g.fillRect(24, 176, 74, 50);
    g.fillStyle = '#333';
    for (let i = 0; i < 16; i++) g.fillRect(32 + i * 3.6, 184, i % 3 ? 1.4 : 2.6, 22);
  });

/** Hexagon lattice, like the printed basket. */
const lattice = () =>
  canvasTexture(512, 512, (g) => {
    g.fillStyle = '#fff';
    g.fillRect(0, 0, 512, 512);
    g.globalCompositeOperation = 'destination-out';
    const R = 27;
    for (let row = 0; row < 11; row++)
      for (let col = 0; col < 9; col++) {
        const x = 34 + col * 56 + (row % 2) * 28;
        const y = 34 + row * 48;
        if (x > 490 || y > 490) continue;
        g.beginPath();
        for (let k = 0; k < 6; k++) g.lineTo(x + R * 0.82 * Math.sin((k * Math.PI) / 3), y + R * 0.82 * Math.cos((k * Math.PI) / 3));
        g.fill();
      }
  });

function buildWarehouse(scene: THREE.Scene) {
  const r = mulberry32(42);
  const floorTex = canvasTexture(1024, 1024, (g) => {
    g.fillStyle = '#a9adb1';
    g.fillRect(0, 0, 1024, 1024);
    for (let i = 0; i < 260; i++) {
      const x = r() * 1024;
      const y = r() * 1024;
      const rad = 30 + r() * 150;
      const grad = g.createRadialGradient(x, y, 0, x, y, rad);
      const dark = r() < 0.5;
      grad.addColorStop(0, dark ? 'rgba(110,115,122,0.10)' : 'rgba(215,218,222,0.10)');
      grad.addColorStop(1, 'rgba(0,0,0,0)');
      g.fillStyle = grad;
      g.fillRect(x - rad, y - rad, rad * 2, rad * 2);
    }
    for (let i = 0; i < 5000; i++) {
      g.fillStyle = r() < 0.5 ? 'rgba(70,74,80,0.12)' : 'rgba(240,240,240,0.12)';
      g.fillRect(r() * 1024, r() * 1024, 1.5, 1.5);
    }
    g.strokeStyle = 'rgba(70,74,80,0.35)';
    g.lineWidth = 2;
    g.strokeRect(0, 0, 1024, 1024);
  }, [8, 8]);
  const floor = mesh(new THREE.PlaneGeometry(20, 20), std('#ffffff', { map: floorTex, roughness: 0.55, metalness: 0.05 }), 0, 0, 0, false);
  floor.rotation.x = -Math.PI / 2;
  scene.add(floor);

  // Safety lines around the open floor
  const yellow = std('#e8b01c', { roughness: 0.8, polygonOffset: true, polygonOffsetFactor: -2 });
  const A = ARENA - 0.12;
  for (const [x, z, w, d] of [[0, A, 2 * A + 0.06, 0.06], [0, -A, 2 * A + 0.06, 0.06], [A, 0, 0.06, 2 * A], [-A, 0, 0.06, 2 * A]]) {
    const line = mesh(new THREE.PlaneGeometry(w, d), yellow, x, 0.002, z, false);
    line.rotation.x = -Math.PI / 2;
    scene.add(line);
  }

  // Walls
  const wall = std('#8f9ba6', { roughness: 0.95 });
  const band = std('#3f5f73', { roughness: 0.9 });
  for (const [x, z, ry] of [[0, -5.2, 0], [5.2, 0, -Math.PI / 2], [-5.2, 0, Math.PI / 2], [0, 5.2, Math.PI]]) {
    const w = mesh(new THREE.PlaneGeometry(12, 5), wall, x, 2.5, z, false);
    w.rotation.y = ry;
    const b = mesh(new THREE.PlaneGeometry(12, 0.9), band, x * 0.999, 0.45, z * 0.999, false);
    b.rotation.y = ry;
    scene.add(w, b);
  }

  // Dark ceiling with light panels: the white sheet has to stand out in the robot's camera
  const ceiling = mesh(new THREE.PlaneGeometry(12, 12), new THREE.MeshBasicMaterial({ color: '#46525e', fog: false }), 0, 5, 0, false);
  ceiling.rotation.x = Math.PI / 2;
  scene.add(ceiling);
  for (const x of [-3, 0, 3]) {
    const lamp = mesh(new THREE.PlaneGeometry(0.22, 8), new THREE.MeshBasicMaterial({ color: '#cdd8e2', fog: false }), x, 4.98, 0, false);
    lamp.rotation.x = Math.PI / 2;
    scene.add(lamp);
  }

  // Pallet racks with boxes, instanced: a handful of draw calls for a full warehouse
  const posts: THREE.Matrix4[] = [];
  const beams: THREE.Matrix4[] = [];
  const decks: THREE.Matrix4[] = [];
  const boxes: { m: THREE.Matrix4; c: THREE.Color }[] = [];
  const o = new THREE.Object3D();
  const put = (list: THREE.Matrix4[], base: THREE.Matrix4, x: number, y: number, z: number, sx: number, sy: number, sz: number) => {
    o.position.set(x, y, z);
    o.rotation.set(0, 0, 0);
    o.scale.set(sx, sy, sz);
    o.updateMatrix();
    list.push(base.clone().multiply(o.matrix));
  };
  const bay = 1.5;
  for (const [bx, bz, ry, n] of [[-3, -3.7, 0, 4], [3.7, -3, -Math.PI / 2, 4], [-3.7, 3, Math.PI / 2, 4]]) {
    const base = new THREE.Matrix4().makeRotationY(ry).setPosition(bx, 0, bz);
    for (let i = 0; i <= n; i++) for (const z of [-0.35, 0.35]) put(posts, base, i * bay, 1.35, z, 0.06, 2.7, 0.06);
    for (let i = 0; i < n; i++)
      for (const y of [0.12, 0.95, 1.8]) {
        for (const z of [-0.35, 0.35]) put(beams, base, (i + 0.5) * bay, y, z, bay, 0.07, 0.04);
        put(decks, base, (i + 0.5) * bay, y + 0.03, 0, bay - 0.08, 0.02, 0.68);
        let x = i * bay + 0.1;
        while (x < (i + 1) * bay - 0.3) {
          const w = 0.26 + r() * 0.24;
          if (x + w > (i + 1) * bay - 0.06) break;
          const h = 0.22 + r() * 0.36;
          if (r() > 0.13) {
            const list: THREE.Matrix4[] = [];
            put(list, base, x + w / 2, y + 0.04 + h / 2, (r() - 0.5) * 0.1, w, h, 0.4 + r() * 0.18);
            boxes.push({ m: list[0], c: new THREE.Color().setHSL(0.08 + r() * 0.02, 0.3 + r() * 0.2, 0.72 + r() * 0.2) });
          }
          x += w + 0.03;
        }
      }
  }
  const unit = new THREE.BoxGeometry(1, 1, 1);
  const instanced = (mats: THREE.Matrix4[], material: THREE.Material) => {
    const im = new THREE.InstancedMesh(unit, material, mats.length);
    mats.forEach((m, i) => im.setMatrixAt(i, m));
    im.receiveShadow = true;
    scene.add(im);
    return im;
  };
  instanced(posts, std('#2b5f8f', { metalness: 0.3, roughness: 0.5 }));
  instanced(beams, std('#e06a1b', { metalness: 0.2, roughness: 0.5 }));
  instanced(decks, std('#8a9097', { metalness: 0.4 }));
  const im = instanced(boxes.map((b) => b.m), std('#ffffff', { map: cardboard(), roughness: 0.9 }));
  boxes.forEach((b, i) => im.setColorAt(i, b.c));
}

/** The JetBot, local +x forward. Wheels are returned so they can spin. */
function buildRobot() {
  const robot = new THREE.Group();
  const green = std('#7ccf3a', { roughness: 0.45 });
  const black = std('#16181c', { roughness: 0.55 });
  const steel = std('#aab2bb', { metalness: 0.8, roughness: 0.35 });
  robot.add(mesh(new RoundedBoxGeometry(0.14, 0.05, 0.09, 4, 0.01), green, 0, 0.06, 0));
  robot.add(mesh(new RoundedBoxGeometry(0.1, 0.008, 0.08, 2, 0.003), std('#0f5132', { roughness: 0.5 }), -0.008, 0.094, 0));
  robot.add(mesh(new THREE.BoxGeometry(0.045, 0.022, 0.045), steel, -0.012, 0.108, 0)); // heat sink
  for (let i = -3; i <= 3; i++) robot.add(mesh(new THREE.BoxGeometry(0.045, 0.012, 0.0022), steel, -0.012, 0.124, i * 0.0064));
  for (const [x, z] of [[-0.052, 0.033], [-0.052, -0.033], [0.036, 0.033], [0.036, -0.033]]) robot.add(mesh(new THREE.CylinderGeometry(0.003, 0.003, 0.012, 8), steel, x, 0.089, z));
  for (const z of [-0.036, 0.036]) {
    const a = mesh(new THREE.CapsuleGeometry(0.0045, 0.12, 4, 10), black, -0.06, 0.155, z);
    a.rotation.x = z > 0 ? 0.12 : -0.12;
    a.rotation.z = 0.12;
    robot.add(a);
  }
  robot.add(mesh(new THREE.SphereGeometry(0.012, 16, 12), steel, -0.06, 0.0125, 0));

  // Camera on a mast, pitched up like the simulated one
  robot.add(mesh(new THREE.BoxGeometry(0.008, 0.05, 0.03), green, ROBOT.camForward - 0.012, 0.1, 0));
  const cam = new THREE.Group();
  cam.position.set(ROBOT.camForward - 0.004, ROBOT.camHeight, 0);
  cam.rotation.z = ROBOT.camPitch;
  cam.add(mesh(new RoundedBoxGeometry(0.012, 0.028, 0.028, 2, 0.003), black));
  const lens = mesh(new THREE.CylinderGeometry(0.008, 0.01, 0.012, 20), black, 0.01, 0, 0);
  lens.rotation.z = -Math.PI / 2;
  const glass = mesh(new THREE.CircleGeometry(0.0062, 20), std('#17375e', { roughness: 0.05, metalness: 0.6 }), 0.0165, 0, 0, false);
  glass.rotation.y = Math.PI / 2;
  cam.add(lens, glass);
  robot.add(cam);

  // Basket: lattice walls and floor, solid rim
  const S = ROBOT.basketSize;
  const h = ROBOT.basketRim - ROBOT.basketFloor;
  const map = lattice();
  const side = map.clone();
  side.repeat.set(1, 0.375);
  const blue = (tex: THREE.Texture) => std('#2f6fe0', { alphaMap: null, map: tex, alphaTest: 0.5, side: THREE.DoubleSide, roughness: 0.5 });
  const basket = new THREE.Group();
  basket.position.set(ROBOT.basketCenter, ROBOT.basketFloor, 0);
  const bottom = mesh(new THREE.PlaneGeometry(S, S), blue(map), 0, 0.001, 0);
  bottom.rotation.x = -Math.PI / 2;
  basket.add(bottom);
  const wallMat = blue(side);
  const rimMat = std('#2f6fe0', { roughness: 0.5 });
  for (const [x, z, ry] of [[S / 2, 0, Math.PI / 2], [-S / 2, 0, Math.PI / 2], [0, S / 2, 0], [0, -S / 2, 0]]) {
    const w = mesh(new THREE.PlaneGeometry(S, h), wallMat, x, h / 2, z);
    w.rotation.y = ry;
    basket.add(w);
    for (const y of [0, h]) {
      const bar = mesh(new RoundedBoxGeometry(S + 0.006, 0.006, 0.006, 2, 0.002), rimMat, x, y, z);
      bar.rotation.y = ry;
      basket.add(bar);
    }
    basket.add(mesh(new THREE.BoxGeometry(0.006, h, 0.006), rimMat, x || S / 2, h / 2, z || (x > 0 ? S / 2 : -S / 2)));
  }
  robot.add(basket);
  robot.add(mesh(new THREE.BoxGeometry(0.035, 0.012, 0.05), rimMat, 0.08, 0.055, 0));

  const wheel = () => {
    const g = new THREE.Group();
    const tyre = mesh(new THREE.TorusGeometry(ROBOT.wheelRadius - 0.007, 0.0085, 12, 36), black);
    tyre.scale.z = 1.4;
    const hub = mesh(new THREE.CylinderGeometry(0.022, 0.022, 0.012, 28), std('#e8eaed', { roughness: 0.5 }));
    hub.rotation.x = Math.PI / 2;
    g.add(tyre, hub);
    for (let i = 0; i < 5; i++) {
      const spoke = mesh(new THREE.BoxGeometry(0.036, 0.006, 0.0165), black);
      spoke.rotation.z = (i * Math.PI) / 5;
      g.add(spoke);
    }
    return g;
  };
  return { robot, left: wheel(), right: wheel() };
}

function buildProp(p: Prop): THREE.Object3D {
  if (p.kind === 'ball') return mesh(new THREE.SphereGeometry(p.size[0], 32, 24), std('#e76f2e', { roughness: 0.6 }));
  if (p.kind === 'box') return mesh(new THREE.BoxGeometry(p.size[0], p.size[1], p.size[2]), std('#ffffff', { map: cardboard(), roughness: 0.9 }));
  const [r, h] = p.size;
  const label = canvasTexture(256, 128, (g) => {
    g.fillStyle = '#c62f35';
    g.fillRect(0, 0, 256, 128);
    g.fillStyle = '#fff';
    g.fillRect(0, 50, 256, 26);
    g.fillStyle = '#c62f35';
    g.font = '700 20px sans-serif';
    for (const x of [18, 146]) g.fillText('SODA', x, 70);
  });
  const metal = std('#cfd5db', { metalness: 0.85, roughness: 0.3 });
  const can = new THREE.Group();
  can.add(mesh(new THREE.CylinderGeometry(r, r, h * 0.88, 32, 1, true), std('#fff', { map: label, metalness: 0.3, roughness: 0.4 })));
  can.add(mesh(new THREE.CylinderGeometry(r * 0.84, r, h * 0.06, 32), metal, 0, h * 0.47, 0), mesh(new THREE.CylinderGeometry(r, r * 0.84, h * 0.06, 32), metal, 0, -h * 0.47, 0));
  return can;
}

export function buildPaper() {
  const geo = new THREE.PlaneGeometry(PAPER.size, PAPER.size, 8, 8).rotateX(-Math.PI / 2);
  // A gentle curl, so it reads as a sheet and catches the light
  const pos = geo.attributes.position;
  for (let i = 0; i < pos.count; i++) pos.setY(i, 0.005 * Math.cos((pos.getX(i) / PAPER.size) * Math.PI * 1.4) - 0.001);
  geo.computeVertexNormals();
  return mesh(geo, std('#ffffff', { side: THREE.DoubleSide, roughness: 0.85, emissive: '#ffffff', emissiveIntensity: 0.18 }));
}

export function buildScene(renderer: THREE.WebGLRenderer, props: Prop[]) {
  const scene = new THREE.Scene();
  scene.background = new THREE.Color('#c3c9cf');
  scene.fog = new THREE.Fog('#c3c9cf', 6, 14);
  const pmrem = new THREE.PMREMGenerator(renderer);
  scene.environment = pmrem.fromScene(new RoomEnvironment(), 0.04).texture;
  scene.environmentIntensity = 0.55;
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
  sun.shadow.radius = 5;
  scene.add(sun);

  buildWarehouse(scene);
  const bot = buildRobot();
  scene.add(bot.robot, bot.left, bot.right);
  const propMeshes = props.map((p) => {
    const m = buildProp(p);
    scene.add(m);
    return m;
  });
  return { scene, ...bot, propMeshes };
}

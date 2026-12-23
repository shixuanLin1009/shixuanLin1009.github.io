/** Connects the simulation, the 3D scene and the controls on the page. */
import * as THREE from 'three';
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js';
import { clamp, DEFAULTS, FOV, IMG, ROBOT, type ControllerId } from './pipeline';
import weights from './policy.json';
import { buildPaper, buildScene } from './scene';
import { ARENA, initPhysics, JetbotSim } from './sim';

type Body = NonNullable<JetbotSim['paper']>;
const VIEWS = ['orbit', 'chase', 'onboard'] as const;

export async function start(root: HTMLElement) {
  await initPhysics();
  const labels: Record<string, string> = JSON.parse(root.dataset.labels ?? '{}');
  const $ = <T extends Element = HTMLElement>(sel: string) => root.querySelector<T>(sel)!;
  const out = (name: string) => $(`[data-out="${name}"]`);
  const canvas = $<HTMLCanvasElement>('[data-view="world"]');
  const inset = $<HTMLCanvasElement>('[data-view="overlay"]');
  const overlay = inset.getContext('2d')!;
  const stage = $('[data-stage]');

  const sim = new JetbotSim(weights, { ...DEFAULTS }, (Date.now() & 0xffff) + 1);
  const ui = { auto: true, slow: false, paused: matchMedia('(prefers-reduced-motion: reduce)').matches, view: 0, zoom: 1 };
  let caught = 0;
  let attempts = 0;

  const renderer = new THREE.WebGLRenderer({ canvas, antialias: true });
  renderer.shadowMap.enabled = true;
  renderer.shadowMap.type = THREE.PCFSoftShadowMap;
  renderer.shadowMap.autoUpdate = false;
  renderer.toneMapping = THREE.ACESFilmicToneMapping;
  renderer.setPixelRatio(Math.min(devicePixelRatio, 2));
  renderer.setScissorTest(true);
  const { scene, robot, left, right, rotor, propMeshes } = await buildScene(renderer, sim.props);
  const papers = new Map<Body, THREE.Mesh>();

  const camera = new THREE.PerspectiveCamera(46, 1, 0.01, 40);
  camera.position.set(-0.7, 0.6, 0.9);
  const eye = new THREE.PerspectiveCamera((FOV * 180) / Math.PI, 1, 0.01, 30);

  // ---------- dragging objects (registered before OrbitControls, so it can be switched off in time) ----------
  const ray = new THREE.Raycaster();
  const plane = new THREE.Plane();
  let holding = false;
  const aim = (e: PointerEvent) => {
    const r = canvas.getBoundingClientRect();
    ray.setFromCamera(new THREE.Vector2(((e.clientX - r.left) / r.width) * 2 - 1, 1 - ((e.clientY - r.top) / r.height) * 2), camera);
  };
  canvas.addEventListener('pointerdown', (e) => {
    if (ui.paused || e.button !== 0) return;
    aim(e);
    const targets: [THREE.Object3D, Body][] = [[robot, sim.chassis], ...sim.props.map((p, i): [THREE.Object3D, Body] => [propMeshes[i], p.body]), ...[...papers].map(([b, m]): [THREE.Object3D, Body] => [m, b])];
    let best: { point: THREE.Vector3; distance: number; body: Body } | null = null;
    for (const [object, body] of targets) {
      const hit = ray.intersectObject(object, true)[0];
      if (hit && (!best || hit.distance < best.distance)) best = { point: hit.point, distance: hit.distance, body };
    }
    if (!best) return;
    holding = true;
    controls.enabled = false;
    canvas.setPointerCapture(e.pointerId);
    plane.setFromNormalAndCoplanarPoint(camera.getWorldDirection(new THREE.Vector3()).negate(), best.point);
    sim.hold(best.body, { x: best.point.x, y: best.point.y, z: best.point.z });
  });
  canvas.addEventListener('pointermove', (e) => {
    if (!holding) return;
    aim(e);
    const p = ray.ray.intersectPlane(plane, new THREE.Vector3());
    const lim = ARENA - 0.15;
    if (p) sim.moveHold({ x: clamp(p.x, -lim, lim), y: clamp(p.y, 0.03, 2), z: clamp(p.z, -lim, lim) });
  });
  const letGo = () => {
    if (!holding) return;
    holding = false;
    controls.enabled = VIEWS[ui.view] === 'orbit';
    sim.release();
  };
  canvas.addEventListener('pointerup', letGo);
  canvas.addEventListener('pointercancel', letGo);
  // Vertical swipes scroll the page, unless an object is being dragged.
  canvas.addEventListener('touchstart', (e) => holding && e.preventDefault(), { passive: false });

  const controls = new OrbitControls(camera, canvas);
  canvas.style.touchAction = 'pan-y';
  controls.enableZoom = controls.enablePan = false; // the distance follows the action
  controls.maxPolarAngle = Math.PI / 2 - 0.06;
  controls.target.set(0.2, 0.12, 0);
  const viewDir = new THREE.Vector3(-1, 0.5, 1.1).normalize();
  let orbiting = false;
  controls.addEventListener('start', () => (orbiting = true));
  controls.addEventListener('end', () => {
    orbiting = false;
    viewDir.copy(camera.position).sub(controls.target).normalize();
  });

  new ResizeObserver(() => {
    const { width, height } = stage.getBoundingClientRect();
    if (!width || !height) return;
    renderer.setSize(width, height, false);
    camera.aspect = width / height;
    camera.updateProjectionMatrix();
    if (ui.paused) render(0);
  }).observe(stage);

  // ---------- controls ----------
  const score = () => (out('score').textContent = `${caught} / ${attempts}`);
  const drop = () => {
    sim.drop();
    attempts++;
    score();
  };
  const radios = [...root.querySelectorAll<HTMLInputElement>('[name="jetbot-controller"]')];
  const setController = (id: ControllerId) => {
    sim.params.controller = id;
    sim.manual = { v: 0, w: 0 };
    for (const r of radios) r.checked = r.value === id;
    caught = attempts = 0; // the score belongs to one controller
    if (sim.status === 'falling') attempts = 1;
    score();
  };
  for (const r of radios) r.addEventListener('change', () => setController(r.value as ControllerId));

  const pauseButton = $('[data-action="pause"]');
  const setPaused = (paused: boolean) => {
    ui.paused = paused;
    pauseButton.toggleAttribute('data-paused', paused);
    pauseButton.title = paused ? labels.resume : labels.pause;
    pauseButton.setAttribute('aria-label', pauseButton.title);
  };
  const zoomBy = (k: number) => (ui.zoom = clamp(ui.zoom * k, 0.55, 2));
  // The wheel zooms once the view has been clicked; before that it scrolls the page.
  canvas.addEventListener(
    'wheel',
    (e) => {
      if (document.activeElement !== canvas && !document.fullscreenElement) return;
      e.preventDefault();
      zoomBy(Math.exp(clamp(e.deltaY, -100, 100) * 0.0015));
    },
    { passive: false },
  );
  const actions: Record<string, () => void> = {
    drop: () => {
      setPaused(false);
      if (sim.status !== 'falling') drop();
    },
    pause: () => setPaused(!ui.paused),
    reset: () => {
      sim.reset();
      caught = attempts = 0;
      score();
    },
    camera: () => {
      ui.view = (ui.view + 1) % VIEWS.length;
      controls.enabled = VIEWS[ui.view] === 'orbit';
    },
    zoomIn: () => zoomBy(0.8),
    zoomOut: () => zoomBy(1.25),
    fullscreen: () => void (document.fullscreenElement ? document.exitFullscreen() : stage.requestFullscreen()),
  };
  for (const b of root.querySelectorAll<HTMLElement>('[data-action]')) b.addEventListener('click', () => actions[b.dataset.action!]());
  if (!document.fullscreenEnabled) $('[data-action="fullscreen"]').remove();
  setPaused(ui.paused);

  const params = { wind: 'wind', miss: 'missRate', latency: 'latency' } as const;
  for (const input of root.querySelectorAll<HTMLInputElement>('[data-slider]')) {
    const key = input.dataset.slider as keyof typeof params;
    const sync = () => {
      const v = Number(input.value);
      sim.params[params[key]] = v;
      $(`[data-show="${key}"]`).textContent = key === 'latency' ? `${v} ${labels.frames}` : key === 'wind' ? `${v.toFixed(1)} m/s` : `${Math.round(v * 100)}%`;
    };
    input.addEventListener('input', sync);
    sync();
  }
  for (const input of root.querySelectorAll<HTMLInputElement>('[data-check]')) {
    const key = input.dataset.check!;
    const sync = () => {
      if (key === 'kalman') sim.params.kalman = input.checked;
      else ui[key as 'auto' | 'slow'] = input.checked;
    };
    input.addEventListener('input', sync);
    sync();
  }

  // Joystick and keyboard both take over from the automatic controllers.
  const drive = (forward: number, turn: number) => {
    if (sim.params.controller !== 'manual') setController('manual');
    sim.manual = { v: forward * ROBOT.maxSpeed, w: turn * 3 };
  };
  const stick = $('[data-stick]');
  const knob = $('[data-knob]');
  const moveStick = (e: PointerEvent) => {
    const r = stick.getBoundingClientRect();
    let x = (e.clientX - r.left - r.width / 2) / (r.width / 2);
    let y = (e.clientY - r.top - r.height / 2) / (r.height / 2);
    const n = Math.max(1, Math.hypot(x, y));
    x /= n;
    y /= n;
    knob.style.transform = `translate(${x * 30}px, ${y * 30}px)`;
    drive(-y, -x);
  };
  stick.addEventListener('pointerdown', (e) => {
    stick.setPointerCapture(e.pointerId);
    moveStick(e);
  });
  stick.addEventListener('pointermove', (e) => stick.hasPointerCapture(e.pointerId) && moveStick(e));
  for (const type of ['pointerup', 'pointercancel']) {
    stick.addEventListener(type, () => {
      knob.style.transform = '';
      sim.manual = { v: 0, w: 0 };
    });
  }
  const keys = new Set<string>();
  const KEYS: Record<string, [number, number]> = { KeyW: [1, 0], ArrowUp: [1, 0], KeyS: [-1, 0], ArrowDown: [-1, 0], KeyA: [0, 1], ArrowLeft: [0, 1], KeyD: [0, -1], ArrowRight: [0, -1] };
  const steer = () => {
    let v = 0;
    let w = 0;
    for (const k of keys) {
      v += KEYS[k][0];
      w += KEYS[k][1];
    }
    drive(clamp(v, -1, 1), clamp(w, -1, 1));
  };
  // Only while the 3D view has focus, so the arrow keys still scroll the page elsewhere.
  canvas.addEventListener('keydown', (e) => {
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    const action = { Space: 'drop', KeyC: 'camera', KeyR: 'reset', KeyP: 'pause', Equal: 'zoomIn', Minus: 'zoomOut' }[e.code];
    if (!KEYS[e.code] && !action) return;
    e.preventDefault();
    if (action) {
      if (!e.repeat) actions[action]();
    } else {
      keys.add(e.code);
      steer();
    }
  });
  const keyUp = (code: string) => keys.delete(code) && steer();
  canvas.addEventListener('keyup', (e) => keyUp(e.code));
  canvas.addEventListener('blur', () => {
    if (!keys.size) return;
    keys.clear();
    steer();
  });

  // ---------- rendering ----------
  const drawOverlay = () => {
    const g = overlay;
    g.clearRect(0, 0, IMG, IMG);
    const f = sim.frame;
    if (!f || sim.status !== 'falling') return;
    const box = (b: { u: number; v: number; s: number }, color: string, dash: number[]) => {
      g.strokeStyle = color;
      g.lineWidth = 4;
      g.setLineDash(dash);
      g.strokeRect(b.u - b.s / 2, b.v - b.s / 2, b.s, b.s);
      g.setLineDash([]);
    };
    if (f.detection) box(f.detection, '#22c55e', []);
    if (f.estimate) box(f.estimate, '#f59e0b', [9, 7]);
    g.font = '600 24px sans-serif';
    const tag = labels[f.mode];
    g.fillStyle = f.mode === 'yolo' ? '#22c55e' : f.mode === 'kalman' ? '#f59e0b' : '#cbd5e1';
    g.fillRect(8, 8, g.measureText(tag).width + 18, 34);
    g.fillStyle = '#0b0e16';
    g.fillText(tag, 17, 34);
  };

  const place = (o: THREE.Object3D, b: Body) => {
    o.position.copy(b.translation() as THREE.Vector3);
    o.quaternion.copy(b.rotation() as THREE.Quaternion);
  };
  const focus = new THREE.Vector3();
  const goal = new THREE.Vector3();

  function render(dt: number) {
    place(robot, sim.chassis);
    place(left, sim.wheels.left);
    place(right, sim.wheels.right);
    sim.props.forEach((p, i) => place(propMeshes[i], p.body));
    for (const body of sim.papers) {
      if (!papers.has(body)) {
        const m = buildPaper();
        papers.set(body, m);
        scene.add(m);
      }
      const m = papers.get(body)!;
      place(m, body);
      m.position.y = Math.max(m.position.y, 0.006); // the curl must not sink into the floor
    }
    for (const [body, m] of papers) {
      if (sim.papers.includes(body)) continue;
      scene.remove(m);
      m.geometry.dispose();
      (m.material as THREE.Material).dispose();
      papers.delete(body);
    }

    if (!ui.paused) rotor.rotation.y -= dt * 40;
    robot.updateMatrixWorld();
    const at = (o: THREE.PerspectiveCamera) => {
      o.position.set(ROBOT.camForward, ROBOT.camHeight, 0).applyMatrix4(robot.matrixWorld);
      o.lookAt(goal.set(ROBOT.camForward + Math.cos(ROBOT.camPitch), ROBOT.camHeight + Math.sin(ROBOT.camPitch), 0).applyMatrix4(robot.matrixWorld));
    };
    at(eye);

    const paper = sim.status === 'falling' ? papers.get(sim.paper!) : undefined;
    const ease = 1 - Math.exp(-4 * dt);
    const view = VIEWS[ui.view];
    if (view === 'onboard') at(camera);
    else if (view === 'chase') {
      const h = sim.heading;
      const f = { x: Math.cos(h), z: -Math.sin(h) };
      camera.position.lerp(goal.set(robot.position.x - f.x * 0.6 * ui.zoom, 0.12 + 0.36 * ui.zoom, robot.position.z - f.z * 0.6 * ui.zoom), ease);
      controls.target.lerp(goal.set(robot.position.x + f.x * 0.6, paper ? 0.25 + paper.position.y * 0.3 : 0.15, robot.position.z + f.z * 0.6), ease);
      camera.lookAt(controls.target);
    } else {
      // Keep the robot and the falling sheet in frame.
      if (paper) focus.copy(robot.position).add(paper.position).multiplyScalar(0.5).setY(0.04 + paper.position.y * 0.43);
      else focus.set(robot.position.x + Math.cos(sim.heading) * 0.1, 0.09, robot.position.z - Math.sin(sim.heading) * 0.1);
      const span = paper ? robot.position.distanceTo(paper.position) : 0;
      const distance = (clamp(span * 1.1, 0.85, 2.6) / Math.min(1, camera.aspect * 0.9)) * ui.zoom;
      controls.target.lerp(focus, ease * 0.7);
      if (!orbiting && !holding) camera.position.lerp(goal.copy(controls.target).addScaledVector(viewDir, distance), ease);
      if (controls.enabled) controls.update();
      else camera.lookAt(controls.target);
    }

    const r = canvas.getBoundingClientRect();
    renderer.setViewport(0, 0, r.width, r.height);
    renderer.setScissor(0, 0, r.width, r.height);
    renderer.shadowMap.needsUpdate = true;
    renderer.render(scene, camera);
    const i = inset.getBoundingClientRect();
    const x = i.left - r.left;
    const y = r.bottom - i.bottom;
    renderer.setViewport(x, y, i.width, i.height);
    renderer.setScissor(x, y, i.width, i.height);
    renderer.render(scene, eye);
    drawOverlay();
    out('status').textContent = labels[sim.status];
  }

  let last = 0;
  const frame = (now: number) => {
    const dt = Math.min((now - last) / 1000, 0.05);
    last = now;
    if (!ui.paused) {
      const before = sim.status;
      sim.step(dt * (ui.slow ? 0.3 : 1));
      if (before === 'falling' && sim.status !== 'falling') {
        if (sim.status === 'caught') caught++;
        score();
      }
      const rested = sim.status === 'ready' ? sim.since > 0.6 : sim.status !== 'falling' && sim.since > 1.6 && (sim.atHome || sim.since > 5);
      if (ui.auto && rested) drop();
    }
    render(dt);
  };
  // Draw only while the demo is on screen.
  let visible = false;
  const run = () => {
    last = performance.now();
    renderer.setAnimationLoop(visible && !document.hidden ? frame : null);
  };
  new IntersectionObserver(([e]) => {
    visible = e.isIntersecting;
    run();
  }).observe(stage);
  document.addEventListener('visibilitychange', run);
}

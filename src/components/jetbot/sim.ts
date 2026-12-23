/**
 * RECOBOT in a warehouse, with rigid-body physics (Rapier, WebAssembly).
 * World frame: x forward at start, y up, z to the robot's right. Units are metres.
 */
import RAPIER, { type RigidBody, type RevoluteImpulseJoint, type World } from '@dimforge/rapier3d-compat';
import { clamp, DEFAULTS, PAPER, Perception, PidController, PolicyController, project, ROBOT, type Command, type Frame, type Params } from './pipeline';
import SHAPES from './props.json';

export const ARENA = 2.6; // half-size of the open floor
const H = 1 / 240;

/** Collision shapes: convex hull points of the scanned models. Cans have 16 flat sides, so they come to rest. */
export type PropKind = keyof typeof SHAPES;
type Quat = { x: number; y: number; z: number; w: number };
export type Prop = { kind: PropKind; body: RigidBody; home: V3; turn: Quat };
export type Status = 'ready' | 'falling' | 'caught' | 'missed';

const PROP_COUNT = 40;

export const initPhysics = () => RAPIER.init();

export function mulberry32(seed: number) {
  return () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

type V3 = { x: number; y: number; z: number };
const rotate = (q: Quat, v: V3): V3 => {
  const tx = 2 * (q.y * v.z - q.z * v.y);
  const ty = 2 * (q.z * v.x - q.x * v.z);
  const tz = 2 * (q.x * v.y - q.y * v.x);
  return { x: v.x + q.w * tx + q.y * tz - q.z * ty, y: v.y + q.w * ty + q.z * tx - q.x * tz, z: v.z + q.w * tz + q.x * ty - q.y * tx };
};

export class JetbotSim {
  world: World;
  chassis: RigidBody;
  wheels: { left: RigidBody; right: RigidBody };
  private joints: { left: RevoluteImpulseJoint; right: RevoluteImpulseJoint };
  props: Prop[] = [];
  /** The sheet in play is the last one; earlier misses stay on the floor. */
  papers: RigidBody[] = [];
  params: Params;
  rand: () => number;
  status: Status = 'ready';
  since = 0; // seconds in the current status
  frame: Frame | null = null;
  manual: Command = { v: 0, w: 0 };
  command: Command = { v: 0, w: 0 };
  missDistance = 0;
  private perception = new Perception();
  private pid = new PidController();
  private policy: PolicyController;
  private accum = 0;
  private toppled = 0;
  private rested = 0;
  private control = 0;
  private gust = [0, 0, 0, 0, 0, 0];
  private grab: { body: RigidBody; target: V3; anchor: V3 } | null = null;

  constructor(weights: ArrayLike<number>, params: Params = DEFAULTS, seed = 1, withProps = true) {
    this.params = { ...params };
    this.rand = mulberry32(seed);
    this.policy = new PolicyController(weights);
    const world = (this.world = new RAPIER.World({ x: 0, y: -9.81, z: 0 }));
    world.timestep = H;
    world.integrationParameters.lengthUnit = 0.1;

    const { ColliderDesc, RigidBodyDesc } = RAPIER;
    world.createCollider(ColliderDesc.cuboid(6, 0.1, 6).setTranslation(0, -0.1, 0).setFriction(0.9));
    for (const [x, z, hx, hz] of [[ARENA, 0, 0.05, ARENA], [-ARENA, 0, 0.05, ARENA], [0, ARENA, ARENA, 0.05], [0, -ARENA, ARENA, 0.05]]) {
      world.createCollider(ColliderDesc.cuboid(hx, 0.6, hz).setTranslation(x, 0.6, z).setFriction(0.2));
    }

    // Robot: chassis and basket are one body; two driven wheels and two slippery casters.
    this.chassis = world.createRigidBody(RigidBodyDesc.dynamic().setCanSleep(false).setLinearDamping(0.1).setAngularDamping(0.5));
    const part = (d: InstanceType<typeof ColliderDesc>, x: number, y: number, z: number, mass: number, friction = 0.3) => {
      d.setTranslation(x, y, z).setMass(mass).setFriction(friction);
      if (friction === 0) d.setFrictionCombineRule(RAPIER.CoefficientCombineRule.Min);
      world.createCollider(d, this.chassis);
    };
    part(ColliderDesc.cuboid(0.07, 0.025, 0.045), 0, 0.06, 0, 0.7);
    part(ColliderDesc.ball(0.012), -0.06, 0.0125, 0, 0.01, 0);
    part(ColliderDesc.ball(0.01), ROBOT.basketCenter - 0.05, 0.0105, 0, 0.01, 0);
    const b = ROBOT.basketSize / 2;
    const wallH = (ROBOT.basketRim - ROBOT.basketFloor) / 2;
    const c = ROBOT.basketCenter;
    part(ColliderDesc.cuboid(b, 0.003, b), c, ROBOT.basketFloor, 0, 0.03, 0.8);
    for (const [x, z, hx, hz] of [[c + b, 0, 0.003, b], [c - b, 0, 0.003, b], [c, b, b, 0.003], [c, -b, b, 0.003]]) {
      part(ColliderDesc.cuboid(hx, wallH, hz), x, ROBOT.basketFloor + wallH, z, 0.01, 0.1);
    }
    const wheel = (side: number) => {
      const z = (side * ROBOT.wheelBase) / 2;
      const body = world.createRigidBody(RigidBodyDesc.dynamic().setTranslation(0, ROBOT.wheelRadius, z).setCanSleep(false));
      world.createCollider(ColliderDesc.ball(ROBOT.wheelRadius).setMass(0.04).setFriction(1.6), body);
      const joint = world.createImpulseJoint(
        RAPIER.JointData.revolute({ x: 0, y: ROBOT.wheelRadius, z }, { x: 0, y: 0, z: 0 }, { x: 0, y: 0, z: 1 }),
        this.chassis,
        body,
        true,
      ) as RevoluteImpulseJoint;
      joint.setContactsEnabled(false);
      joint.configureMotorModel(RAPIER.MotorModel.ForceBased);
      return { body, joint };
    };
    const left = wheel(-1);
    const right = wheel(1);
    this.wheels = { left: left.body, right: right.body };
    this.joints = { left: left.joint, right: right.joint };

    if (withProps) this.scatter();
  }

  /** Litter the floor, sparse near the robot and denser towards the shelves. */
  private scatter() {
    const { ColliderDesc, RigidBodyDesc } = RAPIER;
    const r = mulberry32(11);
    const kinds = Object.keys(SHAPES) as PropKind[];
    const lim = ARENA - 0.25;
    for (let tries = 0; this.props.length < PROP_COUNT && tries < 2000; tries++) {
      const x = (r() * 2 - 1) * lim;
      const z = (r() * 2 - 1) * lim;
      const d = Math.hypot(x, z);
      if (d < 1.15 || r() > (d - 0.9) / 1.4 || this.props.some((p) => Math.hypot(p.home.x - x, p.home.z - z) < 0.24)) continue;
      const kind = kinds[this.props.length % kinds.length];
      const points = SHAPES[kind];
      const yaw = r() * Math.PI * 2;
      const lying = r() < 0.4 ? Math.SQRT1_2 : 0; // some have fallen over
      const c = Math.cos(yaw / 2);
      const s = Math.sin(yaw / 2);
      const up = lying ? Math.SQRT1_2 : 1;
      const turn = { x: lying * c, y: up * s, z: -lying * s, w: up * c };
      let low = 0;
      for (let i = 0; i < points.length; i += 3) low = Math.max(low, -rotate(turn, { x: points[i], y: points[i + 1], z: points[i + 2] }).y);
      const home = { x, y: low + 0.002, z };
      const body = this.world.createRigidBody(RigidBodyDesc.dynamic().setTranslation(x, home.y, z).setRotation(turn).setLinearDamping(0.4).setAngularDamping(1));
      const collider = ColliderDesc.convexHull(new Float32Array(points))!;
      this.world.createCollider(collider.setMass(0.05).setFriction(0.5).setRestitution(0.1), body); // empty packaging
      this.props.push({ kind, body, home, turn });
    }
  }

  get paper(): RigidBody | undefined {
    return this.papers[this.papers.length - 1];
  }
  get heading() {
    const f = rotate(this.chassis.rotation(), { x: 1, y: 0, z: 0 });
    return Math.atan2(-f.z, f.x);
  }

  reset() {
    this.clearPapers();
    this.release();
    this.placeRobot(0, 0, 0);
    for (const p of this.props) {
      this.place(p.body, p.home, 0);
      p.body.setRotation(p.turn, true);
    }
    this.command = { v: 0, w: 0 };
    this.frame = null;
    this.setStatus('ready');
  }

  private place(body: RigidBody, at: V3, heading: number) {
    const still = { x: 0, y: 0, z: 0 };
    body.setTranslation(at, true);
    body.setRotation({ x: 0, y: Math.sin(heading / 2), z: 0, w: Math.cos(heading / 2) }, true);
    body.setLinvel(still, true);
    body.setAngvel(still, true);
  }
  private placeRobot(x: number, z: number, heading: number) {
    const lim = ARENA - 0.35;
    const o = { x: clamp(x, -lim, lim), z: clamp(z, -lim, lim) };
    const side = ROBOT.wheelBase / 2;
    this.place(this.chassis, { ...o, y: 0 }, heading);
    for (const [wheel, k] of [[this.wheels.left, -side], [this.wheels.right, side]] as const) {
      this.place(wheel, { x: o.x + k * Math.sin(heading), y: ROBOT.wheelRadius, z: o.z + k * Math.cos(heading) }, heading);
    }
  }
  /** A visitor can drag the robot onto its side; put it back on its wheels after a moment. */
  private selfRight(dt: number) {
    const upright = rotate(this.chassis.rotation(), { x: 0, y: 1, z: 0 }).y > 0.8;
    this.toppled = upright || this.grab ? 0 : this.toppled + dt;
    if (this.toppled < 1.2) return;
    const o = this.chassis.translation();
    this.placeRobot(o.x, o.z, this.heading);
  }

  clearPapers() {
    for (const p of this.papers) this.world.removeRigidBody(p);
    this.papers = [];
  }

  private setStatus(s: Status) {
    this.status = s;
    this.since = 0;
  }

  /** Drop a sheet somewhere in front of the robot. */
  drop() {
    if (this.status === 'caught' && this.paper) this.world.removeRigidBody(this.papers.pop()!); // empty the basket
    while (this.papers.length > 5) this.world.removeRigidBody(this.papers.shift()!);
    const r = this.rand;
    const ahead = 0.75 + r() * 0.8;
    const side = (r() - 0.5) * 0.8;
    const p = this.chassis.translation();
    const th = this.heading;
    const lim = ARENA - 0.35;
    const x = clamp(p.x + ahead * Math.cos(th) - side * Math.sin(th), -lim, lim);
    const z = clamp(p.z - ahead * Math.sin(th) - side * Math.cos(th), -lim, lim);
    const a = r() * Math.PI * 2;
    const tilt = 0.1 + r() * 0.3;
    const body = this.world.createRigidBody(
      RAPIER.RigidBodyDesc.dynamic()
        .setTranslation(x, PAPER.height, z)
        .setRotation({ x: Math.sin(tilt / 2) * Math.cos(a), y: 0, z: Math.sin(tilt / 2) * Math.sin(a), w: Math.cos(tilt / 2) })
        .setCcdEnabled(true),
    );
    this.world.createCollider(RAPIER.ColliderDesc.cuboid(PAPER.size / 2, 0.0015, PAPER.size / 2).setMass(PAPER.mass).setFriction(0.6), body);
    this.papers.push(body);
    this.gust = [0.5 + r() * 0.6, 0.5 + r() * 0.6, r() * 6.3, r() * 6.3, 0.5 + r() * 0.5, 0.5 + r() * 0.5];
    this.perception.reset();
    this.pid.reset();
    this.policy.reset();
    this.frame = null;
    this.setStatus('falling');
  }

  /** Air drag on four quarters of the sheet. Tilting makes it glide and swing like real paper. */
  private air(body: RigidBody) {
    const p = body.translation();
    const q = body.rotation();
    const vel = body.linvel();
    // Drafts: a slow, swinging horizontal wind.
    const [f1, f2, p1, p2, a1, a2] = this.gust;
    const wind = this.status === 'falling' ? this.params.wind : 0;
    const v = {
      x: vel.x - wind * a1 * Math.sin(6.283 * f1 * this.since + p1),
      y: vel.y,
      z: vel.z - wind * a2 * Math.sin(6.283 * f2 * this.since + p2),
    };
    const w = body.angvel();
    const n = rotate(q, { x: 0, y: 1, z: 0 });
    const area = (PAPER.size * PAPER.size) / 4;
    body.resetForces(true);
    body.resetTorques(true);
    for (const [sx, sz] of [[1, 1], [1, -1], [-1, 1], [-1, -1]]) {
      const r = rotate(q, { x: (sx * PAPER.size) / 4, y: 0, z: (sz * PAPER.size) / 4 });
      const u = { x: v.x + w.y * r.z - w.z * r.y, y: v.y + w.z * r.x - w.x * r.z, z: v.z + w.x * r.y - w.y * r.x };
      const vn = u.x * n.x + u.y * n.y + u.z * n.z;
      const normal = -0.5 * 1.2 * 1.6 * area * Math.abs(vn) * vn;
      const speed = Math.hypot(u.x, u.y, u.z);
      const skin = -0.5 * 1.2 * 1.5 * area * speed;
      body.addForceAtPoint(
        { x: normal * n.x + skin * u.x, y: normal * n.y + skin * u.y, z: normal * n.z + skin * u.z },
        { x: p.x + r.x, y: p.y + r.y, z: p.z + r.z },
        true,
      );
    }
  }

  /** Position in the robot frame: forward, left, up. */
  toRobot(p: V3) {
    const o = this.chassis.translation();
    const c = Math.cos(this.heading);
    const s = Math.sin(this.heading);
    const dx = p.x - o.x;
    const dz = p.z - o.z;
    return { f: dx * c - dz * s, l: -dx * s - dz * c, up: p.y - o.y };
  }

  /** Between drops the robot turns to face the middle of the floor and drives back if it strayed. */
  private goHome(): Command {
    const p = this.toRobot({ x: 0, y: 0, z: 0 });
    const far = Math.hypot(p.f, p.l) > 0.35;
    const bearing = Math.atan2(p.l, p.f);
    if (!far) return { v: 0, w: 0 };
    return { v: Math.abs(bearing) < 0.5 ? clamp(Math.hypot(p.f, p.l), 0, 0.6) : 0, w: clamp(3 * bearing, -3, 3) };
  }
  get atHome() {
    const o = this.chassis.translation();
    return Math.hypot(o.x, o.z) < 0.45;
  }

  private think() {
    const dt = 1 / this.frameRate;
    this.selfRight(dt);
    const paper = this.paper;
    if (this.status === 'falling' && paper) {
      const p = this.toRobot(paper.translation());
      this.frame = this.perception.update(project(p.f, p.l, p.up), this.params, this.rand);
    }
    const mode = this.params.controller;
    if (mode === 'manual') this.command = this.manual;
    else if (this.status === 'falling' && this.frame) {
      this.command = mode === 'pid' ? this.pid.command(this.frame, dt) : this.policy.command(this.frame, this.perception.unseen);
    } else this.command = this.since > 0.8 && this.status !== 'ready' ? this.goHome() : { v: 0, w: 0 };
    const { v, w } = this.command;
    const spin = (side: number) => -(v + (side * w * ROBOT.wheelBase) / 2) / ROBOT.wheelRadius;
    this.joints.left.configureMotorVelocity(spin(-1), 0.02);
    this.joints.right.configureMotorVelocity(spin(1), 0.02);
  }
  get frameRate() {
    return this.params.kalman ? 25 : 20;
  }

  private judge() {
    const paper = this.paper;
    if (this.status !== 'falling' || !paper) return;
    const p = this.toRobot(paper.translation());
    const df = p.f - ROBOT.basketCenter;
    if (p.up < ROBOT.basketRim + 0.02) {
      const inside = Math.abs(df) < ROBOT.basketSize / 2 && Math.abs(p.l) < ROBOT.basketSize / 2;
      this.missDistance = Math.hypot(df, p.l);
      if (inside) this.setStatus('caught');
      else if (p.up < 0.03) this.setStatus('missed');
    }
    // It can also come to rest on a box, or on the robot itself.
    if (this.status === 'falling') {
      const v = paper.linvel();
      this.rested = Math.hypot(v.x, v.y, v.z) < 0.05 ? this.rested + H : 0;
      if (this.rested > 0.4 || this.since > 8) this.setStatus('missed');
    }
  }

  step(dt: number) {
    this.accum += dt;
    while (this.accum >= H) {
      this.accum -= H;
      this.since += H;
      this.control += H;
      if (this.control >= 1 / this.frameRate) {
        this.control = 0;
        this.think();
      }
      const paper = this.paper;
      if (paper && !paper.isSleeping()) this.air(paper);
      if (this.grab) this.pull();
      this.world.step();
      this.judge();
    }
  }

  // Dragging: a spring pulls the grabbed point towards the pointer.
  hold(body: RigidBody, point: V3) {
    const q = body.rotation();
    const o = body.translation();
    this.grab = { body, target: point, anchor: rotate({ x: -q.x, y: -q.y, z: -q.z, w: q.w }, { x: point.x - o.x, y: point.y - o.y, z: point.z - o.z }) };
  }
  moveHold(target: V3) {
    if (this.grab) this.grab.target = target;
  }
  release() {
    this.grab = null;
  }
  private pull() {
    const { body, target, anchor } = this.grab!;
    if (!body.isValid()) return this.release();
    const r = rotate(body.rotation(), anchor);
    const o = body.translation();
    const v = body.linvel();
    const m = body.mass();
    const k = 160 * m * H;
    const c = 18 * m * H;
    body.applyImpulseAtPoint(
      { x: k * (target.x - o.x - r.x) - c * v.x, y: k * (target.y - o.y - r.y) - c * v.y + 9.81 * m * H, z: k * (target.z - o.z - r.z) - c * v.z },
      { x: o.x + r.x, y: o.y + r.y, z: o.z + r.z },
      true,
    );
  }
}

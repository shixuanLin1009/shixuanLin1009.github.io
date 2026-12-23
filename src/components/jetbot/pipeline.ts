/**
 * What runs on the robot: a (simulated) detector, a Kalman filter and two controllers.
 * Plain math, no physics or rendering, so training and the page share the same code.
 */
export const IMG = 320;
const HALF = IMG / 2;
export const FOV = (62 * Math.PI) / 180;
export const FOCAL = HALF / Math.tan(FOV / 2);

export const ROBOT = {
  camForward: 0.05,
  camHeight: 0.125,
  camPitch: (40 * Math.PI) / 180,
  wheelRadius: 0.033,
  wheelBase: 0.12,
  basketCenter: 0.19,
  basketSize: 0.2, // 200 × 200 × 75 mm, as in the printed design
  basketFloor: 0.022,
  basketRim: 0.097,
  maxSpeed: 0.8, // faster than the real JetBot, so one attempt stays short
  maxTurn: 5,
};
export const PAPER = { size: 0.12, height: 2.2, mass: 0.0012 };

export type ControllerId = 'pid' | 'policy' | 'manual';
export type Params = { controller: ControllerId; kalman: boolean; missRate: number; latency: number; wind: number };
export const DEFAULTS: Params = { controller: 'policy', kalman: true, missRate: 0.2, latency: 2, wind: 0.3 };

export type Box = { u: number; v: number; s: number };
export type Command = { v: number; w: number };
export type Frame = {
  index: number;
  mode: 'yolo' | 'kalman' | 'none';
  detection: Box | null;
  estimate: Box | null;
  velocity: { u: number; v: number } | null;
};

export const clamp = (x: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, x));

/** Pinhole projection of a point given in the robot frame (forward, left, up). */
export function project(f: number, l: number, up: number): Box | null {
  const fwd = f - ROBOT.camForward;
  const h = up - ROBOT.camHeight;
  const c = Math.cos(ROBOT.camPitch);
  const s = Math.sin(ROBOT.camPitch);
  const depth = fwd * c + h * s;
  if (depth < 0.03) return null;
  const size = (FOCAL * PAPER.size) / Math.hypot(fwd, l, h);
  const u = HALF - (FOCAL * l) / depth;
  const v = HALF - (FOCAL * (h * c - fwd * s)) / depth;
  const m = size / 3;
  return u < -m || u > IMG + m || v < -m || v > IMG + m ? null : { u, v, s: size };
}

/** Constant-velocity Kalman filter. The image axes are independent, so it is two 2-state filters. */
class AxisFilter {
  x = 0;
  d = 0;
  p = [16, 0, 100]; // P00, P01, P11
  reset(z: number) {
    this.x = z;
    this.d = 0;
    this.p = [16, 0, 100];
  }
  predict() {
    this.x += this.d;
    const [a, b, c] = this.p;
    this.p = [a + 2 * b + c + 0.5, b + c, c + 2];
  }
  update(z: number) {
    const [a, b, c] = this.p;
    const s = a + 16;
    const k = [a / s, b / s];
    const e = z - this.x;
    this.x += k[0] * e;
    this.d += k[1] * e;
    this.p = [(1 - k[0]) * a, (1 - k[0]) * b, c - k[1] * b];
  }
}

/** Detector + tracker. The real robot runs YOLOv5n on even frames and the filter on odd ones. */
export class Perception {
  private fu = new AxisFilter();
  private fv = new AxisFilter();
  private pending: (Box | null)[] = [];
  private size = 0;
  private last: Box | null = null;
  private index = 0;
  tracking = false;
  unseen = 99;

  reset() {
    this.pending = [];
    this.last = null;
    this.tracking = false;
    this.unseen = 99;
    this.index = 0;
  }

  update(truth: Box | null, params: Params, rand: () => number): Frame {
    const index = this.index++;
    const yolo = !params.kalman || index % 2 === 0;
    const gauss = () => Math.sqrt(-2 * Math.log(rand() + 1e-12)) * Math.cos(2 * Math.PI * rand());
    const captured =
      yolo && truth && rand() >= params.missRate
        ? { u: truth.u + gauss() * 4, v: truth.v + gauss() * 4, s: Math.max(4, truth.s * (1 + gauss() * 0.06)) }
        : null;
    this.pending.push(captured);
    let detection: Box | null = null;
    while (this.pending.length > params.latency) detection = this.pending.shift() ?? detection;

    this.unseen = detection ? 0 : this.unseen + 1;
    if (!params.kalman) {
      if (detection) this.last = detection;
      const estimate = this.unseen <= 3 ? this.last : null;
      return { index, mode: estimate ? 'yolo' : 'none', detection, estimate, velocity: null };
    }
    if (detection && !this.tracking) {
      this.fu.reset(detection.u);
      this.fv.reset(detection.v);
      this.size = detection.s;
      this.tracking = true;
    } else if (this.tracking) {
      this.fu.predict();
      this.fv.predict();
      if (detection) {
        this.fu.update(detection.u);
        this.fv.update(detection.v);
        this.size += (detection.s - this.size) * 0.5;
      }
    }
    if (this.unseen > 12) this.tracking = false;
    if (!this.tracking) return { index, mode: 'none', detection, estimate: null, velocity: null };
    // The filter lags by the detection delay; predict forward to now.
    const n = params.latency;
    return {
      index,
      mode: detection ? 'yolo' : 'kalman',
      detection,
      estimate: { u: this.fu.x + this.fu.d * n, v: this.fv.x + this.fv.d * n, s: this.size },
      velocity: { u: this.fu.d, v: this.fv.d },
    };
  }
}

/** Back-project a box to a position in the robot frame, using its size as range. */
export function locate(b: Box) {
  const range = (FOCAL * PAPER.size) / Math.max(b.s, 1);
  const x = (b.u - HALF) / FOCAL;
  const y = (HALF - b.v) / FOCAL;
  const k = range / Math.hypot(x, y, 1);
  const c = Math.cos(ROBOT.camPitch);
  const s = Math.sin(ROBOT.camPitch);
  return { f: k * (c - y * s) + ROBOT.camForward, l: -k * x, up: k * (s + y * c) + ROBOT.camHeight };
}

/** RECOBOT's controller: PID on the horizontal pixel error, distance from the box size. */
export class PidController {
  private integral = 0;
  private prev = 0;
  reset() {
    this.integral = this.prev = 0;
  }
  command(frame: Frame, dt: number): Command {
    if (!frame.estimate) {
      this.prev = 0;
      this.integral *= 0.9;
      return { v: 0, w: 0 };
    }
    const e = (HALF - frame.estimate.u) / HALF;
    this.integral = clamp(this.integral + e * dt, -1, 1);
    const d = (e - this.prev) / dt;
    this.prev = e;
    return {
      v: clamp(1.8 * (locate(frame.estimate).f - ROBOT.basketCenter) * Math.max(0, 1 - Math.abs(e)), -0.3, ROBOT.maxSpeed),
      w: clamp(2.6 * e + 0.4 * this.integral + 0.25 * d, -ROBOT.maxTurn, ROBOT.maxTurn),
    };
  }
}

export const LAYERS = [11, 24, 24, 2];
export const paramCount = LAYERS.slice(1).reduce((sum, n, i) => sum + n * (LAYERS[i] + 1), 0);

/** Forward pass of a tanh MLP whose weights are one flat array. */
export function mlp(weights: ArrayLike<number>, input: number[]): number[] {
  let x = input;
  let k = 0;
  for (let layer = 1; layer < LAYERS.length; layer++) {
    const out: number[] = [];
    for (let j = 0; j < LAYERS[layer]; j++) {
      let sum = weights[k++];
      for (let i = 0; i < x.length; i++) sum += weights[k++] * x[i];
      out.push(Math.tanh(sum));
    }
    x = out;
  }
  return x;
}

/** Learned controller. It sees exactly what the PID controller sees, plus a short memory. */
export class PolicyController {
  private last = [0, 0, 0];
  private action = [0, 0];
  constructor(private weights: ArrayLike<number>) {}
  reset() {
    this.last = [0, 0, 0];
    this.action = [0, 0];
  }
  command(frame: Frame, unseen: number): Command {
    let vel = [0, 0];
    if (frame.estimate) {
      const p = locate(frame.estimate);
      this.last = [clamp(p.f - ROBOT.basketCenter, -1.5, 2.5), clamp(p.l, -1.5, 1.5), clamp(p.up, 0, 2.5)];
      if (frame.velocity) vel = [frame.velocity.u / 10, frame.velocity.v / 10];
    }
    const [f, l, up] = this.last;
    const obs = [f, l, up - 1, Math.atan2(l, Math.max(f + ROBOT.basketCenter, 0.05)), clamp(vel[0], -3, 3), clamp(vel[1], -3, 3), frame.estimate ? 1 : 0, Math.min(unseen, 25) / 25, this.action[0], this.action[1], f / (up + 0.2)];
    this.action = mlp(this.weights, obs);
    return { v: this.action[0] * ROBOT.maxSpeed, w: this.action[1] * ROBOT.maxTurn };
  }
}

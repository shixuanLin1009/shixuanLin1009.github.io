/**
 * RECOBOT in the browser: a sheet of paper falls, a JetBot with a basket tries to
 * catch it using the same pipeline as the real robot.
 *
 *   camera image → YOLO (even frames) / Kalman prediction (odd frames)
 *                → PID on the horizontal pixel error (steering)
 *                → bbox-driven distance control (forward speed)
 *
 * Detection is simulated: the paper is projected into a 320×320 robot camera and
 * "YOLO" returns that box with pixel noise and random misses. Everything here is
 * plain math so it can run headless (for tuning) and drive the three.js view.
 *
 * Ground frame: x forward at start, y to the left, z up. Heading θ is CCW from x.
 */

export const IMG = 320;
const HALF = IMG / 2;
const H_FOV = (62 * Math.PI) / 180;
export const FOCAL = HALF / Math.tan(H_FOV / 2);

export const ROBOT = {
  camForward: 0.05, // camera ahead of the wheel axle (m)
  camHeight: 0.12,
  camPitch: (40 * Math.PI) / 180,
  wheelBase: 0.12,
  basketCenter: 0.2, // basket centre ahead of the axle
  basketSize: 0.2, // 200 × 200 mm, as in the 3D-printed design
  basketRim: 0.09,
  maxSpeed: 0.7, // m/s (scaled up from the real JetBot for a short demo)
  maxTurn: 4, // rad/s
};

export const PAPER = { size: 0.15, startHeight: 2.2, terminal: 0.85 };

export type Params = {
  kalman: boolean;
  missRate: number; // 0–1, chance that YOLO misses a visible target
  noise: number; // detection noise, px
  latency: number; // frames between capture and the YOLO result
  kp: number;
  ki: number;
  kd: number;
};

export const DEFAULTS: Params = { kalman: true, missRate: 0.2, noise: 4, latency: 2, kp: 2.6, ki: 0.4, kd: 0.25 };

export type Box = { u: number; v: number; s: number };
export type Status = 'idle' | 'falling' | 'caught' | 'missed';

export type Frame = {
  index: number;
  mode: 'yolo' | 'kalman' | 'none';
  detection: Box | null; // what YOLO returned this frame
  estimate: Box | null; // what the controller acted on
  velocity: { u: number; v: number } | null; // Kalman velocity, px/frame
  truth: Box | null; // true projection (for drawing only)
  error: number; // normalised horizontal error, -1…1
  distance: number | null; // estimated ground distance to target (m)
  v: number;
  w: number;
};

function mulberry32(seed: number) {
  return () => {
    seed |= 0;
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Constant-velocity Kalman filter in image space, state (u, v, du, dv). */
class Kalman {
  x = [0, 0, 0, 0];
  P = [
    [100, 0, 0, 0],
    [0, 100, 0, 0],
    [0, 0, 100, 0],
    [0, 0, 0, 100],
  ];
  q = 2;
  r = 16;

  reset(u: number, v: number) {
    this.x = [u, v, 0, 0];
    this.P = [
      [this.r, 0, 0, 0],
      [0, this.r, 0, 0],
      [0, 0, 100, 0],
      [0, 0, 0, 100],
    ];
  }

  predict() {
    const [u, v, du, dv] = this.x;
    this.x = [u + du, v + dv, du, dv];
    const P = this.P;
    // P = F P Fᵀ + Q with F = [[I, I], [0, I]] (dt = 1 frame)
    const n = [
      [P[0][0] + P[2][0] + P[0][2] + P[2][2], P[0][1] + P[2][1] + P[0][3] + P[2][3], P[0][2] + P[2][2], P[0][3] + P[2][3]],
      [P[1][0] + P[3][0] + P[1][2] + P[3][2], P[1][1] + P[3][1] + P[1][3] + P[3][3], P[1][2] + P[3][2], P[1][3] + P[3][3]],
      [P[2][0] + P[2][2], P[2][1] + P[2][3], P[2][2], P[2][3]],
      [P[3][0] + P[3][2], P[3][1] + P[3][3], P[3][2], P[3][3]],
    ];
    for (let i = 0; i < 4; i++) n[i][i] += i < 2 ? this.q * 0.25 : this.q;
    this.P = n;
  }

  /** Measurement update for (u, v); H picks the first two state entries. */
  update(u: number, v: number) {
    const P = this.P;
    const S = [
      [P[0][0] + this.r, P[0][1]],
      [P[1][0], P[1][1] + this.r],
    ];
    const det = S[0][0] * S[1][1] - S[0][1] * S[1][0];
    const Si = [
      [S[1][1] / det, -S[0][1] / det],
      [-S[1][0] / det, S[0][0] / det],
    ];
    const K = P.map((row) => [row[0] * Si[0][0] + row[1] * Si[1][0], row[0] * Si[0][1] + row[1] * Si[1][1]]);
    const y = [u - this.x[0], v - this.x[1]];
    this.x = this.x.map((xi, i) => xi + K[i][0] * y[0] + K[i][1] * y[1]);
    this.P = P.map((row, i) => row.map((pij, j) => pij - K[i][0] * P[0][j] - K[i][1] * P[1][j]));
  }
}

export class RecobotSim {
  params: Params;
  rand: () => number;

  // robot
  x = 0;
  y = 0;
  theta = 0;
  v = 0;
  w = 0;

  // paper
  p = { x: 0, y: 0, z: 0 };
  pv = { x: 0, y: 0, z: 0 };
  tilt = { a: 0, b: 0 };
  flutter = { f1: 1, f2: 1, ph1: 0, ph2: 0, amp: 0, wind: { x: 0, y: 0 } };
  local = { f: 0, l: 0 }; // paper position in the basket once caught

  status: Status = 'idle';
  t = 0;
  frameIndex = 0;
  ctrlAccum = 0;
  frame: Frame | null = null;

  kf = new Kalman();
  tracking = false;
  lastBox: Box | null = null;
  sizeEst = 0;
  sinceSeen = 0;
  integral = 0;
  prevError = 0;
  pending: (Box | null)[] = [];

  constructor(params: Params = DEFAULTS, seed = 7) {
    this.params = { ...params };
    this.rand = mulberry32(seed);
  }

  get frameRate() {
    // With the filter, YOLO runs on every other frame and the loop reaches 25 FPS;
    // without it, YOLO runs every frame and the loop drops to 20 FPS.
    return this.params.kalman ? 25 : 20;
  }

  /** Put the robot back at the origin and drop a new sheet somewhere ahead of it. */
  drop() {
    this.x = 0;
    this.y = 0;
    this.theta = 0;
    this.v = 0;
    this.w = 0;
    const r = this.rand;
    const ahead = 0.9 + r() * 0.7;
    const side = (r() - 0.5) * 0.9;
    this.p = { x: ahead, y: side, z: PAPER.startHeight };
    this.pv = { x: 0, y: 0, z: 0 };
    const windDir = r() * Math.PI * 2;
    const wind = 0.05 + r() * 0.12;
    this.flutter = {
      f1: 0.7 + r() * 0.6,
      f2: 0.6 + r() * 0.6,
      ph1: r() * Math.PI * 2,
      ph2: r() * Math.PI * 2,
      amp: 0.3 + r() * 0.25,
      wind: { x: Math.cos(windDir) * wind, y: Math.sin(windDir) * wind },
    };
    this.status = 'falling';
    this.t = 0;
    this.frameIndex = 0;
    this.ctrlAccum = 0;
    this.tracking = false;
    this.lastBox = null;
    this.sinceSeen = 0;
    this.integral = 0;
    this.prevError = 0;
    this.pending = [];
    this.frame = null;
  }

  /** Advance the simulation by dt seconds (physics at a fixed sub-step). */
  step(dt: number) {
    if (this.status === 'idle') return;
    const h = 1 / 200;
    for (let s = dt; s > 1e-9; s -= h) this.physics(Math.min(h, s));
  }

  private physics(h: number) {
    this.t += h;
    if (this.status === 'falling') {
      // Paper: quadratic drag gives a terminal fall speed; the horizontal velocity
      // relaxes towards wind plus a slow flutter, which makes the path swing.
      const g = 9.81;
      const k = g / (PAPER.terminal * PAPER.terminal);
      this.pv.z += (-g + k * this.pv.z * this.pv.z) * h;
      const f = this.flutter;
      const tx = f.wind.x + f.amp * Math.sin(2 * Math.PI * f.f1 * this.t + f.ph1);
      const ty = f.wind.y + f.amp * Math.cos(2 * Math.PI * f.f2 * this.t + f.ph2);
      this.pv.x += (tx - this.pv.x) * Math.min(1, h * 3);
      this.pv.y += (ty - this.pv.y) * Math.min(1, h * 3);
      this.p.x += this.pv.x * h;
      this.p.y += this.pv.y * h;
      this.p.z += this.pv.z * h;
      this.tilt = { a: 0.5 * Math.sin(2 * Math.PI * f.f1 * this.t + f.ph1), b: 0.4 * Math.cos(2 * Math.PI * f.f2 * this.t + f.ph2) };

      if (this.p.z <= ROBOT.basketRim) this.land();
    }

    // Control loop at the camera frame rate
    this.ctrlAccum += h;
    const period = 1 / this.frameRate;
    if (this.ctrlAccum >= period) {
      this.ctrlAccum -= period;
      if (this.status === 'falling') this.control();
      else {
        this.v *= 0.8;
        this.w *= 0.8;
      }
    }

    // Differential-drive kinematics
    this.theta += this.w * h;
    this.x += this.v * Math.cos(this.theta) * h;
    this.y += this.v * Math.sin(this.theta) * h;

    if (this.status === 'caught') {
      const c = Math.cos(this.theta);
      const s = Math.sin(this.theta);
      this.p.x = this.x + c * this.local.f - s * this.local.l;
      this.p.y = this.y + s * this.local.f + c * this.local.l;
    }
  }

  private land() {
    const { f, l } = this.toRobot(this.p.x, this.p.y);
    const half = ROBOT.basketSize / 2;
    if (Math.abs(f - ROBOT.basketCenter) < half && Math.abs(l) < half) {
      this.status = 'caught';
      this.local = { f, l };
      this.p.z = 0.03;
    } else {
      this.status = 'missed';
      this.p.z = 0.001;
    }
    this.tilt = { a: 0, b: 0 };
  }

  toRobot(px: number, py: number) {
    const dx = px - this.x;
    const dy = py - this.y;
    const c = Math.cos(this.theta);
    const s = Math.sin(this.theta);
    return { f: dx * c + dy * s, l: -dx * s + dy * c };
  }

  /** Project the paper into the robot camera. Returns null when it is out of view. */
  project(): Box | null {
    const { f, l } = this.toRobot(this.p.x, this.p.y);
    const fwd = f - ROBOT.camForward;
    const up = this.p.z - ROBOT.camHeight;
    const cp = Math.cos(ROBOT.camPitch);
    const sp = Math.sin(ROBOT.camPitch);
    const zc = fwd * cp + up * sp;
    const yc = -fwd * sp + up * cp;
    const xc = -l;
    if (zc < 0.05) return null;
    const u = HALF + (FOCAL * xc) / zc;
    const v = HALF - (FOCAL * yc) / zc;
    const dist = Math.hypot(fwd, l, up);
    const s = (FOCAL * PAPER.size) / dist;
    if (u < -s / 3 || u > IMG + s / 3 || v < -s / 3 || v > IMG + s / 3) return null;
    return { u, v, s };
  }

  /** Back-project a box to the target's horizontal distance ahead of the camera. */
  groundDistance(b: Box) {
    const r = (FOCAL * PAPER.size) / Math.max(b.s, 1);
    const xc = (b.u - HALF) / FOCAL;
    const yc = (HALF - b.v) / FOCAL;
    const n = Math.hypot(xc, yc, 1);
    const cp = Math.cos(ROBOT.camPitch);
    const sp = Math.sin(ROBOT.camPitch);
    const zc = (r * 1) / n;
    const y = (r * yc) / n;
    return zc * cp - y * sp; // forward component
  }

  private control() {
    const P = this.params;
    const r = this.rand;
    const index = this.frameIndex++;
    const truth = this.project();
    const yoloFrame = !P.kalman || index % 2 === 0;

    // YOLO sees the current frame, but its result arrives `latency` frames later.
    let captured: Box | null = null;
    if (yoloFrame && truth && r() >= P.missRate) {
      const gauss = () => Math.sqrt(-2 * Math.log(r() + 1e-12)) * Math.cos(2 * Math.PI * r());
      captured = { u: truth.u + gauss() * P.noise, v: truth.v + gauss() * P.noise, s: Math.max(4, truth.s * (1 + gauss() * 0.06)) };
    }
    this.pending.push(captured);
    const detection = this.pending.length > P.latency ? (this.pending.shift() ?? null) : null;

    let estimate: Box | null = null;
    let velocity: { u: number; v: number } | null = null;
    let mode: Frame['mode'] = yoloFrame ? 'yolo' : 'kalman';

    if (P.kalman) {
      if (detection) {
        if (!this.tracking) {
          this.kf.reset(detection.u, detection.v);
          this.tracking = true;
          this.sizeEst = detection.s;
        } else {
          this.kf.predict();
          this.kf.update(detection.u, detection.v);
          this.sizeEst += (detection.s - this.sizeEst) * 0.5;
        }
        this.sinceSeen = 0;
      } else if (this.tracking) {
        this.kf.predict();
        this.sinceSeen++;
        mode = 'kalman';
      }
      if (this.tracking && this.sinceSeen > 12) this.tracking = false;
      if (this.tracking) {
        // The filter state lags by the detection latency; predict it forward to now.
        const ahead = P.latency;
        estimate = { u: this.kf.x[0] + this.kf.x[2] * ahead, v: this.kf.x[1] + this.kf.x[3] * ahead, s: this.sizeEst };
        velocity = { u: this.kf.x[2], v: this.kf.x[3] };
      }
    } else {
      // No filter: act on the latest detection and hold it for a few frames.
      if (detection) {
        this.lastBox = detection;
        this.sinceSeen = 0;
      } else this.sinceSeen++;
      if (this.lastBox && this.sinceSeen <= 3) estimate = this.lastBox;
    }
    if (!estimate) mode = detection ? mode : 'none';

    let error = 0;
    let distance: number | null = null;
    let v = 0;
    let w = 0;
    const dt = 1 / this.frameRate;
    if (estimate) {
      // Steering: PID on the horizontal pixel error (target left of centre → turn left).
      error = (HALF - estimate.u) / HALF;
      this.integral = Math.max(-1, Math.min(1, this.integral + error * dt));
      const deriv = (error - this.prevError) / dt;
      this.prevError = error;
      w = P.kp * error + P.ki * this.integral + P.kd * deriv;

      // Forward speed: drive until the target sits over the basket.
      distance = this.groundDistance(estimate);
      const target = ROBOT.basketCenter - ROBOT.camForward;
      v = 1.8 * (distance - target);
      v *= Math.max(0, 1 - Math.abs(error)); // slow down while turning hard
    } else {
      this.integral *= 0.9;
      this.prevError = 0;
    }
    w = Math.max(-ROBOT.maxTurn, Math.min(ROBOT.maxTurn, w));
    v = Math.max(-0.3, Math.min(ROBOT.maxSpeed, v));
    // Motors cannot change speed instantly.
    this.v += (v - this.v) * 0.5;
    this.w += (w - this.w) * 0.6;

    this.frame = { index, mode, detection, estimate, velocity, truth, error, distance, v: this.v, w: this.w };
  }

  /** Left and right wheel speeds for display (m/s). */
  wheels() {
    return { left: this.v - (this.w * ROBOT.wheelBase) / 2, right: this.v + (this.w * ROBOT.wheelBase) / 2 };
  }
}

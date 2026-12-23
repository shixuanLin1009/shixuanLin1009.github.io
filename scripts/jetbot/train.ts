/**
 * Trains the JetBot's learned controller with evolution strategies, headless, in the
 * same simulator the page uses. Needs only a CPU:
 *
 *   npx tsx scripts/jetbot/train.ts [minutes]     train, then write policy.json
 *   npx tsx scripts/jetbot/train.ts eval [drops] [condition] [first drop]   compare the controllers
 */
import { fork } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { availableParallelism } from 'node:os';
import { fileURLToPath } from 'node:url';
import { DEFAULTS, paramCount, type Params } from '../../src/components/jetbot/pipeline';
import { initPhysics, JetbotSim, mulberry32 } from '../../src/components/jetbot/sim';

const OUT = fileURLToPath(new URL('../../src/components/jetbot/policy.json', import.meta.url));

/** One drop. Randomised conditions make the policy robust to every slider on the page. */
function episode(weights: ArrayLike<number>, seed: number, fixed?: Partial<Params>) {
  const r = mulberry32(seed * 7919 + 13);
  const params: Params = fixed
    ? { ...DEFAULTS, ...fixed }
    : { controller: 'policy', kalman: r() < 0.85, missRate: r() * 0.5, latency: Math.floor(r() * 6), wind: r() };
  const sim = new JetbotSim(weights, params, seed, !!fixed); // props only when evaluating
  sim.drop();
  let effort = 0;
  while (sim.status === 'falling') {
    const w = sim.command.w;
    sim.step(0.04);
    effort += Math.abs(sim.command.w - w);
  }
  const caught = (sim.status as string) === 'caught';
  const score = (caught ? 1 : 0) - Math.min(sim.missDistance, 1.5) - 0.002 * effort;
  sim.world.free();
  return { caught, score };
}

type Job = { id: number; base: number[]; sigma: number; noise: number; episodes: number[] };

async function worker() {
  await initPhysics();
  process.on('message', (jobs: Job[]) => {
    process.send!(
      jobs.map(({ id, base, sigma, noise, episodes }) => {
        const eps = gaussian(noise);
        const run = (sign: number) => {
          const w = base.map((b, i) => b + sign * sigma * eps[i]);
          return episodes.reduce((sum, seed) => sum + episode(w, seed).score, 0) / episodes.length;
        };
        return { id, plus: run(1), minus: run(-1) };
      }),
    );
  });
  process.send!('ready');
}

function gaussian(seed: number) {
  const r = mulberry32(seed);
  return Array.from({ length: paramCount }, () => Math.sqrt(-2 * Math.log(r() + 1e-12)) * Math.cos(2 * Math.PI * r()));
}

function evaluate(weights: ArrayLike<number>, fixed: Partial<Params>, n: number, from = 9_000_000) {
  let caught = 0;
  for (let i = 0; i < n; i++) if (episode(weights, from + i, fixed).caught) caught++;
  return (caught / n) * 100;
}

async function train(minutes: number) {
  const PAIRS = 48;
  const EPISODES = 8;
  const SIGMA = 0.06;
  let theta: number[] = existsSync(OUT) ? JSON.parse(readFileSync(OUT, 'utf8')) : gaussian(1).map((g) => g * 0.15);
  if (theta.length !== paramCount) theta = gaussian(1).map((g) => g * 0.15);
  const m = new Float64Array(paramCount);
  const v = new Float64Array(paramCount);
  const n = availableParallelism();
  const pool = await Promise.all(
    Array.from({ length: n }, () => {
      const child = fork(fileURLToPath(import.meta.url), ['worker'], { execArgv: process.execArgv, stdio: ['ignore', 'ignore', 'inherit', 'ipc'] });
      return new Promise<typeof child>((done) => child.once('message', () => done(child)));
    }),
  );
  const end = Date.now() + minutes * 60_000;
  let best = -1;
  for (let it = 1; Date.now() < end; it++) {
    const lr = 0.03 * Math.max(0.15, (end - Date.now()) / (minutes * 60_000));
    const episodes = Array.from({ length: EPISODES }, (_, i) => it * 100 + i);
    const jobs: Job[] = Array.from({ length: PAIRS }, (_, id) => ({ id, base: theta, sigma: SIGMA, noise: it * 1000 + id, episodes }));
    const results = (
      await Promise.all(
        pool.map((child, k) => new Promise<{ id: number; plus: number; minus: number }[]>((done) => {
          child.once('message', done as (m: unknown) => void);
          child.send(jobs.filter((j) => j.id % n === k));
        })),
      )
    ).flat();
    // Rank-shaped fitness, then an Adam step on the estimated gradient.
    const all = results.flatMap((r) => [r.plus, r.minus]).sort((a, b) => a - b);
    const rank = new Map(all.map((x, i) => [x, i / (all.length - 1) - 0.5]));
    const grad = new Float64Array(paramCount);
    for (const r of results) {
      const k = (rank.get(r.plus)! - rank.get(r.minus)!) / (2 * PAIRS * SIGMA);
      const eps = gaussian(it * 1000 + r.id);
      for (let i = 0; i < paramCount; i++) grad[i] += k * eps[i];
    }
    theta = theta.map((t, i) => {
      m[i] = 0.9 * m[i] + 0.1 * grad[i];
      v[i] = 0.999 * v[i] + 0.001 * grad[i] ** 2;
      return t * 0.9998 + (lr * (m[i] / (1 - 0.9 ** it))) / (Math.sqrt(v[i] / (1 - 0.999 ** it)) + 1e-8);
    });
    if (it % 20 === 0) {
      // Model selection uses its own seeds, never the ones reported by `eval`.
      const rate = evaluate(theta, {}, 200, 5_000_000);
      if (rate >= best) {
        best = rate;
        writeFileSync(OUT, JSON.stringify(theta.map((t) => +t.toFixed(4))) + '\n');
      }
      console.log(it, 'mean score', (all.reduce((a, b) => a + b) / all.length).toFixed(3), 'caught', rate, 'best', best);
    }
  }
  pool.forEach((c) => c.kill());
}

const mode = process.argv[2];
if (mode === 'worker') await worker();
else {
  await initPhysics();
  if (mode === 'eval') {
    const weights = JSON.parse(readFileSync(OUT, 'utf8'));
    const N = Number(process.argv[3] ?? 500);
    const only = process.argv[4]; // one condition and a first drop, so parts can run in parallel
    const from = 9_000_000 + Number(process.argv[5] ?? 0);
    const conditions: Record<string, Partial<Params>> = { default: {}, 'no-kalman': { kalman: false }, 'miss-50': { missRate: 0.5 }, 'latency-5': { latency: 5 }, 'no-wind': { wind: 0 }, 'strong-wind': { wind: 1 } };
    for (const [name, p] of Object.entries(conditions)) {
      if (only && only !== name) continue;
      console.log(name.padEnd(12), 'PID', evaluate(weights, { ...p, controller: 'pid' }, N, from).toFixed(1), 'policy', evaluate(weights, { ...p, controller: 'policy' }, N, from).toFixed(1));
    }
  } else await train(Number(mode ?? 10));
}

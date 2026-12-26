import { recordRun } from "./db";
import { loadSave, patchSave } from "./storage";
import { HIDDEN, REVEALED, World, seedFromString } from "./world";

const WAVE_MS = 28;

export class Game {
  world;
  difficulty;
  seedLabel;

  status = "ready";
  score = 0;
  lives;
  minesHit = 0;
  maxDist = 0;
  record = false;
  explodedAt = null;
  /** Bumped on every change so the render loop knows to repaint. */
  version = 0;
  onEvent = null;

  listeners = new Set();
  snap;
  best;
  startedAt = 0;
  accumulated = 0;
  running = false;
  committed = false;

  constructor(difficulty, seedLabel) {
    this.difficulty = difficulty;
    this.seedLabel = seedLabel;
    this.world = new World(seedFromString(seedLabel), difficulty.density);
    this.lives = difficulty.lives;
    this.best = loadSave().best[difficulty.id] ?? 0;
    this.snap = this.makeSnapshot();
  }

  // ---- store plumbing (useSyncExternalStore) ----
  subscribe = (fn) => {
    this.listeners.add(fn);
    return () => {
      this.listeners.delete(fn);
    };
  };

  getSnapshot = () => this.snap;

  makeSnapshot() {
    return {
      status: this.status,
      running: this.running,
      score: this.score,
      best: Math.max(this.best, this.score),
      revealed: this.world.revealedTotal,
      flags: this.world.flagsTotal,
      lives: this.lives,
      maxLives: this.difficulty.lives,
      minesHit: this.minesHit,
      maxDist: Math.round(this.maxDist),
      record: this.record,
    };
  }

  changed() {
    this.version++;
    this.snap = this.makeSnapshot();
    this.listeners.forEach((l) => l());
  }

  emit(e) {
    this.onEvent?.(e);
  }

  // ---- timer ----
  elapsed() {
    return this.accumulated + (this.running ? performance.now() - this.startedAt : 0);
  }

  pause() {
    if (!this.running) return;
    this.accumulated += performance.now() - this.startedAt;
    this.running = false;
    this.changed();
  }

  resume() {
    if (this.running || this.status !== "playing") return;
    this.startedAt = performance.now();
    this.running = true;
    this.changed();
  }

  // ---- actions ----
  begin(x, y) {
    this.world.setSafeZone(x, y);
    this.status = "playing";
    this.startedAt = performance.now();
    this.running = true;
  }

  addPoints(points, maxDist) {
    const gained = points * this.difficulty.multiplier;
    this.score += gained;
    if (maxDist > this.maxDist) this.maxDist = maxDist;
    return gained;
  }

  hitMine(x, y) {
    const now = performance.now();
    this.world.explode(x, y, now);
    this.explodedAt = { x, y, at: now };
    this.lives--;
    this.minesHit++;
    this.emit({ type: "boom", x, y, livesLeft: this.lives });
    if (this.lives <= 0) this.finish();
  }

  /** Left action: dig a hidden cell, or chord on a revealed number. */
  reveal(x, y) {
    if (this.status === "over") return;
    const s = this.world.getState(x, y);
    if (s === REVEALED) {
      this.chord(x, y);
      return;
    }
    if (s !== HIDDEN) return;

    if (this.status === "ready") this.begin(x, y);

    if (this.world.isMine(x, y)) {
      this.hitMine(x, y);
    } else {
      const res = this.world.flood(x, y, performance.now(), WAVE_MS);
      const gained = this.addPoints(res.points, res.maxDist);
      this.emit({ type: "reveal", cells: res.cells, x, y, points: gained });
    }
    this.changed();
  }

  chord(x, y) {
    if (this.status === "over") return;
    if (this.world.getState(x, y) !== REVEALED) return;
    const n = this.world.getNumber(x, y);
    if (n <= 0 || this.world.flagsAround(x, y) !== n) return;

    let opened = 0;
    let gained = 0;
    let hit = false;
    for (const [dx, dy] of this.world.neighbors()) {
      const nx = x + dx;
      const ny = y + dy;
      if (this.world.getState(nx, ny) !== HIDDEN) continue;
      if (this.world.isMine(nx, ny)) {
        hit = true;
        this.hitMine(nx, ny);
        if (this.isOver()) break;
      } else {
        const res = this.world.flood(nx, ny, performance.now(), WAVE_MS);
        gained += this.addPoints(res.points, res.maxDist);
        opened += res.cells;
      }
    }
    if (opened > 0) {
      this.emit({ type: hit ? "reveal" : "chord", cells: opened, x, y, points: gained });
    }
    this.changed();
  }

  toggleFlag(x, y) {
    if (this.status === "over") return;
    const placed = this.world.toggleFlag(x, y, performance.now());
    if (placed === null) return;
    this.emit({ type: "flag", placed, x, y });
    this.changed();
  }

  /** Persist the best score. Safe to call more than once. */
  commit() {
    if (this.committed) return;
    this.committed = true;
    const save = loadSave();
    const id = this.difficulty.id;
    const prev = save.best[id] ?? 0;
    const prevCleared = save.bestCleared[id] ?? 0;
    if (this.score > prev) this.record = true;
    if (this.score > 0 || this.world.revealedTotal > 0) {
      patchSave({
        games: save.games + 1,
        best: { ...save.best, [id]: Math.max(prev, this.score) },
        bestCleared: {
          ...save.bestCleared,
          [id]: Math.max(prevCleared, this.world.revealedTotal),
        },
      });
      void recordRun({
        playedAt: Date.now(),
        difficulty: id,
        customDifficulty: id === "custom"
          ? { minePercent: Math.round(this.difficulty.density * 100), lives: this.difficulty.lives }
          : undefined,
        seed: this.seedLabel,
        score: this.score,
        cleared: this.world.revealedTotal,
        maxDist: Math.round(this.maxDist),
        minesHit: this.minesHit,
        durationMs: Math.round(this.elapsed()),
        record: this.record,
      });
    }
  }

  finish() {
    if (this.status === "over") return;
    this.running = false;
    this.accumulated += this.startedAt ? performance.now() - this.startedAt : 0;
    this.startedAt = 0;
    this.status = "over";
    this.commit();
    this.emit({ type: "gameover", record: this.record });
  }

  /** Called when the player leaves mid-run (e.g. back to menu). */
  dispose() {
    if (this.running) {
      this.accumulated += performance.now() - this.startedAt;
      this.running = false;
    }
    if (this.status !== "ready") this.commit();
  }

  isOver() {
    return this.status === "over";
  }
}

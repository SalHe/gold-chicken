import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { performance } from "node:perf_hooks";
import { aiPick, DEFAULT_WEIGHTS } from "../src/ai.js";
import { createRandom } from "../src/random.js";
import { N, VAL } from "../src/constants.js";
import { isRiver, isBank, positionKey, allActions } from "../src/rules.js";
import * as state from "../src/state.js";

export function createOpening(seed){
  const random = createRandom(seed), pieces = [];
  for (const color of ["r", "b"]){
    for (let type = 1; type <= 12; type++){
      pieces.push({ uid: pieces.length + 1, c: color, t: type, rv: false });
    }
  }
  for (let index = pieces.length - 1; index > 0; index--){
    const other = Math.floor(random() * (index + 1));
    [pieces[index], pieces[other]] = [pieces[other], pieces[index]];
  }
  const board = new Array(N).fill(null);
  let index = 0;
  for (let cell = 0; cell < N; cell++){
    if (!isRiver(cell) && !isBank(cell)) board[cell] = pieces[index++];
  }
  return {
    board: board, turn: 0, pcolor: [null, null], caps: { r: [], b: [] },
    noCap: 0, firstFlip: false, result: null, last: null, log: [], pulse: null, chase: null
  };
}

async function loadBaseline(reference){
  if (reference === "one-ply"){
    return function(game, player, options){ return aiPick(game, player, { ...options, depth: 1 }); };
  }
  const source = execFileSync("git", ["show", reference + ":src/ai.js"], { encoding: "utf8" });
  const linked = source.replace(/from\s+["'](\.[^"']+)["']/g, function(match, relative){
    return "from " + JSON.stringify(pathToFileURL(resolve("src", relative)).href);
  });
  return (await import("data:text/javascript;base64," + Buffer.from(linked).toString("base64"))).aiPick;
}

function endingLead(game, player){
  let mine = 0, theirs = 0, pieces = 0;
  for (const piece of game.board){
    if (!piece) continue;
    if (!piece.rv) return false;
    for (const live of [piece, piece.under]){
      if (!live) continue;
      pieces++;
      if (live.c === game.pcolor[player]) mine += VAL[live.t]; else theirs += VAL[live.t];
    }
  }
  return pieces <= 8 && mine - theirs >= 50;
}

export async function runBenchmark(options){
  const baseline = await loadBaseline(options.baseline);
  const source = createHash("sha256");
  for (const file of ["src/ai.js", "src/random.js", "src/constants.js", "src/rules.js", "src/state.js"]){
    source.update(file);
    source.update(readFileSync(file));
  }
  const report = {
    sourceSha256: source.digest("hex"),
    baselineRevision: options.baseline === "one-ply" ? "one-ply"
      : execFileSync("git", ["rev-parse", options.baseline], { encoding: "utf8" }).trim(),
    settings: options, wins: 0, draws: 0, losses: 0, truncated: 0,
    longChaseLosses: 0, leadEndgames: 0, convertedEndgames: 0,
    nodes: 0, completedDepths: {}, games: []
  };
  const timings = [];
  for (let pair = 0; pair < options.pairs; pair++){
    const seed = options.seed + ":" + pair, opening = createOpening(seed);
    for (const candidatePlayer of [0, 1]){
      state.setGame(structuredClone(opening));
      const candidateRandom = createRandom(seed + ":candidate");
      const baselineRandom = createRandom(seed + ":baseline");
      const actions = [];
      let hadLead = false;
      while (!state.getGame().result && actions.length < options.maxPlies){
        const game = state.getGame(), candidateTurn = game.turn === candidatePlayer;
        if (endingLead(game, candidatePlayer)) hadLead = true;
        const stats = {}, random = candidateTurn ? candidateRandom : baselineRandom;
        const picker = candidateTurn ? aiPick : baseline;
        const originalRandom = Math.random;
        let action;
        const started = performance.now();
        try{
          Math.random = random;
          action = picker(game, game.turn, {
            budget: options.budget, random: random, stats: stats, history: state.getPositionHistory(),
            weights: candidateTurn ? options.weights : undefined
          });
        }finally{
          Math.random = originalRandom;
        }
        if (candidateTurn){
          timings.push(performance.now() - started);
          report.nodes += stats.nodes || 0;
          const depth = String(stats.depth || 0);
          report.completedDepths[depth] = (report.completedDepths[depth] || 0) + 1;
        }
        if (!action) throw new Error("AI returned no action in a live game");
        const legal = allActions(game, game.turn).some(function(candidate){
          return candidate.kind === action.kind && (candidate.kind === "flip"
            ? candidate.i === action.i : candidate.from === action.from && candidate.to === action.to);
        });
        if (!legal) throw new Error("AI returned an illegal action: " + JSON.stringify(action));
        actions.push(action);
        state.commit(action);
      }
      const game = state.getGame(), result = game.result;
      const outcome = !result ? "truncated" : (result.kind === "draw" ? "draws"
        : (result.winner === game.pcolor[candidatePlayer] ? "wins" : "losses"));
      report[outcome]++;
      if (hadLead){
        report.leadEndgames++;
        if (outcome === "wins") report.convertedEndgames++;
      }
      if (outcome === "losses" && result.longChase) report.longChaseLosses++;
      report.games.push({
        seed: seed, candidatePlayer: candidatePlayer, outcome: outcome,
        reason: result ? result.why || result.kind : "ply limit",
        plies: actions.length, finalPosition: positionKey(game), actions: actions,
        start: state.getBaseSnapshot(), result: result
      });
      process.stderr.write(`${seed} player=${candidatePlayer} ${outcome} plies=${actions.length}\n`);
    }
  }
  timings.sort(function(first, second){ return first - second; });
  report.timing = {
    moves: timings.length,
    meanMs: timings.length ? timings.reduce((sum, value) => sum + value, 0) / timings.length : 0,
    p95Ms: timings.length ? timings[Math.ceil(timings.length * 0.95) - 1] : 0,
    maxMs: timings.length ? timings[timings.length - 1] : 0
  };
  return report;
}

function parseOptions(args){
  const options = { seed: "20261129", pairs: 2, maxPlies: 600, budget: 6000, baseline: "343dbd9" };
  const names = { "--seed": "seed", "--pairs": "pairs", "--max-plies": "maxPlies",
    "--budget": "budget", "--baseline": "baseline", "--json": "json", "--demos": "demos",
    "--weights": "weightsPath" };
  for (let index = 0; index < args.length; index += 2){
    const name = names[args[index]], value = args[index + 1];
    if (!name || value === undefined) throw new Error("Unknown or incomplete option: " + args[index]);
    options[name] = ["pairs", "maxPlies", "budget"].includes(name) ? Number(value) : value;
  }
  for (const name of ["pairs", "maxPlies", "budget"]){
    if (!Number.isInteger(options[name]) || options[name] < (name === "pairs" ? 0 : 1)){
      throw new Error("Invalid option: " + name);
    }
  }
  if (options.weightsPath){
    options.weights = JSON.parse(readFileSync(options.weightsPath, "utf8"));
    if (!options.weights || Array.isArray(options.weights) || typeof options.weights !== "object"){
      throw new Error("Weights must be a JSON object");
    }
    for (const [name, value] of Object.entries(options.weights)){
      if (!Object.hasOwn(DEFAULT_WEIGHTS, name) || typeof value !== "number" || !Number.isFinite(value)){
        throw new Error("Invalid weight: " + name);
      }
    }
  }
  return options;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href){
  const options = parseOptions(process.argv.slice(2));
  const report = await runBenchmark(options);
  if (options.json) writeFileSync(options.json, JSON.stringify(report, null, 2) + "\n");
  if (options.demos){
    writeFileSync(options.demos, JSON.stringify(report.games.map(function(game){
      return {
        id: "benchmark-" + game.seed + "-" + game.candidatePlayer,
        start: game.start, actions: game.actions, result: game.result
      };
    }), null, 2) + "\n");
  }
  const summary = { ...report, games: report.games.map(({ actions, start, result, ...game }) => game) };
  console.log(JSON.stringify(summary, null, 2));
}

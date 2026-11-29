/* 纯 AI：只依据「已翻开」的信息估值、挑着法。import rules+constants。
   设计要点：
   1. 暗棋身份绝不可读——翻棋按「剩余未知棋子池」的期望值计价。
   2. 估值区分吃子 / 同阶邀兑 / 河格压子 / 龙上岸渴死，并考虑目标是否受保护。
   3. 识别困毙、吃光、60 手无吃子、死局等终局与和棋。
   4. 理解堵岸：冰封敌子、双岸免疫、豹的引爆威胁。
*/
import { N, W, H, DRAGON, ELEPHANT, LEOPARD, ROOSTER, VAL } from "./constants.js";
import { createRandom } from "./random.js";
import {
  xy, id, movesFor, allActions, applyMove, counts, canEat, blockadeColor,
  deadPosition, isRiver, isBank, touchesRiver, crossesRiver, positionKey,
  updateChase, chaseLoss, blockadeDrawLoser
} from "./rules.js";

/* 快速深拷贝：只复制对局所需字段。搜索里会克隆成千上万个节点，
   JSON 序列化的开销太大；棋子对象也没有多余字段需要保留。 */
export function cloneG(g, hideUnknown){
  const board = new Array(N);
  let i, p, q;
  for (i = 0; i < N; i++){
    p = g.board[i];
    if (!p){ board[i] = null; continue; }
    q = { uid: p.uid, t: hideUnknown && !p.rv ? null : p.t,
          c: hideUnknown && !p.rv ? null : p.c, rv: p.rv, under: null };
    if (p.under) q.under = { uid: p.under.uid, t: p.under.t, c: p.under.c, rv: p.under.rv };
    board[i] = q;
  }
  return {
    board: board,
    turn: g.turn,
    pcolor: [g.pcolor[0], g.pcolor[1]],
    noCap: g.noCap,
    firstFlip: g.firstFlip,
    result: g.result,
    last: g.last,
    caps: { r: g.caps.r.slice(), b: g.caps.b.slice() },
    log: g.log,
    pulse: g.pulse,
    chase: g.chase
      ? { by: g.chase.by, chaserUid: g.chase.chaserUid, targetUid: g.chase.targetUid,
          rounds: g.chase.rounds, pending: g.chase.pending }
      : null
  };
}

export function adjacentCount(g, i){
  const c = xy(i), dirs = [[1, 0], [-1, 0], [0, 1], [0, -1]];
  let n = 0;
  for (let k = 0; k < 4; k++){
    const nx = c.x + dirs[k][0], ny = c.y + dirs[k][1];
    if (nx < 1 || nx > W || ny < 1 || ny > H) continue;
    if (g.board[id(nx, ny)]) n++;
  }
  return n;
}

const WIN = 1e7;
/* 可由 aiPick 的 weights 选项覆盖，便于离线自对弈调参；默认策略不变。 */
export const DEFAULT_WEIGHTS = Object.freeze({
  endgameMaterial: 320,
  myThreat: 0.35,
  opponentThreat: 0.55,
  mobility: 0.3,
  blockadeBase: 30
});

/* 两个河格与各格的上下左右邻居（纯几何，模块初始化时算好） */
const RIVER_CELLS = [id(2, 4), id(3, 4)];
const BANK_CELLS = [id(1, 4), id(4, 4)];
const NEI = [];
for (let ni = 0; ni < N; ni++){
  const nc = xy(ni), arr = [];
  if (nc.x > 1) arr.push(id(nc.x - 1, nc.y));
  if (nc.x < W) arr.push(id(nc.x + 1, nc.y));
  if (nc.y > 1) arr.push(id(nc.x, nc.y - 1));
  if (nc.y < H) arr.push(id(nc.x, nc.y + 1));
  NEI.push(arr);
}

/* ---------- 终局 / 和棋 ---------- */
/* 走完一手后，从行棋方 mover 的视角返回终局分；null 表示未结束。
   镜像 state.checkResult：吃光 > 长捉 > 60 手 / 死局（可能改判堵岸负）> 困毙。 */
export function terminalScore(g, mover){
  const me = g.pcolor[mover];
  if (!me) return null;
  const opp = me === "r" ? "b" : "r";
  const c = counts(g);
  if (c[opp] === 0) return c[me] === 0 ? 0 : WIN;
  if (c[me] === 0) return -WIN;
  const chaser = chaseLoss(g);
  if (chaser) return chaser === me ? -WIN : WIN;
  if (g.noCap >= 60 || deadPosition(g)){
    /* 只用公开信息：还有暗棋时不冒险判定堵岸方子力 */
    const loser = blockadeDrawLoser(g, true);
    return loser ? (loser === me ? -WIN : WIN) : 0;
  }
  if (opponentStuck(g, opp)) return WIN;
  return null;
}
/* 对方是否已无任何合法行动（无暗棋可翻、已翻开的子全不能动） */
function opponentStuck(g, color){
  let i, p;
  for (i = 0; i < N; i++){
    p = g.board[i];
    if (p && !p.rv) return false;              /* 还有暗棋可翻 */
  }
  for (i = 0; i < N; i++){
    p = g.board[i];
    if (p && p.rv && p.c === color && movesFor(g, i).length) return false;
  }
  return true;
}

/* ---------- 到达 / 保护 ---------- */
/* 忽略落点上的棋子，判断 from 的子能否走到 to（用于「吃掉之后会不会被反吃」）。
   龙踏上「岸」会渴死，因此不构成保护。 */
function canReachCell(g, from, to, bl){
  if (from === to) return false;
  const p = g.board[from];
  if (!p || !p.rv) return false;
  const cf = xy(from), ct = xy(to);
  if (isRiver(from)){
    if (bl && bl !== p.c) return false;         /* 河中被敌方堵岸冰封 */
    return !isRiver(to) && touchesRiver(to);
  }
  if (p.t === ROOSTER){
    if (isRiver(to)) return false;
    if (bl && bl !== p.c && crossesRiver(cf.y, ct.y)) return false;
    return true;
  }
  if (Math.abs(cf.x - ct.x) + Math.abs(cf.y - ct.y) !== 1) return false;
  if (isRiver(to)) return p.t === DRAGON || p.t === ELEPHANT;
  if (p.t === DRAGON && isBank(to)) return false;
  return true;
}
/* 吃掉 to 格的敌子后，对方是否有人能立刻反吃（只查可能的反吃者：
   四邻、河格出水、任意位置的金鸡）。 */
function isProtected(g, target, color, attackerIdx, bl){
  const a = g.board[attackerIdx];
  if (!a) return false;
  const cands = NEI[target].slice();
  let i, q;
  if (touchesRiver(target)) cands.push(RIVER_CELLS[0], RIVER_CELLS[1]);
  for (i = 0; i < N; i++){
    q = g.board[i];
    if (q && q.rv && q.c === color && q.t === ROOSTER) cands.push(i);
  }
  for (i = 0; i < cands.length; i++){
    const j = cands[i];
    if (j === target) continue;
    q = g.board[j];
    if (!q || !q.rv || q.c !== color) continue;
    if (!canReachCell(g, j, target, bl)) continue;
    if (q.t === a.t || canEat(q, a)) return true;
  }
  return false;
}

/* 一次交战的净子力收益（攻击方视角）。同阶邀兑为 0；压子只算压制，
   龙上岸渴死要扣掉自己。 */
export function attackGain(g, from, to, ctx){
  const a = g.board[from], d = g.board[to];
  if (!a || !d || !d.rv) return 0;
  const kind = ctx.kindAt[from] && ctx.kindAt[from][to];
  if (!kind) return 0;
  if (kind === "press") return 0.3 * VAL[d.t];
  if (kind === "thirst") return VAL[d.t] - VAL[a.t];
  if (kind !== "capture") return 0;
  if (a.t === d.t) return 0;                     /* 同归于尽，不赚子力 */
  let gain = VAL[d.t];
  if (isProtected(g, to, d.c, from, ctx.bl)) gain -= VAL[a.t];
  return gain;
}

function otherColor(c){ return c === "r" ? "b" : "r"; }
/* 只按已翻开的棋子算子力差：暗棋身份不可读，双方都不计入。 */
function materialLead(g, col){
  let mine = 0, op = 0, i, p;
  for (i = 0; i < N; i++){
    p = g.board[i];
    if (!p) continue;
    if (p.rv){ if (p.c === col) mine += VAL[p.t]; else op += VAL[p.t]; }
    if (p.under){ if (p.under.c === col) mine += VAL[p.under.t]; else op += VAL[p.under.t]; }
  }
  return mine - op;
}
/* 两格是否在河界同一侧；河/岸（y=4）上的子两侧都够得着，视为同侧。 */
function sameBankSide(a, b){
  const ya = xy(a).y, yb = xy(b).y;
  if (ya === 4 || yb === 4) return true;
  return (ya <= 3) === (yb <= 3);
}

const MOVEMENT_DISTANCES = new Map();
function movementDistance(g, from, to){
  const piece = g.board[from], blockade = blockadeColor(g);
  const restricted = blockade !== null && blockade !== piece.c;
  const ownBlockade = blockade === piece.c;
  const type = [DRAGON, ELEPHANT, ROOSTER].includes(piece.t) ? piece.t : 2;
  const key = [type, restricted, ownBlockade].join(":");
  let distances = MOVEMENT_DISTANCES.get(key);
  if (!distances){
    const edges = [];
    for (let cell = 0; cell < N; cell++){
      const board = new Array(N).fill(null);
      board[cell] = { t: type, c: "r", rv: true };
      edges[cell] = movesFor({ board: board }, cell).filter(function(action){
        if (action.kind === "thirst") return false;
        if (!restricted) return true;
        if (isRiver(cell) || isBank(action.to)) return false;
        return type !== ROOSTER || !crossesRiver(xy(cell).y, xy(action.to).y);
      }).map(action => action.to);
      if (ownBlockade && type === ELEPHANT && isBank(cell)){
        for (const river of RIVER_CELLS){
          if (!edges[cell].includes(river)) edges[cell].push(river);
        }
      }
    }
    distances = [];
    for (let origin = 0; origin < N; origin++){
      const row = new Array(N).fill(Infinity), queue = [origin];
      row[origin] = 0;
      for (let index = 0; index < queue.length; index++){
        for (const next of edges[queue[index]]){
          if (row[next] !== Infinity) continue;
          row[next] = row[queue[index]] + 1;
          queue.push(next);
        }
      }
      distances.push(row);
    }
    MOVEMENT_DISTANCES.set(key, distances);
  }
  return distances[from][to];
}
/* 某一方是否有一手能走到 target。只算普通走子（吃子/渴死/引爆
   都不构成占领）。exceptCell 上的子若走到 target 会空出自己的岸，
   因此补不齐另一岸，要排除。 */
function canStepTo(list, mvs, target, exceptCell){
  for (let i = 0; i < list.length; i++){
    if (list[i] === exceptCell) continue;
    const arr = mvs[list[i]] || [];
    for (let k = 0; k < arr.length; k++){
      if (arr[k].to === target && arr[k].kind === "move") return true;
    }
  }
  return false;
}

/* ---------- 单龙残局：精确胜负表 ---------- */
/* 龙不能踏上「岸」（会渴死），所以单龙对单子时子力价值说明不了胜负：
   守方可以借岸固守，甚至反过来把龙压在河里（龙方无子可动直接判负）。
   这里对「一龙 + 一枚非龙/非金鸡棋子」做可达性博弈预计算，得到
   龙胜 / 守和 / 守胜，并保存双方行棋时的胜负和兑现距离。 */
const SOLO_TABLES = {};
function soloTable(type){
  if (SOLO_TABLES[type]) return SOLO_TABLES[type];
  const P = N * N;
  let d, o, i, j, p;
  const dNext = new Array(P), oNext = new Array(P);
  const dWin = new Uint8Array(P), dDraw = new Uint8Array(P), oWin = new Uint8Array(P);
  function mkSolo(dc, oc){
    const b = new Array(N).fill(null);
    b[dc] = { t: DRAGON, c: "r", rv: true, uid: 1 };
    b[oc] = { t: type, c: "b", rv: true, uid: 2 };
    return { board: b, turn: 0, pcolor: ["r", "b"], caps: { r: [], b: [] },
             log: [], firstFlip: true, noCap: 0, pulse: null, result: null };
  }
  /* 预生成双方着法，避免在不动点迭代里反复调用 movesFor。 */
  for (d = 0; d < N; d++){
    if (isBank(d)) continue;                   /* 龙不可能合法地站在岸上 */
    for (o = 0; o < N; o++){
      if (o === d) continue;
      p = d * N + o;
      let ms = movesFor(mkSolo(d, o), d), arr = [], to;
      for (i = 0; i < ms.length; i++){
        to = ms[i].to;
        if (ms[i].kind === "thirst"){
          /* 龙上岸：落点有子则同归于尽（和），空则自己死（守方胜） */
          if (to === o) dDraw[p] = 1;
          continue;
        }
        if (to === o){ dWin[p] = 1; continue; }  /* 吃子 / 压住（守方困毙） */
        arr.push(to);
      }
      dNext[p] = arr;

      ms = movesFor(mkSolo(d, o), o); arr = [];
      for (i = 0; i < ms.length; i++){
        if (ms[i].kind === "press"){ oWin[p] = 1; continue; }  /* 压住龙，龙困毙 */
        if (ms[i].to === d) continue;
        arr.push(ms[i].to);
      }
      oNext[p] = arr;
    }
  }
  /* DW：龙可强迫取胜；FW：守方可强迫取胜（压住龙）。两者都不在 = 和。 */
  const DW0 = new Uint8Array(P), DW1 = new Uint8Array(P),
      FW0 = new Uint8Array(P), FW1 = new Uint8Array(P);
  let changed = true;
  while (changed){
    changed = false;
    for (d = 0; d < N; d++){
      if (isBank(d)) continue;
      for (o = 0; o < N; o++){
        if (o === d) continue;
        p = d * N + o;
        /* 轮到龙 */
        if (!DW0[p]){
          let ok = !!dWin[p];
          for (j = 0; !ok && j < dNext[p].length; j++){
            if (DW1[dNext[p][j] * N + o]) ok = true;
          }
          if (ok){ DW0[p] = 1; changed = true; }
        }
        if (!FW0[p] && !dWin[p] && !dDraw[p]){
          let fall = true;
          for (j = 0; j < dNext[p].length; j++){
            if (!FW1[dNext[p][j] * N + o]){ fall = false; break; }
          }
          if (fall){ FW0[p] = 1; changed = true; }
        }
        /* 轮到守方 */
        if (!DW1[p] && !oWin[p]){
          let all = true;
          for (j = 0; j < oNext[p].length; j++){
            if (!DW0[d * N + oNext[p][j]]){ all = false; break; }
          }
          if (all){ DW1[p] = 1; changed = true; }
        }
        if (!FW1[p]){
          let fok = !!oWin[p];
          for (j = 0; !fok && j < oNext[p].length; j++){
            if (FW0[d * N + oNext[p][j]]) fok = true;
          }
          if (fok){ FW1[p] = 1; changed = true; }
        }
      }
    }
  }
  const st = new Int8Array(P);                   /* 1 龙胜 / -1 守胜 / 0 和 / 2 视行棋方 */
  for (p = 0; p < P; p++){
    const dw = DW0[p] && DW1[p], fw = FW0[p] && FW1[p];
    const none = !DW0[p] && !DW1[p] && !FW0[p] && !FW1[p];
    st[p] = (dw && !fw) ? 1 : ((fw && !dw) ? -1 : (none ? 0 : 2));
  }
  const distance = [
    new Uint16Array(P).fill(65535), new Uint16Array(P).fill(65535),
    new Uint16Array(P).fill(65535), new Uint16Array(P).fill(65535)
  ];
  changed = true;
  while (changed){
    changed = false;
    for (d = 0; d < N; d++){
      if (isBank(d)) continue;
      for (o = 0; o < N; o++){
        if (o === d) continue;
        p = d * N + o;
        const candidates = [65535, 65535, 65535, 65535];
        if (DW0[p]){
          candidates[0] = dWin[p] ? 1 : 65535;
          for (const next of dNext[p]){
            candidates[0] = Math.min(candidates[0], 1 + distance[1][next * N + o]);
          }
        }
        if (DW1[p]){
          candidates[1] = 1;
          for (const next of oNext[p]){
            candidates[1] = Math.max(candidates[1], 1 + distance[0][d * N + next]);
          }
        }
        if (FW0[p]){
          candidates[2] = 1;
          for (const next of dNext[p]){
            candidates[2] = Math.max(candidates[2], 1 + distance[3][next * N + o]);
          }
        }
        if (FW1[p]){
          candidates[3] = oWin[p] ? 1 : 65535;
          for (const next of oNext[p]){
            candidates[3] = Math.min(candidates[3], 1 + distance[2][d * N + next]);
          }
        }
        for (let side = 0; side < distance.length; side++){
          if (candidates[side] < distance[side][p]){
            distance[side][p] = candidates[side];
            changed = true;
          }
        }
      }
    }
  }
  const table = { summary: st, dragon: [DW0, DW1], defender: [FW0, FW1], distance: distance };
  SOLO_TABLES[type] = table;
  return table;
}
/* 纯双子残局（一龙 + 一枚非龙/非金鸡棋子）直接查表；其它局面返回 null。 */
function soloDragonScore(g, col){
  const cells = [];
  let i, p;
  for (i = 0; i < N; i++){
    p = g.board[i];
    if (!p) continue;
    if (!p.rv || p.under) return null;         /* 还有暗子 / 压子，不适用 */
    cells.push(i);
    if (cells.length > 2) return null;
  }
  if (cells.length !== 2) return null;
  const a = g.board[cells[0]], b = g.board[cells[1]];
  let dc, oc, ot, dragonColor;
  if (a.t === DRAGON && b.t !== DRAGON){ dc = cells[0]; oc = cells[1]; ot = b.t; dragonColor = a.c; }
  else if (b.t === DRAGON && a.t !== DRAGON){ dc = cells[1]; oc = cells[0]; ot = a.t; dragonColor = b.c; }
  else return null;
  if (ot === ROOSTER || a.c === b.c || isBank(dc)) return null;
  const table = soloTable(ot), position = dc * N + oc;
  const side = g.pcolor[g.turn] === dragonColor ? 0 : 1;
  const dragonWins = table.dragon[side][position];
  const defenderWins = table.defender[side][position];
  if (!dragonWins && !defenderWins) return 0;
  const distance = table.distance[(dragonWins ? 0 : 2) + side][position];
  const remaining = 60 - (g.noCap || 0);
  if (distance >= remaining){
    const active = side === 0 ? dc : oc, target = side === 0 ? oc : dc;
    const immediateCapture = distance === 1 && remaining >= 1 &&
      movesFor(g, active).some(action => action.kind === "capture" && action.to === target);
    if (!immediateCapture) return 0;
  }
  return (dragonWins ? dragonColor === col : dragonColor !== col)
    ? WIN - distance : -WIN + distance;
}

/* 长捉倒计时：同一追子对同一目标完成一次「威胁 → 目标逃走」记一回合，
   超过 10 回合追方判负。前半程无需紧张，第 6 回合起逐级加码；pending
   表示追子刚形成威胁，目标下一手若逃走就会再记一回合。 */
function chasePressure(g, col){
  const ch = g.chase;
  if (!ch) return 0;
  const r = ch.rounds || 0;
  if (r < 6) return 0;
  let risk = 10 * Math.pow(3, r - 6);        /* 6:10 7:30 8:90 9:270 10:810 */
  if (ch.pending && r >= 9) risk *= 1.5;
  return ch.by === col ? -risk : risk;
}

/* ---------- 估值 ---------- */
/* 只依据「已翻开」的信息估值（暗棋身份不参与任何计算） */
export function evalPos(g, col, weights){
  weights = weights || DEFAULT_WEIGHTS;
  const solo = soloDragonScore(g, col);
  if (solo !== null) return solo;
  const opp = otherColor(col);
  const mine = [], theirs = [], mvs = {}, kindAt = {};
  let i, p;
  let myMat = 0, opMat = 0, totalPieces = 0;

  for (i = 0; i < N; i++){
    p = g.board[i];
    if (!p) continue;
    totalPieces++;
    if (!p.rv) continue;
    if (p.c === col){ mine.push(i); myMat += VAL[p.t]; }
    else { theirs.push(i); opMat += VAL[p.t]; }
    mvs[i] = movesFor(g, i);
    let km = null;
    for (let k = 0; k < mvs[i].length; k++){
      if (!km) km = {};
      km[mvs[i][k].to] = mvs[i][k].kind;
    }
    kindAt[i] = km;
  }
  /* 河下被压住的棋子仍然活着，也要计入子力 */
  for (i = 0; i < RIVER_CELLS.length; i++){
    const top = g.board[RIVER_CELLS[i]];
    const u = top && top.under;
    if (!u) continue;
    totalPieces++;
    if (u.c === col) myMat += VAL[u.t]; else opMat += VAL[u.t];
  }

  /* 子力差在残局里权重更大：领先时乐于兑子，落后时回避兑子 */
  let s = (myMat - opMat) * (1 + weights.endgameMaterial /
    (myMat + opMat + weights.endgameMaterial));
  const lead = myMat - opMat;

  const ctx = { mvs: mvs, kindAt: kindAt, bl: blockadeColor(g), dive: { r: false, b: false } };
  for (i = 0; i < mine.length; i++){
    p = g.board[mine[i]];
    if (p.t === LEOPARD){
      for (let d = 0; d < mvs[mine[i]].length; d++){
        if (mvs[mine[i]][d].kind === "dive"){ ctx.dive[p.c] = true; break; }
      }
    }
  }
  for (i = 0; i < theirs.length; i++){
    p = g.board[theirs[i]];
    if (p.t === LEOPARD){
      for (let e = 0; e < mvs[theirs[i]].length; e++){
        if (mvs[theirs[i]][e].kind === "dive"){ ctx.dive[p.c] = true; break; }
      }
    }
  }

  /* 龙与金鸡是天然的制衡关系：金鸡是唯一能稳定换掉龙的子，龙又吃不了金鸡。
     暗棋不参与判断，这里只看已经翻开的棋子。 */
  let myDragon = -1, opDragon = -1, myRooster = -1, opRooster = -1;
  for (i = 0; i < mine.length; i++){
    p = g.board[mine[i]];
    if (p.t === DRAGON) myDragon = mine[i];
    else if (p.t === ROOSTER) myRooster = mine[i];
  }
  for (i = 0; i < theirs.length; i++){
    p = g.board[theirs[i]];
    if (p.t === DRAGON) opDragon = theirs[i];
    else if (p.t === ROOSTER) opRooster = theirs[i];
  }

  /* 威胁：区分吃子 / 邀兑 / 压子 / 渴死，并考虑目标有无保护。
     对手「亏子」的攻击不是威胁（它不会走），不能倒过来给我加分——
     否则把自己的子摆在对手嘴边当诱饵反而成了收益，还会阻碍腾挪。 */
  let a, b, gain;
  for (a = 0; a < mine.length; a++){
    for (b = 0; b < theirs.length; b++){
      s += weights.myThreat * attackGain(g, mine[a], theirs[b], ctx);
    }
  }
  for (a = 0; a < theirs.length; a++){
    for (b = 0; b < mine.length; b++){
      gain = attackGain(g, theirs[a], mine[b], ctx);
      if (gain <= 0) continue;
      /* 明显领先时，为救一枚弱子而回防并不划算：损失一点子力，
         换来强子继续压上的主动权，往往更接近「以弱换强」。 */
      const tw = (lead > 80 && g.board[mine[b]].t !== ROOSTER &&
                VAL[g.board[mine[b]].t] <= 22) ? 0.4 : 1;
      s -= weights.opponentThreat * gain * tw;
    }
  }

  /* 金鸡的制衡价值：己方金鸡在场，敌方的龙就不敢放肆；敌方金鸡在场，
     己方龙则要格外小心。这是子力表之外的额外权重。 */
  if (myRooster >= 0 && opDragon >= 0) s += 12;
  if (opRooster >= 0 && myDragon >= 0) s -= 12;

  /* 己方龙正被敌方金鸡盯上：哪怕有子保护，龙换鸡也是巨亏。
     在常规威胁项之外再加一笔，确保 AI 优先把龙挪开或沉进河里。 */
  if (myDragon >= 0 && opRooster >= 0 &&
      kindAt[opRooster] && kindAt[opRooster][myDragon] === "capture"){
    s -= isProtected(g, myDragon, col, opRooster, ctx.bl) ? 10 : 22;
  }

  /* 己方金鸡正被攻击、而敌方龙还在：这枚制衡子比子力表更值得保 */
  if (myRooster >= 0 && opDragon >= 0){
    for (i = 0; i < theirs.length; i++){
      if (kindAt[theirs[i]] && kindAt[theirs[i]][myRooster] === "capture"){ s -= 10; break; }
    }
  }

  /* 围杀敌方金鸡：金鸡是己方龙唯一的克星，也是全场最弱的子。
     但金鸡能全盘飞行，单靠逼近毫无意义——只有己方堵岸把它锁在
     河界一侧、且猎手与它同处一侧时，收紧包围才有价值。 */
  if (opRooster >= 0 && ctx.bl === col){
    const rx = xy(opRooster).x, ry = xy(opRooster).y;
    for (i = 0; i < mine.length; i++){
      const hunter = g.board[mine[i]];
      if (hunter.t === ROOSTER || hunter.t === DRAGON) continue;
      if (!canEat(hunter, g.board[opRooster])) continue;
      if (!sameBankSide(mine[i], opRooster)) continue;
      const hc = xy(mine[i]);
      const rd = Math.abs(hc.x - rx) + Math.abs(hc.y - ry);
      if (rd === 1) s += 12;
      else if (rd === 2) s += 4;
      else if (rd === 3) s += 1.5;
    }
  }

  /* 以弱换强：明显领先时，敌方追击己方弱子不必死保。弱子本就在
     优势方的子力账上无足轻重，回身去救反而把强子拴住；让强子
     转头压向敌子，用弱子换对方大子，才更快绞杀干净。
     只在「弱子正被敌子盯上」时生效，避免领先方无端弃子。 */
  if (lead > 80 && theirs.length && mine.length){
    let chased = 0;
    for (i = 0; i < mine.length; i++){
      const wp = g.board[mine[i]];
      if (wp.t === ROOSTER || VAL[wp.t] > 22) continue;
      for (let ca = 0; ca < theirs.length; ca++){
        if (kindAt[theirs[ca]] && kindAt[theirs[ca]][mine[i]] === "capture"){
          chased++;
          break;
        }
      }
    }
    if (chased){
      let press = 0;
      for (i = 0; i < mine.length; i++){
        const sp = g.board[mine[i]];
        if (sp.t === ROOSTER || VAL[sp.t] < 30) continue;   /* 只动强子 */
        let pd = 99;
        for (let cj = 0; cj < theirs.length; cj++){
          if (!canEat(sp, g.board[theirs[cj]])) continue;
          const dd = Math.abs(xy(mine[i]).x - xy(theirs[cj]).x) +
                   Math.abs(xy(mine[i]).y - xy(theirs[cj]).y);
          if (dd < pd) pd = dd;
        }
        if (pd === 1) press += 6;
        else if (pd === 2) press += 2;
        else if (pd === 3) press += 0.75;
      }
      s += press * Math.min(lead, 300) / 300;
    }
  }

  /* 判和改判：和棋时仍在堵岸，且堵岸方子力较弱，改判堵岸方负。
     无吃子手数越高，这个结果越可能兑现——弱堵岸方要尽早拆岸或吃子，
     另一方则乐于维持到判和。只用公开信息，有暗棋时无法判定。 */
  const blLoser = g.noCap >= 30 ? blockadeDrawLoser(g, true) : null;

  /* 无吃子手数逼近上限：领先方必须主动收束，否则判和等于输。
     吃子会把 noCap 归零，因此这一项会自然把 AI 推向能兑现的着法。
     若判和会改判对方负，领先方就不必急着收束，安心把棋局拖到判和。 */
  if (g.noCap >= 40 && lead > 0 && blLoser !== opp){
    s -= (g.noCap - 40) * (0.35 + Math.min(lead, 300) / 300);
  }
  if (blLoser){
    const urgency = Math.min(1, (g.noCap - 30) / 29);   /* 30..59 手 → 0..1 */
    s += (blLoser === col ? -1 : 1) * (10 + 190 * urgency);
  }
  s += chasePressure(g, col);

  /* 领先时的简化奖励：子力越少，优势越难被翻盘。
     落后方在同一局面里得到相反的符号，双方对「兑子」的判断一致。 */
  if (lead > 50) s += (24 - totalPieces) * 0.5;

  /* 追猎梯度：领先时对手往往只剩一两枚子，距离本身就是进展。
     只奖励「对方占不到便宜」的己方子接近目标：被目标白吃不算追猎，
     同阶邀兑在领先时可以接受。距离越近分越高，避免来回摆动。 */
  if (lead > 50 && theirs.length){
    let prox = 0;
    for (i = 0; i < mine.length; i++){
      const mp = g.board[mine[i]];
      let nd = 99;
      if (mp.t === ROOSTER) continue;               /* 金鸡不受距离限制 */
      for (let hj = 0; hj < theirs.length; hj++){
        const hq = g.board[theirs[hj]];
        if (!canEat(mp, hq) || hq.t < mp.t) continue;
        const hd = movementDistance(g, mine[i], theirs[hj]);
        if (hd < nd) nd = hd;
      }
      if (nd === 1) prox += 14;
      else if (nd === 2) prox += 4;
      else if (nd === 3) prox += 1.5;
    }
    s += prox * Math.min(lead, 300) / 300;
  }

  /* 多子绞杀：领先时不必把兵力都堆在同一个目标上。让不同的子同时
     压住不同的敌子，对手可走的闲棋就更少——小子好收，先收小子，
     大子留到最后，此时对手的闲棋已经不多，更容易被逼进吃口。
     按「目标」计分：同一个目标有再多猎手也只算一次（两面夹击
     另有小加成），避免扎堆追杀；多个目标同时被压住另加一笔。 */
  if (lead > 50 && theirs.length >= 2){
    let covered = 0, coord = 0;
    for (i = 0; i < theirs.length; i++){
      const cq = g.board[theirs[i]];
      if (cq.t === ROOSTER) continue;        /* 金鸡会飞，围不住 */
      let bestD = 99, guards = 0, ci;
      for (ci = 0; ci < mine.length; ci++){
        const cp = g.board[mine[ci]];
        if (cp.t === ROOSTER) continue;
        if (!canEat(cp, cq) || cq.t < cp.t) continue;
        if (!sameBankSide(mine[ci], theirs[i])) continue;
        const cc = xy(mine[ci]), tc = xy(theirs[i]);
        const cd = Math.abs(cc.x - tc.x) + Math.abs(cc.y - tc.y);
        if (cd < bestD) bestD = cd;
        if (cd <= 2) guards++;
      }
      if (bestD > 3) continue;
      covered++;
      coord += bestD === 1 ? 8 : (bestD === 2 ? 3 : 1);
      if (guards >= 2) coord += 3;           /* 两面夹击，逃格被压缩 */
      if (VAL[cq.t] <= 22) coord += 1.5;     /* 小子更好收，先拿小的 */
    }
    if (covered >= 2) coord += 6;            /* 同时压住多枚敌子 */
    if (coord) s += coord * Math.min(lead, 300) / 300;
  }

  /* 机动性：金鸡的全盘飞行也会体现在这里 */
  let myMob = 0, opMob = 0;
  for (i = 0; i < mine.length; i++) myMob += Math.min(mvs[mine[i]].length, 20);
  for (i = 0; i < theirs.length; i++) opMob += Math.min(mvs[theirs[i]].length, 20);
  s += (myMob - opMob) * weights.mobility;

  /* 逼角与走闲棋：领先且对方只剩一两枚子时，把它往边角赶，
     压缩它的活动空间；机动性差就是「闲棋」的资本——我方有得等，
     对方没得等，只能先走进我方能吃到的范围（楚格茨旺）。 */
  if (lead > 50 && theirs.length && theirs.length <= 2){
    for (i = 0; i < theirs.length; i++){
      const tq = g.board[theirs[i]];
      if (tq.t === ROOSTER) continue;      /* 金鸡全盘飞行，逼角对它无效 */
      const txy = xy(theirs[i]);
      const edge = Math.min(txy.x - 1, W - txy.x, txy.y - 1, H - txy.y);
      if (edge === 0) s += 5;              /* 已贴边/角，活动空间被压缩 */
    }
    const tempo = myMob - opMob;
    if (tempo > 0) s += Math.min(tempo, 6) * 0.6;
  }

  /* 准备着法的价值：下一步能走到某个敌子旁边（再下一步可吃），
     这类「逼近威胁」不直接兑现，却正是清障、包抄、追猎的组成部分。
     只计目前还吃不到的目标，避免与上面的即时威胁重复；无吃子手数
     逼近 60 时逐步加权，逼 AI 在判和之前收束。 */
  const pot = 0.10 * (1 + Math.min(g.noCap || 0, 60) / 60);
  for (i = 0; i < mine.length; i++){
    const ap = g.board[mine[i]];
    let want = null;
    for (let wk = 0; wk < mvs[mine[i]].length; wk++){
      const wm = mvs[mine[i]][wk];
      if (wm.kind === "dive" || wm.kind === "thirst" || wm.kind === "self") continue;
      const nb = NEI[wm.to];
      for (let wn = 0; wn < nb.length; wn++){
        const wq = g.board[nb[wn]];
        if (!wq || !wq.rv || wq.c === col) continue;
        if (kindAt[mine[i]] && kindAt[mine[i]][nb[wn]] === "capture") continue;
        if (!canEat(ap, wq)) continue;
        if (!want) want = {};
        want[nb[wn]] = VAL[wq.t];
      }
    }
    if (want) for (const wj in want) s += pot * want[wj];
  }

  /* 位置：贴河更活；河中是安全屋——河中子不会被吃（只能被压），
     尤其龙进河后，敌方金鸡再也够不到它。敌方堵岸会把河中子冰封，
     这份保护价值随之大打折扣。 */
  const riverSafe = !ctx.bl || ctx.bl === col;
  for (i = 0; i < mine.length; i++){
    const c = xy(mine[i]);
    if (c.y === 3 || c.y === 5) s += 1.0;
    if (isRiver(mine[i])){
      if (riverSafe){
        s += 2.0 + 0.08 * VAL[g.board[mine[i]].t];
        /* 有敌方金鸡时，龙沉在河里比留在岸上安全得多 */
        if (g.board[mine[i]].t === DRAGON && opRooster >= 0) s += 8;
      } else {
        s += 1.0;               /* 被敌方堵岸冰封：仍然安全，但失去机动 */
      }
    }
  }

  /* 己方堵岸时，按龙、象与实际可吃目标的可达距离奖励进攻，
     翻棋没有按颜色固定的出生半场，不能把上下方向当成进展。 */
  if (ctx.bl === col){
    for (i = 0; i < mine.length; i++){
      p = g.board[mine[i]];
      if (p.t !== DRAGON && p.t !== ELEPHANT) continue;
      let nearest = Infinity;
      for (const target of theirs){
        if (!canEat(p, g.board[target])) continue;
        nearest = Math.min(nearest, movementDistance(g, mine[i], target));
      }
      if (nearest <= 3) s += (4 - nearest) * (2 + 0.02 * VAL[p.t]);
    }
  }

  /* 河格压子：按被压棋子的价值计价（河里只有龙/象会被压） */
  for (i = 0; i < RIVER_CELLS.length; i++){
    const t = g.board[RIVER_CELLS[i]];
    if (!t || !t.under) continue;
    const pv = 0.3 * VAL[t.under.t];
    s += t.c === col ? pv : -pv;
  }

  /* 堵岸：敌方河中子被冰封、双岸免疫；对方豹能引爆时价值打折 */
  if (ctx.bl){
    const bl = ctx.bl;
    let frozen = 0;
    for (i = 0; i < RIVER_CELLS.length; i++){
      const rp = g.board[RIVER_CELLS[i]];
      if (!rp) continue;
      if (rp.rv && rp.c !== bl) frozen += VAL[rp.t];
      if (rp.under && rp.under.c !== bl) frozen += VAL[rp.under.t];
    }
    /* 堵岸的基础价值按局面调整：双岸免疫本身值钱，但它的主要意义
       在于「冻住河中敌子」和「拦住敌方金鸡」。没有这两样时价值打折；
       己方在河边堆子堵住龙的入水口，则还要再扣。 */
    let bv = weights.blockadeBase + 0.3 * frozen;
    if (bl === col){
      if (opRooster >= 0) bv += 8;
      if (myDragon >= 0 && !isRiver(myDragon) && opRooster >= 0){
        let freeEntrances = 0;
        for (i = 0; i < N; i++){
          if (!touchesRiver(i) || isRiver(i) || g.board[i]) continue;
          freeEntrances++;
        }
        if (freeEntrances < 2) bv -= 8;     /* 自己的子堵住了龙的入水路线 */
      }
    } else if (myRooster >= 0){
      bv += 8;
    }
    let ownRiverland = 0;
    for (i = 0; i < mine.length; i++){
      if (!isBank(mine[i]) && touchesRiver(mine[i])) ownRiverland++;
    }
    if (ownRiverland >= 3) bv -= 6;          /* 河岸拥堵：拦了别人，也拦了自己 */
    if (ctx.dive[otherColor(bl)]) bv *= 0.55;   /* 对方随时可以炸掉堵岸 */
    /* 堵岸的另一个用处：把敌方金鸡拦在河界另一侧，己方龙才真正安全 */
    if (bl === col && myDragon >= 0 && opRooster >= 0 && !isRiver(myDragon)){
      const dy = xy(myDragon).y, ry = xy(opRooster).y;
      if ((dy < 4) !== (ry < 4)) bv += 16;
    }
    s += bl === col ? bv : -bv;
  }

  /* 堵岸先机：双岸能冻住河里的敌子、拦住敌方金鸡，占岸的两子还会
     免疫攻击——谁先占住一岸，谁就握着堵岸的主动。只占一岸时另一岸
     是空的：占岸方若能补上另一岸，堵岸几乎到手；对方若能先踏上去，
     这次堵岸就被拆了。这里给「半堵」和「踏岸先机」计价；双方都能
     踏岸时按争抢折价，避免把一手之争估成既成事实。 */
  if (!ctx.bl){
    const bankAt = {}, bankNum = { r: 0, b: 0 };
    let bankK;
    for (bankK = 0; bankK < BANK_CELLS.length; bankK++){
      const bankP = g.board[BANK_CELLS[bankK]];
      if (bankP && bankP.rv){
        bankAt[bankP.c] = BANK_CELLS[bankK];
        bankNum[bankP.c]++;
      }
    }
    const bankSides = [col, opp], bankLists = [mine, theirs];
    for (bankK = 0; bankK < 2; bankK++){
      const bankSide = bankSides[bankK];
      if (bankNum[bankSide] !== 1 || bankNum[otherColor(bankSide)] !== 0) continue;
      const heldBank = bankAt[bankSide];
      const openBank = heldBank === BANK_CELLS[0] ? BANK_CELLS[1] : BANK_CELLS[0];
      const canFill = canStepTo(bankLists[bankK], mvs, openBank, heldBank);
      const canDeny = canStepTo(bankLists[1 - bankK], mvs, openBank, -1);
      let bankVal = 10;                          /* 先占一岸 */
      if (canFill) bankVal += canDeny ? 4 : 9;   /* 另一岸在望；无人争抢则先机在握 */
      else if (canDeny) bankVal -= 4;            /* 对方随时能踏上空岸，先机不牢 */
      s += bankSide === col ? bankVal : -bankVal;
    }
    /* 两岸皆空：谁先能踏上一岸，谁就先握住堵岸的主动——占岸后对手
       必须回防另一岸。只在一方能踏、另一方不能踏时计价；双方都能踏
       就是互相争抢，先机抵消（这正是第一翻选在岸旁的价值）。 */
    if (bankNum.r === 0 && bankNum.b === 0){
      const mineCanBank = canStepTo(mine, mvs, BANK_CELLS[0], -1) ||
                        canStepTo(mine, mvs, BANK_CELLS[1], -1);
      const oppCanBank = canStepTo(theirs, mvs, BANK_CELLS[0], -1) ||
                       canStepTo(theirs, mvs, BANK_CELLS[1], -1);
      if (mineCanBank !== oppCanBank) s += mineCanBank ? 4 : -4;
    }
  }

  /* 敌方豹的引爆威胁：己方摆在 Y3–Y5 的子有被一波带走的风险 */
  if (ctx.bl && ctx.dive[opp]){
    let risk = 0;
    for (i = 0; i < N; i++){
      p = g.board[i];
      if (!p) continue;
      const pc = xy(i);
      if (pc.y < 3 || pc.y > 5) continue;
      if (p.rv && p.c === col) risk += VAL[p.t];
      if (p.under && p.under.c === col) risk += VAL[p.under.t];
    }
    s -= 0.18 * risk;
  }

  /* 豹的引爆期权：堵岸时双方都能把 Y3–Y5 一波带走。若己方的豹随时能炸，
     而敌人在这一带堆了更多子力，这张牌本身就有价值——己方大子阵亡后，
     豹的这手「全换」正是翻盘手段，因此落后时权重更高。
     暗棋身份未知，不计入爆区价值。 */
  if (ctx.bl){
    const zone = { r: 0, b: 0 };
    for (i = 0; i < N; i++){
      p = g.board[i];
      if (!p) continue;
      const zc = xy(i);
      if (zc.y < 3 || zc.y > 5) continue;
      if (p.rv) zone[p.c] += VAL[p.t];
      if (p.under && p.under.rv) zone[p.under.c] += VAL[p.under.t];
    }
    if (ctx.dive[col]){
      const net = zone[opp] - zone[col];
      if (net > 0) s += 0.22 * net * (myMat < opMat ? 1.3 : 1);
    }
    if (ctx.dive[opp]){
      const onet = zone[col] - zone[opp];
      if (onet > 0) s -= 0.22 * onet * (opMat < myMat ? 1.3 : 1);
    }
  }
  return s;
}

/* ---------- 暗棋：剩余未知棋子池 ---------- */
/* 双方各有一套 1..12 的棋子。已翻开的 (颜色, 种类) 是公开信息，
   已阵亡的 (颜色, 种类) 也不可能再出现在暗格里；剩下的才是暗子
   可能的身份，每个暗格在这个集合上均匀分布。
   unseenPool 保留所有候选身份；hiddenPool 只接受与暗格数一致的完整池。 */
function unseenPool(g){
  const seen = { r: {}, b: {} };
  let i, p;
  for (i = 0; i < N; i++){
    p = g.board[i];
    if (!p) continue;
    if (p.rv) seen[p.c][p.t] = true;
    if (p.under) seen[p.under.c][p.under.t] = true;   /* 压住的子也是明子 */
  }
  const pool = [];
  ["r", "b"].forEach(function(c){
    const caps = (g.caps && g.caps[c]) || [];
    for (let t = 1; t <= 12; t++){
      if (seen[c][t] || caps.indexOf(t) >= 0) continue;
      pool.push({ c: c, t: t });
    }
  });
  return pool;
}
function hiddenPool(g){
  let hidden = 0;
  for (let cell = 0; cell < N; cell++){
    if (g.board[cell] && !g.board[cell].rv) hidden++;
  }
  if (!hidden) return [];
  const pool = unseenPool(g);
  return pool.length === hidden ? pool : null;
}

function combinations(total, selected){
  if (selected < 0 || selected > total) return 0;
  let result = 1;
  for (let index = 1; index <= selected; index++){
    result *= (total - index + 1) / index;
  }
  return result;
}

function publicOutcomes(g, action){
  const groups = [[], []];
  for (let cell = 0; cell < N; cell++){
    const piece = g.board[cell];
    if (!piece || piece.rv) continue;
    const row = xy(cell).y;
    const destroyed = action && action.kind === "dive" && row >= 3 && row <= 5;
    groups[destroyed ? 1 : 0].push(cell);
  }
  const hidden = groups[0].length + groups[1].length;
  if (!hidden) return [{ game: cloneG(g), probability: 1 }];
  let pool = unseenPool(g);
  if (pool.length < hidden){
    pool = [];
    for (const color of ["r", "b"]){
      for (let type = 1; type <= 12; type++) pool.push({ c: color, t: type });
    }
  }
  const reds = pool.filter(piece => piece.c === "r");
  const blacks = pool.filter(piece => piece.c === "b");
  const outcomes = [];
  const surviving = groups[0].length, destroyed = groups[1].length;
  const survivorWays = combinations(pool.length, surviving);
  const destroyedWays = combinations(pool.length - surviving, destroyed);
  for (let survivingReds = Math.max(0, surviving - blacks.length);
    survivingReds <= Math.min(surviving, reds.length); survivingReds++){
    const survivingBlacks = surviving - survivingReds;
    const survivorProbability = combinations(reds.length, survivingReds) *
      combinations(blacks.length, survivingBlacks) / survivorWays;
    const remainingReds = reds.length - survivingReds;
    const remainingBlacks = blacks.length - survivingBlacks;
    for (let destroyedReds = Math.max(0, destroyed - remainingBlacks);
      destroyedReds <= Math.min(destroyed, remainingReds); destroyedReds++){
      const probability = survivorProbability * combinations(remainingReds, destroyedReds) *
        combinations(remainingBlacks, destroyed - destroyedReds) / destroyedWays;
      const game = cloneG(g);
      const redCounts = [survivingReds, destroyedReds];
      let redIndex = 0, blackIndex = 0;
      for (let group = 0; group < groups.length; group++){
        for (let index = 0; index < groups[group].length; index++){
          const identity = index < redCounts[group] ? reds[redIndex++] : blacks[blackIndex++];
          const piece = game.board[groups[group][index]];
          piece.c = identity.c;
          piece.t = identity.t;
        }
      }
      outcomes.push({ game: game, probability: probability });
    }
  }
  return outcomes;
}
/* 翻棋的期望值：对暗格可能出现的每种身份各估一次，按等概率平均。
   注意：这里只使用「可能的身份」，绝不读取该格真实的暗子。 */
function expectedFlip(g, pi, cell, pool, weights){
  const col = g.pcolor[pi];
  let sum = 0, i;
  for (i = 0; i < pool.length; i++){
    const g2 = cloneG(g);
    const c = g2.board[cell];
    c.c = pool[i].c; c.t = pool[i].t;
    applyAction(g2, { kind: "flip", i: cell });
    for (const outcome of publicOutcomes(g2, null)){
      const t = terminalScore(outcome.game, pi);
      const q = t === null ? oppBestCapture(outcome.game, 1 - pi, col, weights) : null;
      const score = t !== null ? t : (q !== null ? q : evalPos(outcome.game, col, weights));
      sum += outcome.probability * score;
    }
  }
  return sum / pool.length;
}

/* ---------- 残局搜索 ---------- */
/* 全明局面用 alpha-beta，暗棋局面用公开身份池的机会分支与候选裁剪。
   搜索按总节点预算截断，不依赖真实时间，测试与对局都可复现。 */
const SEARCH_INF = 1e9;
const NODE_BUDGET = 6000;
const SEARCH_MAX_PIECES = 12;   /* 全明中残局启用搜索；更多棋子时仍用期望估值 */
const QUIESCENCE_ENDGAME_DEPTH = 2;
const QUIESCENCE_MIDGAME_DEPTH = 1;

function hasHidden(g){
  for (let i = 0; i < N; i++) if (g.board[i] && !g.board[i].rv) return true;
  return false;
}
function pieceCount(g){
  let n = 0;
  for (let i = 0; i < N; i++){
    if (g.board[i]) n += g.board[i].under ? 2 : 1;
  }
  return n;
}
/* 在克隆局面上走一步，并同步无吃子计数与长捉计数（与 state.doMove 的语义一致） */
function applyAction(g, a){
  if (a.kind === "flip"){
    const piece = g.board[a.i];
    piece.rv = true;
    g.chase = null;
    if (!g.firstFlip){
      g.firstFlip = true;
      g.pcolor[0] = piece.c;
      g.pcolor[1] = otherColor(piece.c);
    }
    g.turn = 1 - g.turn;
    return false;
  }
  const moved = g.board[a.from];
  const ev = applyMove(g, a);
  let ate = false;
  /* 与 state.doFlip / doMove 保持一致：翻棋会重置长捉，走子才更新计数 */
  if (moved) updateChase(g, moved.uid, moved.c);
  else g.chase = null;
  for (let i = 0; i < ev.length; i++){
    const t = ev[i].type;
    if (t === "eat" || t === "trade" || t === "thirst" || t === "boom"){ ate = true; break; }
  }
  g.noCap = ate ? 0 : (g.noCap || 0) + 1;
  g.turn = 1 - g.turn;
  return ate;
}
/* ---------- 一步兑现：只按公开信息预演对手的吃子 ---------- */
/* 我方走完一手、轮到对手时，枚举对手「已翻开」棋子中净赚（attackGain > 0）
   的吃子，取兑现后对我方最不利的一手的分。暗子不能吃子，因此这里不读取
   任何暗子的颜色或身份；没有可兑现的吃子时返回 null。
   用途：一步估值若只把对手的反吃记成「威胁」，会低估「现在吃一个、
   下一手被白吃一个更大的」这类兑子。 */
function oppBestCapture(g, oppPi, col, weights){
  const opp = g.pcolor[oppPi];
  const bl = blockadeColor(g);
  let best = null, i, k;
  for (i = 0; i < N; i++){
    const p = g.board[i];
    if (!p || !p.rv || p.c !== opp) continue;
    const ms = movesFor(g, i), km = {};
    for (k = 0; k < ms.length; k++) km[ms[k].to] = ms[k].kind;
    const ctx = { kindAt: {}, mvs: {}, bl: bl, dive: { r: false, b: false } };
    ctx.kindAt[i] = km;
    for (k = 0; k < ms.length; k++){
      const a = ms[k];
      if (a.kind !== "capture") continue;
      const q = g.board[a.to];
      if (!q || !q.rv || q.c !== col) continue;
      if (attackGain(g, i, a.to, ctx) <= 0) continue;
      const g2 = cloneG(g);
      applyAction(g2, a);
      const t = terminalScore(g2, oppPi);
      const sc = (t !== null) ? -t : evalPos(g2, col, weights);
      if (best === null || sc < best) best = sc;
    }
  }
  return best;
}
/* 我方走完一手后的估分：先让对手兑现最赚的一手吃子，再静态估值。 */
function onePlyScore(g, pi, act, col, weights){
  let sum = 0;
  for (const outcome of publicOutcomes(g, act)){
    const g2 = outcome.game;
    applyAction(g2, act);
    const t = terminalScore(g2, pi);
    const q = t === null ? oppBestCapture(g2, 1 - pi, col, weights) : null;
    const score = t !== null ? t : (q !== null ? q : evalPos(g2, col, weights));
    sum += outcome.probability * score;
  }
  return sum;
}
/* 着法排序：吃子、压子优先，让 alpha-beta 尽早剪枝 */
function orderActions(g, acts, nodes){
  const arr = [];
  let i, a, d, p, pr;
  for (i = 0; i < acts.length; i++){
    a = acts[i]; pr = 0;
    if (a.kind === "flip"){ pr = -1; }
    else {
      d = g.board[a.to]; p = g.board[a.from];
      if (a.kind === "dive") pr = 1;
      else if (a.kind === "thirst") pr = p ? -VAL[p.t] : 0;
      else if (a.kind === "press") pr = d ? 0.5 * VAL[d.t] : 0;
      else if (d && d.rv && p){
        pr = VAL[d.t] - (d.c === p.c ? 2 * VAL[d.t] : 0);
        if (d.t === p.t) pr -= VAL[p.t];
      }
      if (a.kind === "move" && nodes){
        pr += Math.min(20, (nodes.history.get(a.from + ":" + a.to) || 0) / 20);
      }
    }
    arr.push({ a: a, pr: pr, i: i });
  }
  arr.sort(function(x, y){ return (y.pr - x.pr) || (x.i - y.i); });
  const out = [];
  for (i = 0; i < arr.length; i++) out.push(arr[i].a);
  return out;
}
function sameAction(a, b){
  if (!a || !b || a.kind !== b.kind) return false;
  return a.kind === "flip" ? a.i === b.i : a.from === b.from && a.to === b.to;
}
/* 搜索只在全盘明棋的残局调用。身份、颜色已公开；附加长捉状态和计数，
   避免把规则上不同的节点误认为同一局面。 */
function searchKey(g, pi){
  const ch = g.chase;
  const chaseKey = ch
    ? [ch.by, ch.chaserUid, ch.targetUid, ch.rounds, ch.pending ? 1 : 0].join(":")
    : "-";
  return positionKey(g) + "|" + pi + "|" + (g.noCap || 0) + "|" + chaseKey;
}
function terminalSearchScore(g, pi, col, weights){
  const previous = 1 - pi;
  const score = terminalScore(g, previous);
  if (score === null) return null;
  if (score === 0) return drawScore(g, col, weights);
  return g.pcolor[previous] === col ? score : -score;
}
/* 叶节点延伸：小残局或没有普通移动时强制走子，避免把停着不动当作合法选择。
   其它局面保留战术延伸；深度和共用节点预算限制延伸范围。 */
function quiescence(g, pi, col, alpha, beta, qdepth, nodes, counted){
  if (!counted && nodes.n >= nodes.max){ nodes.aborted = true; return evalPos(g, col, nodes.weights); }
  if (!counted) nodes.n++;
  if (nodes.aborted) return evalPos(g, col, nodes.weights);
  if (!counted){
    const terminal = terminalSearchScore(g, pi, col, nodes.weights);
    if (terminal !== null) return terminal;
  }
  const stand = evalPos(g, col, nodes.weights);
  if (qdepth <= 0) return stand;
  if (nodes.n >= nodes.max){ nodes.aborted = true; return stand; }

  const color = g.pcolor[pi], maxing = color === col;
  const legal = allActions(g, pi);
  const mandatory = pieceCount(g) <= 4 || !legal.some(action => action.kind === "move");
  if (!mandatory && maxing){
    if (stand >= beta) return stand;
    if (stand > alpha) alpha = stand;
  } else if (!mandatory){
    if (stand <= alpha) return stand;
    if (stand < beta) beta = stand;
  }
  const acts = mandatory ? legal : legal.filter(a =>
    a.kind === "capture" || a.kind === "self" || a.kind === "press" ||
    a.kind === "thirst" || a.kind === "dive"
  );
  if (!acts.length) return stand;
  const ordered = orderActions(g, acts, nodes);
  let best = mandatory ? (maxing ? -SEARCH_INF : SEARCH_INF) : stand;
  for (let i = 0; i < ordered.length; i++){
    if (nodes.aborted) break;
    const g2 = cloneG(g);
    applyAction(g2, ordered[i]);
    const value = quiescence(g2, 1 - pi, col, alpha, beta, qdepth - 1, nodes, false);
    if (nodes.aborted) break;
    if (maxing){
      if (value > best) best = value;
      if (best > alpha) alpha = best;
    } else {
      if (value < best) best = value;
      if (best < beta) beta = best;
    }
    if (beta <= alpha) break;
  }
  return best;
}
/* 搜到判和时的回退分：和棋本身价值相同，但用一层很薄的位置分打破平局，
   避免「所有着法都判和」时随机乱走，把最后的实战机会也丢掉。 */
function drawScore(g, col, weights){ return 1e-3 * evalPos(g, col, weights); }

/* 极小化极大：返回值始终从 col（AI 一方）的视角计分。 */
function searchNode(g, pi, depth, col, alpha, beta, nodes){
  if (nodes.n >= nodes.max){ nodes.aborted = true; return evalPos(g, col, nodes.weights); }
  nodes.n++;
  if (nodes.aborted) return evalPos(g, col, nodes.weights);
  const color = g.pcolor[pi];
  /* 所有搜索节点都是刚走完一步的局面；复用正式终局判定，保证双方同灭、
     困毙、长捉和和棋改判与对局逻辑一致。terminalScore 从上一手行棋方计分。 */
  const terminal = terminalSearchScore(g, pi, col, nodes.weights);
  if (terminal !== null){
    return terminal;
  }
  if (depth <= 0){
    return quiescence(g, pi, col, alpha, beta, nodes.qDepth, nodes, true);
  }
  if (nodes.n >= nodes.max){ nodes.aborted = true; return evalPos(g, col, nodes.weights); }

  const alphaOrig = alpha, betaOrig = beta;
  const key = searchKey(g, pi);
  const cached = nodes.tt.get(key);
  let preferred = null;
  if (cached){
    nodes.hits++;
    preferred = cached.move;
    if (cached.depth >= depth){
      if (cached.flag === "exact") return cached.score;
      if (cached.flag === "lower" && cached.score > alpha) alpha = cached.score;
      else if (cached.flag === "upper" && cached.score < beta) beta = cached.score;
      if (beta <= alpha) return cached.score;
    }
  }
  const acts = allActions(g, pi);
  if (!acts.length) return color === col ? -WIN : WIN;   /* 困毙 */
  const maxing = color === col;
  let best = maxing ? -SEARCH_INF : SEARCH_INF, bestMove = null;
  const ordered = orderActions(g, acts, nodes);
  if (preferred){
    const preferredAt = ordered.findIndex(a => sameAction(a, preferred));
    if (preferredAt > 0) ordered.unshift(ordered.splice(preferredAt, 1)[0]);
  }
  for (let i = 0; i < ordered.length; i++){
    if (nodes.aborted) break;
    const g2 = cloneG(g);
    applyAction(g2, ordered[i]);
    const v = searchNode(g2, 1 - pi, depth - 1, col, alpha, beta, nodes);
    if (nodes.aborted) break;
    if (maxing){
      if (v > best){ best = v; bestMove = ordered[i]; }
      if (best > alpha) alpha = best;
    } else {
      if (v < best){ best = v; bestMove = ordered[i]; }
      if (best < beta) beta = best;
    }
    if (beta <= alpha){
      nodes.cutoffs++;
      const action = ordered[i];
      if (action.kind === "move"){
        const historyKey = action.from + ":" + action.to;
        nodes.history.set(historyKey, (nodes.history.get(historyKey) || 0) + depth * depth);
      }
      break;
    }
  }
  if (!nodes.aborted){
    const flag = best <= alphaOrig ? "upper" : (best >= betaOrig ? "lower" : "exact");
    const old = nodes.tt.get(key);
    if (!old || depth >= old.depth) nodes.tt.set(key, { depth: depth, score: best, flag: flag, move: bestMove });
  }
  return best;
}
/* 根节点逐层加深，全部迭代共用节点预算；超出就沿用上一层的完整结果。
   根节点每一手都开全窗口：共享 alpha 虽然省节点，却会把「不如当前
   最优」的着法截断成与最优相同的分数，平局随机时就会选中差着。 */
function rootSearch(g, pi, maxDepth, budget, weights, stats){
  const col = g.pcolor[pi];
  let acts = allActions(g, pi);
  let best = null;
  const tt = new Map();
  const pieces = pieceCount(g);
  const qDepth = pieces <= 8 ? QUIESCENCE_ENDGAME_DEPTH : QUIESCENCE_MIDGAME_DEPTH;
  const nodes = {
    n: 0, max: budget, aborted: false, tt: tt, qDepth: qDepth, weights: weights,
    history: new Map(), hits: 0, cutoffs: 0
  };
  for (let d = 1; d <= maxDepth; d++){
    const cur = [];
    let complete = true, i, a, g2, sc;
    for (i = 0; i < acts.length; i++){
      a = acts[i];
      if (a.kind === "flip"){ complete = false; break; }
      if (nodes.n >= budget){ nodes.aborted = true; complete = false; break; }
      g2 = cloneG(g);
      applyAction(g2, a);
      sc = searchNode(g2, 1 - pi, d - 1, col, -SEARCH_INF, SEARCH_INF, nodes);
      if (nodes.aborted){ complete = false; break; }
      cur.push({ a: a, sc: sc });
    }
    if (!complete) break;
    best = cur;
    stats.depth = d;
    if (nodes.n >= budget) break;
    /* 下一层按本层分数排序：最有希望的着法先搜，剪枝更早生效 */
    const sorted = cur.slice().sort(function(x, y){ return y.sc - x.sc; });
    const next = [];
    for (i = 0; i < sorted.length; i++) next.push(sorted[i].a);
    acts = next;
  }
  stats.nodes = nodes.n;
  stats.aborted = nodes.aborted;
  stats.ttHits = nodes.hits;
  stats.cutoffs = nodes.cutoffs;
  return best;
}

function beliefOutcomes(g, action, col, nodes){
  let variants;
  if (action.kind === "flip"){
    const pool = hiddenPool(g);
    if (!pool || !pool.length) return null;
    const samples = pool.length <= 6 ? pool.length : Math.min(pool.length, nodes.samples);
    variants = [];
    for (let index = 0; index < samples; index++){
      const identity = pool[Math.floor((index + 0.5) * pool.length / samples)];
      const game = cloneG(g);
      game.board[action.i].c = identity.c;
      game.board[action.i].t = identity.t;
      applyAction(game, action);
      for (const outcome of publicOutcomes(game, null)){
        outcome.probability /= samples;
        outcome.applied = true;
        variants.push(outcome);
      }
    }
  } else {
    variants = publicOutcomes(g, action);
  }
  const unknownBlast = action.kind === "dive" && g.board.some(function(piece, cell){
    return piece && !piece.rv && xy(cell).y >= 3 && xy(cell).y <= 5;
  });
  for (const outcome of variants){
    if (nodes.n >= nodes.max){ nodes.aborted = true; return null; }
    nodes.n++;
    if (!outcome.applied) applyAction(outcome.game, action);
    const terminal = terminalScore(outcome.game, g.turn);
    outcome.terminal = terminal !== null;
    outcome.leafOnly = unknownBlast;
    outcome.score = terminal === null ? evalPos(outcome.game, col, nodes.weights)
      : (terminal === 0 ? drawScore(outcome.game, col, nodes.weights)
        : (g.pcolor[g.turn] === col ? terminal : -terminal));
  }
  return variants;
}

function beliefActionScore(outcomes, depth, col, nodes){
  let sum = 0;
  for (const outcome of outcomes){
    const value = depth <= 1 || outcome.terminal || outcome.leafOnly ? outcome.score
      : beliefNode(outcome.game, depth - 1, col, nodes);
    if (nodes.aborted) return 0;
    sum += outcome.probability * value;
  }
  return sum;
}

function beliefNode(g, depth, col, nodes){
  const maxing = g.pcolor[g.turn] === col;
  const candidates = [];
  for (const action of allActions(g, g.turn)){
    const outcomes = beliefOutcomes(g, action, col, nodes);
    if (!outcomes || nodes.aborted) return 0;
    candidates.push({ a: action, outcomes: outcomes, sc: beliefActionScore(outcomes, 1, col, nodes) });
  }
  if (!candidates.length) return maxing ? -WIN : WIN;
  candidates.sort(function(first, second){ return maxing ? second.sc - first.sc : first.sc - second.sc; });
  if (depth <= 1) return candidates[0].sc;
  let best = maxing ? -SEARCH_INF : SEARCH_INF;
  for (const candidate of candidates.slice(0, nodes.width)){
    const value = beliefActionScore(candidate.outcomes, depth, col, nodes);
    if (nodes.aborted) return 0;
    best = maxing ? Math.max(best, value) : Math.min(best, value);
  }
  return best;
}

function beliefRoot(g, pi, scored, maxDepth, budget, weights, opts, stats){
  const hidden = g.board.filter(piece => piece && !piece.rv).length;
  const nodes = {
    n: 0, max: Math.min(budget, hidden > 6 ? 512 : budget), aborted: false, weights: weights,
    width: opts.beliefWidth || (hidden > 6 ? 2 : 4), samples: opts.chanceSamples || 2
  };
  let candidates = scored.slice().sort(function(first, second){ return second.sc - first.sc; })
    .slice(0, opts.rootWidth || (hidden > 6 ? 2 : 4));
  let best = null;
  for (let depth = 2; depth <= Math.min(maxDepth, 3); depth++){
    const current = [];
    for (const candidate of candidates){
      const outcomes = beliefOutcomes(g, candidate.a, g.pcolor[pi], nodes);
      if (!outcomes || nodes.aborted) break;
      const score = beliefActionScore(outcomes, depth, g.pcolor[pi], nodes);
      if (nodes.aborted) break;
      current.push({ a: candidate.a, sc: score });
    }
    if (nodes.aborted || current.length !== candidates.length) break;
    best = current;
    stats.depth = depth;
    candidates = current.slice().sort(function(first, second){ return second.sc - first.sc; });
  }
  stats.nodes = nodes.n;
  stats.aborted = nodes.aborted;
  return best;
}

/* ---------- 选着 ---------- */
/* 先手尚未定色：第一翻会决定 AI 执哪一方。对每个候选暗格按公开的
   暗子池做期望估值——假设翻出身份 q，AI 就执 q 的颜色，从该颜色的
   视角估分，再按等概率平均。岸旁的落点因此会得到「下一手踏岸」的
   先机权重。全程不读取暗格的真实身份。 */
function pickOpeningFlip(g, acts, weights, random){
  const pool = hiddenPool(g), scored = [];
  let i, k, cell, sum, g2, p, q;
  if (!pool || !pool.length) return pickOpeningFallback(acts, random);
  for (i = 0; i < acts.length; i++){
    cell = acts[i].i;
    sum = 0;
    for (k = 0; k < pool.length; k++){
      q = pool[k];
      g2 = cloneG(g);
      p = g2.board[cell];
      p.c = q.c; p.t = q.t;
      applyAction(g2, acts[i]);
      sum += evalPos(g2, q.c, weights);
    }
    scored.push({ a: acts[i], sc: sum / pool.length });
  }
  let max = -Infinity;
  for (i = 0; i < scored.length; i++) if (scored[i].sc > max) max = scored[i].sc;
  const top = [];                       /* 同分落点里随机挑，保留开局变化 */
  for (i = 0; i < scored.length; i++) if (scored[i].sc >= max - 1e-9) top.push(scored[i].a);
  return top[random() * top.length | 0];
}
/* 池子对不上（非标准摆局）时的经验规则：翻中路，后续机动性更好。 */
function pickOpeningFallback(acts, random){
  let best = acts[0], bs = -1e9;
  for (let i = 0; i < acts.length; i++){
    const c = xy(acts[i].i);
    const sc = -Math.abs(c.x - 2.5) * 0.6 - Math.abs(c.y - 4) * 0.25 + random() * 0.6;
    if (sc > bs){ bs = sc; best = acts[i]; }
  }
  return best;
}

/* opts:
     depth         搜索深度上限（默认按阶段取 2..6；1 表示只做一步评估）
     budget        加深搜索的总节点预算（默认 NODE_BUDGET；不含初始一步估值）
     history       最近对局的公开局面键数组（重复局面惩罚，可含当前局面）
     weights       覆盖 DEFAULT_WEIGHTS 中的估值参数
     deterministic true 时不调用随机源，稳定返回最优着
     seed / random 固定种子或注入随机函数
     hiddenSearch  false 时禁用暗棋加深搜索
     chanceSamples 大于六种未知身份时的分层样本数，默认 2
     rootWidth / beliefWidth 暗棋根节点 / 内部节点候选数
     stats         写入节点数、完成深度、截断状态与候选评分 */
export function aiPick(g, pi, opts){
  if (!g || !g.pcolor) return null;
  g = cloneG(g, true);
  opts = opts || {};
  g.turn = pi;
  const random = opts.deterministic ? function(){ return 0; }
    : (opts.random || (opts.seed !== undefined ? createRandom(opts.seed) : Math.random));
  const weights = Object.assign({}, DEFAULT_WEIGHTS, opts.weights || {});
  const col = g.pcolor[pi];
  const stats = opts.stats || {};
  Object.assign(stats, { nodes: 0, depth: 0, aborted: false, ttHits: 0, cutoffs: 0, phase: "opening" });
  const acts = allActions(g, pi);
  if (!acts.length) return null;
  if (!col) return pickOpeningFlip(g, acts, weights, random);

  const budget = Math.max(1, Math.floor(opts.budget || NODE_BUDGET));
  const maxDepth = opts.depth || (pieceCount(g) <= 4 ? 6 : (pieceCount(g) <= 8 ? (g.noCap >= 25 ? 4 : 3) : 2));
  const pool = hiddenPool(g);
  let scored = [], i, act, sc;

  /* 无吃子手数逼近 60 手：领先方被判和等于输。此时翻开暗棋是打破
     僵局的唯一手段——翻开可能得到己方强子，也可能让挡路的敌子变成
     可吃目标。静态估值看不到这层「未来兑现」，翻棋会一直略输于
     原地腾挪，于是双方在残局里来回兜圈。给接近上限时的翻棋加一笔
     随子力优势放大的紧迫分，让领先方主动去开锁。 */
  let flipUrgency = 0;
  if (g.noCap >= 40){
    const leadNow = materialLead(g, col);
    if (leadNow > 0){
      flipUrgency = (g.noCap - 40) * Math.min(1, leadNow / 150);
    }
  }

  /* 一步制胜就直接兑现：搜索能算出「三步后必胜」，
     但有立即结束的着法时没有理由再兜圈子。 */
  const instant = [];
  for (i = 0; i < acts.length; i++){
    act = acts[i];
    if (act.kind === "flip") continue;
    let certainWin = true;
    for (const outcome of publicOutcomes(g, act)){
      applyAction(outcome.game, act);
      if (terminalScore(outcome.game, pi) !== WIN){ certainWin = false; break; }
    }
    if (certainWin) instant.push(act);
  }
  if (instant.length){
    stats.phase = "win";
    return instant[random() * instant.length | 0];
  }

  /* 全明中残局先做 alpha-beta；暗棋则在一步期望估值之后按公开机会分支加深。 */
  let searched = null;
  stats.phase = hasHidden(g) ? "hidden" : "visible";
  if (!hasHidden(g) && pieceCount(g) <= SEARCH_MAX_PIECES && maxDepth >= 2){
    searched = rootSearch(g, pi, maxDepth, budget, weights, stats);
  }

  if (searched){
    scored = searched;
  } else {
    for (i = 0; i < acts.length; i++){
      act = acts[i];
      if (act.kind === "flip"){
        /* 无法重建暗子池（非标准摆局）时按「局面不变」计价。绝不能给一个
           固定的小正数：局面估值常常是几百的负数，那会让 AI 永远翻棋。 */
        sc = pool && pool.length ? expectedFlip(g, pi, act.i, pool, weights)
                                 : evalPos(g, col, weights);
        sc += flipUrgency + random() * 0.3;
      } else {
        sc = onePlyScore(g, pi, act, col, weights);
        sc += random() * 0.05;
      }
      scored.push({ a: act, sc: sc });
    }
  }
  if (hasHidden(g) && pool && opts.hiddenSearch !== false && maxDepth >= 2){
    const hiddenDepth = opts.depth || (pool.length <= 6 ? 3 : 2);
    const refined = beliefRoot(g, pi, scored, hiddenDepth, budget, weights, opts, stats);
    if (refined){
      scored = refined;
      for (const entry of scored){
        if (entry.a.kind === "flip") entry.sc += flipUrgency;
      }
    }
  }
  if (stats.depth === 0) stats.depth = 1;
  stats.candidates = scored.length;

  /* 重复局面惩罚：优势方最忌讳在残局里来回兜圈。落后方则相反——
     原地兜圈把棋局拖到 60 手判和，正是它最便宜的防守。所以这一项
     只对领先方生效，并随无吃子手数逼近上限而加重：领先方必须主动
     打破循环，哪怕弃掉被长捉的子——弃子会重置吃子计数，也让压在
     手里的子力重新获得兑现的机会。
     历史局面记录的是换手后的状态，模拟动作也必须完成换手后再比较。 */
  const history = opts.history;
  const repLead = materialLead(g, col);
  /* 判和会改判对方负时，拖到判和正是领先方的胜利，不该再惩罚重复局面 */
  const drawWin = blockadeDrawLoser(g, true) === otherColor(col);
  if (history && history.length && repLead > 0 && !drawWin){
    const repGap = g.noCap > 30 ? g.noCap - 30 : 0;
    const repW = (6 + repGap * 3) * Math.min(1, repLead / 150);
    for (i = 0; i < scored.length; i++){
      act = scored[i].a;
      if (act.kind === "flip") continue;
      const hg = publicOutcomes(g, act)[0].game;
      applyAction(hg, act);
      const key = positionKey(hg);
      let hits = 0;
      for (let h = history.length - 1; h >= 0 && h >= history.length - 16; h--){
        if (history[h] === key) hits++;
      }
      if (hits) scored[i].sc -= repW * hits;
    }
  }

  if (!scored.length) return null;
  if (opts.stats) stats.scores = scored.map(entry => ({ action: entry.a, score: entry.sc }));
  let max = -Infinity;
  for (i = 0; i < scored.length; i++) if (scored[i].sc > max) max = scored[i].sc;

  if (opts.deterministic){
    let best = scored[0];
    for (i = 1; i < scored.length; i++) if (scored[i].sc > best.sc) best = scored[i];
    return best.a;
  }

  /* 在「近似最优」里随机挑一个：保留变化，但不再被噪声带偏。
     判和/败势的分数很小（来自 drawScore），此时不给随机余量，
     让位置分真正起到打破平局的作用。 */
  const margin = (max >= WIN || max < 1) ? 0 : 0.8;
  const top = [];
  for (i = 0; i < scored.length; i++) if (scored[i].sc >= max - margin) top.push(scored[i].a);
  return top[random() * top.length | 0];
}

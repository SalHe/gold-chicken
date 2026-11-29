import { aiPick, cloneG } from "./ai.js";

export function createAIClient(source){
  const workerSource = source === undefined
    ? (typeof __AI_WORKER_SOURCE__ === "string" ? __AI_WORKER_SOURCE__ : "") : source;
  let worker = null, pending = null, nextId = 0, disabled = false;

  function dispose(){
    if (worker) worker.terminate();
    worker = null;
  }
  function finish(action, stats){
    const request = pending;
    pending = null;
    if (!request) return;
    if (request.options.stats && stats) Object.assign(request.options.stats, stats);
    request.done(action);
  }
  function fallback(){
    dispose();
    disabled = true;
    const request = pending;
    if (request) finish(aiPick(request.game, request.player, request.options));
  }
  function cancel(){
    if (!pending) return;
    pending = null;
    dispose();
  }
  function pick(game, player, options, done){
    cancel();
    pending = {
      id: ++nextId, game: cloneG(game, true), player: player, options: options || {}, done: done
    };
    if (!worker && !disabled && workerSource && typeof Worker !== "undefined"){
      let url;
      try{
        url = URL.createObjectURL(new Blob([workerSource], { type: "text/javascript" }));
        worker = new Worker(url);
        const activeWorker = worker;
        worker.onmessage = function(event){
          if (worker !== activeWorker) return;
          if (!pending || event.data.id !== pending.id) return;
          if (event.data.error){ fallback(); return; }
          finish(event.data.action, event.data.stats);
        };
        worker.onerror = function(event){
          if (worker !== activeWorker) return;
          if (event.preventDefault) event.preventDefault();
          fallback();
        };
      }catch(error){
        disabled = true;
        dispose();
      }finally{
        if (url) URL.revokeObjectURL(url);
      }
    }
    if (!worker){ fallback(); return; }
    try{
      worker.postMessage({
        id: pending.id, game: pending.game, player: player,
        options: Object.assign({}, pending.options, { stats: undefined })
      });
    }catch(error){ fallback(); }
  }
  return { pick: pick, cancel: cancel, isPending: function(){ return pending !== null; } };
}

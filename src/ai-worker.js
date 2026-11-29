import { aiPick } from "./ai.js";

globalThis.onmessage = function(event){
  const { id, game, player, options } = event.data;
  try{
    const stats = {};
    const action = aiPick(game, player, Object.assign({}, options, { stats: stats }));
    globalThis.postMessage({ id: id, action: action, stats: stats });
  }catch(error){
    globalThis.postMessage({ id: id, error: String(error) });
  }
};

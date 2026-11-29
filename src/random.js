export function createRandom(seed){
  let state = 2166136261;
  const text = String(seed);
  for (let index = 0; index < text.length; index++){
    state = Math.imul(state ^ text.charCodeAt(index), 16777619);
  }
  return function(){
    state = (state + 0x6d2b79f5) | 0;
    let value = Math.imul(state ^ (state >>> 15), 1 | state);
    value ^= value + Math.imul(value ^ (value >>> 7), 61 | value);
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
  };
}

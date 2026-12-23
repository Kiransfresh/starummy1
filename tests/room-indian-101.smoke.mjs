// Real Socket.IO clients against a local server with a test wallet:
// create room, join room, 106-card deal, reconnect and rejoin.
import assert from 'node:assert/strict';
import {once} from 'node:events';
import {registerHooks} from 'node:module';
import {io} from 'socket.io-client';
import {normalizeSplitRules} from '../server/splitRules.js';
const rules = JSON.stringify(normalizeSplitRules({enabled:false,autoPopup:false}));
registerHooks({load(url, ctx, next) {
  const stub = source => ({format:'module',shortCircuit:true,source});
  if (url.endsWith('/server/rejoinWallet.js')) return stub('export async function verifyWalletIdentity(t){if(!t?.startsWith("fixture:"))throw Error("test identity required");return t.slice(8)}; export async function requireRoomBalance(){}; export const effectiveCoins=x=>x.coins||0;');
  if (url.endsWith('/server/prizeWallet.js')) return stub('export const walletDb=()=>({}); export const loadPrizeRules=async()=>('+rules+');export async function fundPool(db,x){x.assertEligible();return {state:"funded"}};export async function settlePool(){return {settled:true}};export async function refundUnstartedPool(){return {refunded:true}}');
  if (url.endsWith('/server/playBilling.js')) return stub('export const billingConfigured=()=>false; export async function verifyAndCreditPlayPurchase(){throw Error("disabled")};');
  const loaded = next(url, ctx);
  if (url !== new URL('../server.js',import.meta.url).href) return loaded;
  const source = String(loaded.source).replace(/const (START_[A-Z_]+_MS|INITIAL_[A-Z_]+_MS) = \d+;/g,'const $1 = 12;')
    .replace('const START_COUNTDOWN_SECONDS = 3;', 'const START_COUNTDOWN_SECONDS = 0;');
  return {...loaded,source:source + '\nexport { httpServer, games, finishRound };'};
}});
process.env.PORT = '0';
const {httpServer,games,finishRound} = await import('../server.js');
if (!httpServer.listening) await once(httpServer,'listening');
const all = [];
const connect = async () => {
  const c = io('http://127.0.0.1:'+httpServer.address().port,{transports:['websocket'],forceNew:true,reconnection:false});
  all.push(c); await once(c,'connect'); return c;
};
const until = async (check, label) => {
  const end = Date.now()+15000;
  while (!check()) { if (Date.now()>end) throw Error('Timed out: '+label); await new Promise(r=>setTimeout(r,20)); }
};
const hand = seat => '2S 3S 4S 7H 8H 9H KS KD KC QS QD QC 5D'.split(' ').map((c,n)=>({id:seat+'-'+n,rank:c.slice(0,-1),suit:c.at(-1)}));

async function table(code, count) {
  const seats = [];
  for (let i=0;i<=count;i++) seats.push(await connect());
  const send = (i,event,data={}) => seats[i].timeout(4000).emitWithAck(event,{code,playerId:code+'p'+i,playerName:'Player '+i,idToken:'fixture:'+code+'u'+i,...data});
  assert.equal((await send(1,'join_room')).ok,false,'joining before the room exists is refused');
  assert.equal((await send(0,'register_room',{tableSize:count,minPlayers:count,entryFee:0})).ok,true);
  assert.equal((await send(1,'register_room',{tableSize:count,entryFee:0})).ok,false,'a used code is refused');
  for (let i=1;i<count;i++) {
    const joined = await send(i,'join_room');
    assert.equal(joined.ok,true); assert.equal(joined.players.length,i+1); assert.equal(joined.tableSize,count);
  }
  assert.equal((await send(count,'join_room')).ok,false,'a full room is refused');
  await send(0,'start_game');
  await until(()=>games[code]?.state==='playing',count+' player start');
  assert.equal((await send(count,'join_room')).ok,false,'a started room is refused');
  const game = games[code];
  const cards = [...Object.values(game.handsByPlayerId).flat(),...game.deck,...game.discardPile,game.wildJoker];
  assert.equal(cards.length,106);
  assert.equal(new Set(cards.map(c=>c.id)).size,106);
  assert.equal(cards.filter(c=>c.isJoker).length,2);
  assert.ok(Object.values(game.handsByPlayerId).every(h=>h.length===13));
  return {seats,send,game,id:i=>code+'p'+i};
}
function endRound(code, t, scores) {
  scores.forEach((score,i)=>{ t.game.scoresByPlayerId[t.id(i)]=score; t.game.handsByPlayerId[t.id(i)]=hand(i); });
  t.game.wildJoker={id:'wild',rank:'10',suit:'H'};
  assert.equal(finishRound(code,{roundWinnerPlayerId:t.id(0)}),true);
}
try {
  for (const [n,count] of [2,3,4,5,6].entries()) {
    const code = String(2000+n), t = await table(code,count);
    // Dropped connection: the same seat, score and hand come back.
    const before = t.game.handsByPlayerId[t.id(1)].map(c=>c.id).join();
    t.seats[1].disconnect();
    await until(()=>t.game.players.find(p=>p.playerId===t.id(1)).connected===false,'disconnect');
    t.seats[1] = await connect();
    const state = once(t.seats[1],'game_state').catch(()=>null);
    const back = await t.send(1,'rejoin_room');
    assert.equal(back.ok,true); assert.equal(back.inGame,true); void state;
    assert.equal(t.game.handsByPlayerId[t.id(1)].map(c=>c.id).join(),before);
    assert.equal(t.game.players.find(p=>p.playerId===t.id(1)).connected,true);

    // Last seat passes 101. All others stay below 80.
    const last = count-1, scores = Array.from({length:count},(_,i)=>i===last?99:i*10);
    endRound(code,t,scores);
    assert.ok(t.game.scoresByPlayerId[t.id(last)]>=101);
    const reply = await t.send(last,'rejoin_game');
    if (count-1 <= 2) assert.equal(reply.ok,false,'rejoin closes with two or fewer players left');
    else {
      const high = Math.max(...Array.from({length:last},(_,i)=>t.game.scoresByPlayerId[t.id(i)]));
      assert.equal(reply.ok,true); assert.equal(reply.startingScore,high+1);
      await until(()=>t.game.roundNumber===2 && t.game.state==='playing','round 2');
      assert.equal(t.game.handsByPlayerId[t.id(last)].length,13);
      // Same player out again: one rejoin only.
      endRound(code,t,Array.from({length:count},(_,i)=>i===last?99:0));
      assert.equal((await t.send(last,'rejoin_game')).ok,false,'second rejoin is refused');
    }
    console.log('PASS '+count+' players');
  }
  const t = await table('3000',4);
  endRound('3000',t,[0,80,0,99]);
  assert.equal((await t.send(3,'rejoin_game')).ok,false,'rejoin is locked at 80');
  console.log('PASS rejoin locked when a remaining player has 80 or more');
} finally { all.forEach(c=>c.disconnect()); httpServer.close(); }
process.exit(0);

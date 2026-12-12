
import assert from 'node:assert/strict';
import {once} from 'node:events';
import {registerHooks} from 'node:module';
import {io} from 'socket.io-client';
import {normalizeSplitRules} from '../server/splitRules.js';
const rules = JSON.stringify(normalizeSplitRules({autoPopup:false}));
registerHooks({load(url, ctx, next) {
  if (url.endsWith('/server/rejoinWallet.js')) return {format:'module',shortCircuit:true,source:
    'export async function verifyWalletIdentity(t){ if (!t?.startsWith("fixture:")) throw Error("test identity required");return t.slice(8) }; export async function requireRoomBalance(){}; export const effectiveCoins=x=>x.coins||0;'};
  if (url.endsWith('/server/prizeWallet.js')) return {format:'module',shortCircuit:true,source:
    'export const walletDb=()=>({}); export const loadPrizeRules=async()=>('+rules+');export async function fundPool(db,x){x.assertEligible();return {state:"funded"}};export async function settlePool(db,x){x.assertEligible();globalThis.fixtureAwards=x.awards;return {settled:true}};'};
  if (url.endsWith('/server/playBilling.js')) return {format:'module',shortCircuit:true,source:'export const billingConfigured=()=>false; export async function verifyAndCreditPlayPurchase(){throw Error("disabled in local test")};'};
  const loaded = next(url, ctx);
  if (url !== new URL('../server.js',import.meta.url).href) return loaded;
  const source = String(loaded.source).replace(/const (START_[A-Z_]+_MS|INITIAL_[A-Z_]+_MS) = \d+;/g,'const $1 = 12;')
    .replace('const START_COUNTDOWN_SECONDS = 3;', 'const START_COUNTDOWN_SECONDS = 0;');
  return {...loaded,source:source + '\nexport { httpServer, games, finishRound };'};
}});
process.env.PORT='0';
const {httpServer,games,finishRound}=await import('../server.js');
if (!httpServer.listening) await once(httpServer,'listening');
const clients = Array.from({length:6},()=>io('http://127.0.0.1:'+httpServer.address().port,{transports:['websocket'],forceNew:true,reconnection:false}));
const send=(seat,event,data={})=>clients[seat].timeout(3500).emitWithAck(event,{code:'4567',playerId:'p'+seat,playerName:'Player '+seat,idToken:'fixture:p'+seat,...data});
try {
  await Promise.all(clients.map(c=>once(c,'connect')));
  assert.equal((await send(0,'register_room',{tableSize:6,minPlayers:6,entryFee:100})).ok,true);
  for(let i=1;i<6;i++) assert.equal((await send(i,'join_room')).ok,true);
  assert.equal((await send(0,'start_game')).ok,true);
  const until=Date.now()+24000;
  while(games['4567']?.state!=='playing' && Date.now()<until) await new Promise(r=>setTimeout(r,20));
  const game=games['4567']; assert.equal(game.state,'playing');
  for(let i=0;i<6;i++) {
    game.scoresByPlayerId['p'+i]=i>1?99:0;
    game.handsByPlayerId['p'+i]='2S 3S 4S 7H 8H 9H KS KD KC QS QD QC 5D'.split(' ').map((c,n)=>({id:i+'-'+n,rank:c.slice(0,-1),suit:c.at(-1)}));
  }
  game.wildJoker={id:'wild',rank:'10',suit:'H'};
  const result = clients.map(c=>new Promise(resolve=> {
    const found=r=>{if(r.splitFinalized){c.off('round_result',found);resolve(r);}};
    c.on('round_result',found);
  }));
  assert.equal(finishRound('4567',{roundWinnerPlayerId:'p0'}),true);
  const boards=await Promise.race([Promise.all(result),new Promise((_,reject)=>setTimeout(()=>reject(Error('Missing final scoreboard')),5000).unref())]);
  for(const board of boards){assert.equal(board.state,'finished');assert.equal(board.rejoinOffer.available,false);assert.equal(board.nextRoundInSeconds,null);assert.deepEqual(board.splitResult.sharesByPlayerId,{p0:300,p1:300});assert.deepEqual(board.scoresByPlayerId,boards[0].scoresByPlayerId);}
  assert.equal((await send(2,'rejoin_game')).ok,false);
  assert.equal((await send(0,'start_next_round')).ok,false);
  assert.deepEqual(globalThis.fixtureAwards,[{uid:'p0',playerId:'p0',tokens:300},{uid:'p1',playerId:'p1',tokens:300}]);
  console.log('PASS: 6 real Socket.IO clients received the same finished score and split; rejoin and next-round both rejected (test wallet).');
} finally {
  clients.forEach(c=>c.disconnect());
  httpServer.close();
}
process.exit(0);

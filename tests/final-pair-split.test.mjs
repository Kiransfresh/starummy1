
import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { harness } from './helpers/splitHarness.mjs';

const call = (h, seat, event, data = {}) => new Promise(resolve =>
  h.handlers.get('s' + seat).get(event)({code:'1234', playerId:'p' + seat, ...data}, resolve));
const current = (h, player) => h.api.buildSnapshot(h.game, player);
const seed = (h, survives) => {
  h.game.wildJoker = {id:'wild',rank:'10',suit:'H'};
  for (const [seat, player] of h.players.entries()) {
    const hand = seat === 0 ? '2S 3S 4S 5S 7H 8H 9H KS KD KC QS QD QC' : '2S 3S 4S 7H 8H 9H KS KD KC QS QD QC 5D';
    h.game.handsByPlayerId[player.playerId] = hand.split(' ').map((c,i)=>({id:seat+'-'+i,rank:c.slice(0,-1),suit:c.at(-1)}));
    h.game.scoresByPlayerId[player.playerId] = seat >= survives ? 99 : 0;
  }
};
const finish = h => h.api.finishRound('1234', { roundWinnerPlayerId:'p0' });
const plain = x => JSON.parse(JSON.stringify(x));

test('six-player room finishes with two winners and no rejoin, even below 80', async () => {
  const h = harness(6);
  seed(h, 2);
  h.game.players[1].connected = false;
  assert.equal(finish(h), true);
  assert.equal(h.game.state, 'finished');
  assert.equal(h.game.splitFinalized, true);
  assert.equal(h.game.nextRoundTimer, null);
  assert.deepEqual(plain(h.game.splitResult.playerIds), ['p0','p1']);
  for (let index=0; index<6; index++) {
    const snap = current(h, 'p'+index);
    assert.equal(snap.rejoinOffer.available, false);
    assert.equal(snap.rejoinEndsAt, null);
    assert.deepEqual(plain(snap.splitResult), plain(h.game.splitResult));
  }
  assert.equal((await call(h,2,'rejoin_game')).ok,false);
  assert.equal((await call(h,0,'start_next_round')).ok,false);
  assert.equal(finish(h),true);
  assert.equal(h.events.filter(e=>e.event==='split_finalized').length,1);
});

test('wallet failure keeps the game finished; retry pays both winners only once', async () => {
  const h = harness(6,100);
  seed(h,2);
  h.game.poolAmount = 601;
  let tries = 0;
  const settled = [];
  h.context.testPrizeWallet = {walletDb:()=>({}),settlePool:async (_db, intent)=>{
    intent.assertEligible(); tries++;
    if(tries===1) throw Error('test wallet unavailable');
    settled.push(plain(intent));
  }};
  vm.runInContext('loadPrizeWallet = async () => testPrizeWallet', h.context);
  assert.equal(finish(h),true);
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(h.game.state,'finished');
  assert.equal(h.game.nextRoundTimer,null);
  assert.equal(h.game.poolSettled,false);
  assert.match(h.game.settlementError,/test wallet unavailable/);
  assert.equal(current(h,'p2').rejoinOffer.available,false);
  assert.equal((await call(h,2,'retry_prize_settlement')).ok,false);
  const replies = await Promise.all([call(h,0,'retry_prize_settlement'),call(h,1,'retry_prize_settlement')]);
  assert.ok(replies.some(x=>x.ok));
  assert.equal(tries,2);
  assert.equal(settled.length,1);
  assert.deepEqual(settled[0].awards,[{uid:'u0',playerId:'p0',tokens:301},{uid:'u1',playerId:'p1',tokens:300}]);
  assert.equal(h.game.splitResult.method,'equal');
  assert.equal(h.game.poolSettled,true);
  assert.equal(finish(h),true);
});

test('six-player room with three remaining and normal two-player tables are unchanged', () => {
  const a = harness(6); seed(a,3); finish(a);
  assert.equal(a.game.state,'round_over');
  assert.equal(a.game.splitFinalized, false);
  assert.equal(current(a,'p3').rejoinOffer.available,true);
  const b = harness(2); finish(b);
  assert.equal(b.game.state,'round_over');
  assert.equal(b.game.splitFinalized,false);
  const c = harness(2); c.game.originTableSize = 6; finish(c);
  assert.equal(c.game.state,'round_over');
  assert.equal(c.game.splitFinalized,false);
});

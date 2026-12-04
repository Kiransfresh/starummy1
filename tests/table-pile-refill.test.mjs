import test from 'node:test'
import assert from 'node:assert/strict'
import { takeClosedPileCard, refillTablePiles, rankedDropTurnId } from '../src/game/rummyRules.js'
const shuffle = cards => [...cards].reverse()
test('empty stock recycles only buried open cards before drawing', () => {
  const open = ['a','b','top']
  assert.deepEqual(takeClosedPileCard([], open, shuffle), {card: 'b', deck: ['a'], discardPile: ['top']})
  assert.deepEqual(open, ['a','b','top'])
})
test('thin stock refills before its last card is drawn without moving the visible top', () => {
  assert.deepEqual(takeClosedPileCard(['last'], ['a','b','top'], shuffle), {card: 'last', deck: ['b','a'], discardPile: ['top']})
  assert.equal(takeClosedPileCard([], ['top'], shuffle), null)
})
test('when an open draw leaves no discard the stock can seed it with a real card', () => {
  assert.deepEqual(refillTablePiles(['a','b','c'], [], shuffle), {deck: ['b','a'], discardPile: ['c']})
})

test('six original ranks survive dropouts; smaller tables leave the decision to seat order', () => {
  const rank = ['A','B','C','D','E','F'];
  assert.equal(rankedDropTurnId(rank, ['D','F','A']), 'A');
  assert.equal(rankedDropTurnId(rank, ['D','F']), 'D');
  assert.equal(rankedDropTurnId(rank.slice(0,2), ['B']), null);
});

import assert from 'node:assert/strict'
import test from 'node:test'
import { createDeck } from '../src/game/engine.js'
import { validTwoDeckCards } from '../src/game/customPoolRules.js'

test('Railway deck contains 106 cards and exactly two printed jokers', () => {
  const deck = createDeck()
  assert.equal(deck.length, 106)
  assert.equal(deck.filter(card => card.isJoker).length, 2)
  assert.equal(new Set(deck.map(card => card.id)).size, 106)
  assert.equal(validTwoDeckCards(deck), true)
})

// =============================================
// 101 POOL RUMMY GAME ENGINE
// =============================================

import { getWildJokerRank, isJokerCard, selectWildJokerIndex, getCardPoints, canPickFromOpenPile, evaluateMeld, validate101Declaration, refillTablePiles } from './rummyRules.js'

const SUITS = ['♠', '♥', '♦', '♣']
const RANKS = ['A', '2', '3', '4', '5', '6', '7', '8', '9', '10', 'J', 'Q', 'K']
const RANK_VALUES = { A: 10, '2': 2, '3': 3, '4': 4, '5': 5, '6': 6, '7': 7, '8': 8, '9': 9, '10': 10, J: 10, Q: 10, K: 10 }

export function createDeck() {
  const deck = []
  // Two full decks
  for (let d = 0; d < 2; d++) {
    for (const suit of SUITS) {
      for (const rank of RANKS) {
        deck.push({
          id: `${suit}${rank}_${d}`,
          suit,
          rank,
          value: RANK_VALUES[rank],
          isJoker: false,
          isWildJoker: false,
          color: (suit === '♥' || suit === '♦') ? 'red' : 'black'
        })
      }
    }
    // Printed joker
    for (let j = 0; j < 2; j++) {
      deck.push({ id: `JOKER_${d}_${j}`, suit: '🃏', rank: 'JKR', value: 0, isJoker: true, isWildJoker: false, color: 'black' })
    }
  }
  return deck
}

export function shuffle(deck) {
  const d = [...deck]
  for (let i = d.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [d[i], d[j]] = [d[j], d[i]]
  }
  return d
}

export function initGame(playerCount) {
  if (!Number.isInteger(playerCount) || playerCount < 2 || playerCount > 6) throw new Error('101 Pool supports 2 to 6 players.')
  let deck = shuffle(createDeck())

  // Deal first, then remove one visible joker indicator from the remaining
  // closed deck. The indicator can be any numeric/letter rank or printed joker.
  const hands = []
  for (let i = 0; i < playerCount; i++) {
    hands.push(deck.splice(0, 13))
  }

  const wildIndex = selectWildJokerIndex(deck)
  const [wildJokerCard = null] = wildIndex >= 0 ? deck.splice(wildIndex, 1) : []
  const wildRank = getWildJokerRank(wildJokerCard)
  const markWild = cards => cards.map(c => ({
    ...c,
    isWildJoker: !!(!c.isJoker && wildRank && c.rank === wildRank)
  }))
  for (let i = 0; i < hands.length; i++) hands[i] = markWild(hands[i])
  deck = markWild(deck)

  // Open discard pile
  const discardPile = [deck.splice(0, 1)[0]]
  const drawPile = deck

  return {
    hands,
    drawPile,
    discardPile,
    wildJoker: wildJokerCard,
    currentTurn: 0,
    scores: new Array(playerCount).fill(0),
    round: 1,
    phase: 'play', // play | declare | results
    declared: false,
    declaringPlayer: null,
    maxScore: 101,
    dropPenalty: 20,
    middleDropPenalty: 40,
    turnHasDrawn: false,
    initialOpenCardId: discardPile[0].id,
    initialOpenJokerAvailable: isJokerCard(discardPile[0], wildJokerCard),
    lockedJokerIds: [],
  }
}

function isValidPlayerTurn(game, playerIdx) {
  return !!game && Array.isArray(game.hands) && Number.isInteger(playerIdx)
    && playerIdx >= 0 && playerIdx < game.hands.length && game.phase === 'play'
    && game.currentTurn === playerIdx && !game.turnHasDrawn && game.hands[playerIdx]?.length === 13
}

function refillPiles(game) {
  const piles = refillTablePiles(game.drawPile, game.discardPile, shuffle)
  if (piles) {
    game.drawPile = piles.deck
    game.discardPile = piles.discardPile
  }
}

export function drawFromPile(game, playerIdx) {
  if (!isValidPlayerTurn(game, playerIdx)) return game
  const g = deepCopy(game)
  refillPiles(g)
  const card = g.drawPile.splice(0, 1)[0]
  if (!card) return game
  g.hands[playerIdx].push(card)
  g.turnHasDrawn = true
  g.initialOpenJokerAvailable = false
  refillPiles(g)
  return g
}

export function drawFromDiscard(game, playerIdx) {
  if (!isValidPlayerTurn(game, playerIdx)) return game
  const g = deepCopy(game)
  if (g.discardPile.length === 0) return game
  const top = g.discardPile[g.discardPile.length - 1]
  if (g.lockedJokerIds?.includes(top.id)) return game
  const initialAllowed = playerIdx === 0 && g.initialOpenJokerAvailable === true && top.id === g.initialOpenCardId
  if (!canPickFromOpenPile(top, g.wildJoker, initialAllowed)) return game
  const card = g.discardPile.pop()
  g.hands[playerIdx].push(card)
  g.turnHasDrawn = true
  g.initialOpenJokerAvailable = false
  refillPiles(g)
  return g
}

export function discardCard(game, playerIdx, cardId) {
  if (!game || game.phase !== 'play' || !Number.isInteger(playerIdx) || playerIdx !== game.currentTurn
    || !game.turnHasDrawn || game.hands?.[playerIdx]?.length !== 14) return game
  const g = deepCopy(game)
  const idx = g.hands[playerIdx].findIndex(c => c.id === cardId)
  if (idx === -1) return game
  const [card] = g.hands[playerIdx].splice(idx, 1)
  g.discardPile.push(card)
  g.currentTurn = (g.currentTurn + 1) % g.hands.length
  g.turnHasDrawn = false
  g.initialOpenJokerAvailable = false
  g.lockedJokerIds ||= []
  if (isJokerCard(card, g.wildJoker) && !g.lockedJokerIds.includes(card.id)) g.lockedJokerIds.push(card.id)
  refillPiles(g)
  return g
}

export function calculateHandPoints(hand, wildJoker) {
  if (!Array.isArray(hand)) return 0
  return hand.reduce((sum, card) => {
    return sum + getCardPoints(card, wildJoker)
  }, 0)
}

export function isValidGroup(cards, wildJoker) {
  return !!evaluateMeld(cards, wildJoker)
}
function isValidSet(realCards, jokers) {
  return evaluateMeld([...realCards, ...jokers])?.type === 'set'
}
function isValidSequence(realCards, jokers, wildJoker) {
  return evaluateMeld([...realCards, ...jokers], wildJoker)?.sequence === true
}
export function validateDeclaration(hand, groups, wildJoker) {
  const verdict = validate101Declaration(hand, wildJoker)
  if (!verdict.valid) return verdict
  if (!Array.isArray(groups) || !groups.length || groups.some(group => !Array.isArray(group))) {
    return {valid:false, reason:'Declaration groups are missing or invalid.'}
  }
  const handById = new Map(hand.map(card => [String(card.id), card]))
  const ids = groups.flat().map(card => String(card?.id ?? ''))
  if (ids.length !== 13 || new Set(ids).size !== 13 || ids.some(id => !handById.has(id))) {
    return {valid:false, reason:'Groups must contain exactly the 13 physical cards in your hand.'}
  }
  // Use the real hand values for submitted IDs, never supplied group values.
  const evaluations = groups.map(group => evaluateMeld(group.map(card => handById.get(String(card.id))), wildJoker))
  if (evaluations.some(result => !result)) return {valid:false, reason:'One or more groups are invalid.'}
  if (!evaluations.some(result => result.pure) || evaluations.filter(result => result.sequence).length < 2) {
    return {valid:false, reason:'Need two sequences, including one pure sequence.'}
  }
  return {valid:true, reason:''}
}
function isPureSequence(cards, wildJoker) {
  return evaluateMeld(cards, wildJoker)?.pure === true
}
function isSequenceGroup(cards, wildJoker) {
  return evaluateMeld(cards, wildJoker)?.sequence === true
}
function rankIndex(rank) {
  return RANKS.indexOf(String(rank).toUpperCase())
}

// AI Player logic
export function aiMakeMove(game, playerIdx) {
  if (!isValidPlayerTurn(game, playerIdx)) return game
  // Simple AI: draw from discard if useful, otherwise draw from pile
  const hand = game.hands[playerIdx]
  const topDiscard = game.discardPile[game.discardPile.length - 1]
  
  let g = game
  if (topDiscard && isCardUseful(hand, topDiscard, game.wildJoker)) {
    g = drawFromDiscard(game, playerIdx)
  }
  if (g === game) g = drawFromPile(game, playerIdx)
  if (g === game) return game

  // Discard the least useful card
  const newHand = g.hands[playerIdx]
  const cardToDiscard = findLeastUsefulCard(newHand, g.wildJoker)
  g = discardCard(g, playerIdx, cardToDiscard.id)
  
  return g
}

function isCardUseful(hand, card, wildJoker) {
  if (isJokerCard(card, wildJoker)) return true
  // Check if card connects with existing cards
  const sameSuit = hand.filter(c => c.suit === card.suit)
  const sameRank = hand.filter(c => c.rank === card.rank)
  if (sameRank.length >= 2) return true
  if (sameSuit.some(c => Math.abs(rankIndex(c.rank) - rankIndex(card.rank)) <= 2)) return true
  return false
}

function findLeastUsefulCard(hand, wildJoker) {
  // Don't discard jokers
  const nonJokers = hand.filter(c => !isJokerCard(c, wildJoker))
  if (nonJokers.length === 0) return hand[hand.length - 1]
  // Discard highest value isolated card
  return nonJokers.sort((a, b) => getCardPoints(b, wildJoker) - getCardPoints(a, wildJoker))[0]
}

function deepCopy(obj) {
  return JSON.parse(JSON.stringify(obj))
}

export { SUITS, RANKS, RANK_VALUES, isPureSequence, isSequenceGroup, isValidSet, isValidSequence }

const HIGH_CARDS = new Set(['A', '10', 'J', 'Q', 'K'])
const VALID_RANKS = new Set(['A','2','3','4','5','6','7','8','9','10','J','Q','K'])
const SUIT_KEYS = { '♠':'S', '♥':'H', '♦':'D', '♣':'C', S:'S', H:'H', D:'D', C:'C' }
const normalizedRank = rank => String(rank ?? '').trim().toUpperCase()
const normalizedSuit = suit => SUIT_KEYS[String(suit ?? '').trim().toUpperCase()]

function hasValidNaturalCardShape(card) {
  return !!card && !isPrintedJoker(card) && VALID_RANKS.has(normalizedRank(card.rank)) && !!normalizedSuit(card.suit)
}

function hasUniqueCardIds(cards, requireIds = false) {
  const ids = new Set()
  for (const card of cards) {
    if (!card || typeof card !== 'object') return false
    if (card.id == null || String(card.id).trim() === '') {
      if (requireIds) return false
      continue
    }
    const id = String(card.id)
    if (ids.has(id)) return false
    ids.add(id)
  }
  return true
}

export function isPrintedJoker(card) {
  return !!card && (card.isJoker === true || normalizedRank(card.rank) === 'JKR' || normalizedRank(card.suit) === 'JOKER' || card.suit === '🃏')
}

export function getWildJokerRank(wildJoker = null) {
  if (!wildJoker) return null
  // Standard Indian-rummy handling: when the printed joker is selected as
  // the joker indicator, all Aces act as wild jokers for that round.
  return isPrintedJoker(wildJoker) ? 'A' : normalizedRank(wildJoker.rank)
}

export function isWildJoker(card, wildJoker = null) {
  if (!card || isPrintedJoker(card)) return false
  const wildRank = getWildJokerRank(wildJoker)
  // The current round indicator is authoritative. A stale isWildJoker flag from
  // an older deal must never turn a different rank into a joker. The flag is
  // only a display fallback when no indicator object was supplied.
  if (wildRank) return normalizedRank(card.rank) === wildRank
  return card.isWildJoker === true
}

export function selectWildJokerIndex(cards = [], random = Math.random) {
  if (!Array.isArray(cards) || cards.length === 0) return -1
  const eligible = []
  for (let index = 0; index < cards.length; index += 1) {
    const card = cards[index]
    if (isPrintedJoker(card) || hasValidNaturalCardShape(card)) {
      eligible.push(index)
    }
  }
  if (eligible.length === 0) return -1
  const roll = Number(random?.())
  const safeRoll = Number.isFinite(roll) ? Math.min(.999999999, Math.max(0, roll)) : 0
  return eligible[Math.floor(safeRoll * eligible.length)]
}

export function isJokerCard(card, wildJoker = null) {
  return isPrintedJoker(card) || isWildJoker(card, wildJoker)
}

export function canPickFromOpenPile(card, wildJoker = null, allowInitialJoker = false) {
  // Only the starting player may take the initially exposed joker on their
  // first draw. Callers derive this permission from authoritative round state.
  return !!card && !card.openPickupLocked && (!isJokerCard(card, wildJoker) || allowInitialJoker === true)
}

export function getCardPoints(card, wildJoker = null) {
  if (!card || isJokerCard(card, wildJoker)) return 0
  if (HIGH_CARDS.has(normalizedRank(card.rank))) return 10
  // Rank, never a supplied/display points field, determines the penalty.
  const rank = Number(card.rank)
  return Number.isInteger(rank) && rank >= 2 && rank <= 9 ? rank : 0
}

function rankNumber(rank, aceHigh = false) {
  rank = normalizedRank(rank)
  if (rank === 'A') return aceHigh ? 14 : 1
  if (rank === 'J') return 11
  if (rank === 'Q') return 12
  if (rank === 'K') return 13
  return Number(rank) || 0
}

function canFormSequence(naturals, jokerCount) {
  if (!naturals.length || !naturals.every(hasValidNaturalCardShape)) return false
  if (new Set(naturals.map(card => normalizedSuit(card.suit))).size !== 1) return false

  const groupSize = naturals.length + jokerCount
  if (groupSize < 3 || groupSize > 13) return false

  for (const aceHigh of [false, true]) {
    const ranks = naturals.map(card => rankNumber(card.rank, aceHigh)).sort((a, b) => a - b)
    if (ranks.some(rank => rank < 1 || rank > 14)) continue
    if (new Set(ranks).size !== ranks.length) continue

    const minRank = ranks[0]
    const maxRank = ranks[ranks.length - 1]
    const earliestStart = Math.max(1, maxRank - groupSize + 1)
    const latestStart = Math.min(minRank, 15 - groupSize)
    if (earliestStart <= latestStart) return true
  }

  return false
}

export function evaluateMeld(cards, wildJoker = null) {
  const group = Array.isArray(cards) ? cards.filter(Boolean) : []
  if (group.length < 3 || group.length > 13 || !hasUniqueCardIds(group)) return null
  if (!group.every(card => isPrintedJoker(card) || hasValidNaturalCardShape(card))) return null

  const printed = group.filter(isPrintedJoker)
  const wild = group.filter(card => isWildJoker(card, wildJoker))
  const jokers = [...printed, ...wild]
  const naturals = group.filter(card => !isPrintedJoker(card) && !isWildJoker(card, wildJoker))

  // A wild joker is still a natural card when it appears in its own suit and
  // rank. Printed jokers can never be used in a pure sequence.
  if (printed.length === 0 && canFormSequence([...naturals, ...wild], 0)) {
    return { type: 'pure_sequence', sequence: true, pure: true }
  }

  if (naturals.length > 0 && canFormSequence(naturals, jokers.length)) {
    return { type: 'sequence', sequence: true, pure: false }
  }

  if (group.length <= 4 && naturals.length > 0) {
    const ranks = new Set(naturals.map(card => normalizedRank(card.rank)))
    const suits = new Set(naturals.map(card => normalizedSuit(card.suit)))
    if (ranks.size === 1 && suits.size === naturals.length) {
      return { type: 'set', sequence: false, pure: false }
    }
  }

  return null
}

function enumerateMelds(hand, wildJoker = null) {
  const melds = []
  const limit = 1 << hand.length
  const points = hand.map(card => getCardPoints(card, wildJoker))

  for (let mask = 1; mask < limit; mask += 1) {
    const cards = []
    let count = 0
    let coveredPoints = 0
    for (let index = 0; index < hand.length; index += 1) {
      if ((mask & (1 << index)) === 0) continue
      count += 1
      cards.push(hand[index])
      coveredPoints += points[index]
    }
    if (count < 3) continue
    const evaluation = evaluateMeld(cards, wildJoker)
    if (evaluation) melds.push({ mask, coveredPoints, ...evaluation })
  }

  return melds
}

function buildMeldIndex(hand, melds) {
  const byCard = Array.from({ length: hand.length }, () => [])
  for (const meld of melds) {
    for (let index = 0; index < hand.length; index += 1) {
      if (meld.mask & (1 << index)) byCard[index].push(meld)
    }
  }
  return byCard
}

const SORT_SUITS = ['S', 'H', 'D', 'C']
const SORT_SUIT_KEYS = { '♠': 'S', '♥': 'H', '♦': 'D', '♣': 'C' }

function compareDisplayCards(a, b) {
  const suitA = SORT_SUITS.indexOf(SORT_SUIT_KEYS[a.suit] || a.suit)
  const suitB = SORT_SUITS.indexOf(SORT_SUIT_KEYS[b.suit] || b.suit)
  return suitA - suitB || rankNumber(a.rank) - rankNumber(b.rank)
    || String(a.id).localeCompare(String(b.id), undefined, { numeric: true })
}

function orderMeldCards(cards, meld, wildJoker) {
  if (!meld.sequence) return [...cards].sort(compareDisplayCards)

  const naturals = meld.pure ? [...cards] : cards.filter(card => !isJokerCard(card, wildJoker))
  const jokers = meld.pure ? [] : cards.filter(card => isJokerCard(card, wildJoker)).sort(compareDisplayCards)
  // Lay joker substitutes in the missing rank's position, rather than placing
  // every joker at the end. Wild cards in a pure run retain their natural rank.
  for (const aceHigh of [false, true]) {
    const ranked = [...naturals].sort((a, b) => rankNumber(a.rank, aceHigh) - rankNumber(b.rank, aceHigh))
    const low = rankNumber(ranked[0]?.rank, aceHigh)
    const high = rankNumber(ranked[ranked.length - 1]?.rank, aceHigh)
    const earliest = Math.max(1, high - cards.length + 1)
    const latest = Math.min(low, 15 - cards.length)
    if (earliest > latest) continue
    const byRank = new Map(ranked.map(card => [rankNumber(card.rank, aceHigh), card]))
    if (byRank.size !== ranked.length) continue
    let jokerIndex = 0
    const ordered = Array.from({ length: cards.length }, (_, offset) =>
      byRank.get(latest + offset) || jokers[jokerIndex++])
    if (ordered.every(Boolean)) return ordered
  }
  return [...cards].sort(compareDisplayCards)
}

// Explicit SORT only: keep the opening deal's suit groups separate from this
// exact, disjoint meld search. It never changes card identities or deck order.
export function smartSort101Hand(hand, wildJoker = null) {
  const cards = (Array.isArray(hand) ? hand.filter(Boolean) : []).slice().sort(compareDisplayCards)
  if (cards.length > 14) throw new RangeError('Smart sort supports a maximum of 14 cards.')
  if (!cards.length) {
    return { groups: [[]], meldTypes: ['invalid'], declarationReady: false, discardCard: null, penalty: 0 }
  }

  const fullMask = (1 << cards.length) - 1
  const counts = new Uint8Array(fullMask + 1)
  for (let mask = 1; mask <= fullMask; mask += 1) counts[mask] = counts[mask >> 1] + (mask & 1)
  const melds = enumerateMelds(cards, wildJoker)
  const byCard = buildMeldIndex(cards, melds)
  const totalPoints = cards.reduce((sum, card) => sum + getCardPoints(card, wildJoker), 0)
  const empty = { protectedPoints: 0, coveredCount: 0, pureCards: 0, pureCount: 0, sequences: 0, melds: [] }

  function better(a, b) {
    if (!a) return b
    if (!b) return a
    for (const key of ['protectedPoints', 'coveredCount', 'pureCards', 'pureCount', 'sequences']) {
      if (a[key] !== b[key]) return a[key] > b[key] ? a : b
    }
    // Prefer fewer, readable groups when every rule/coverage objective ties.
    return a.melds.length <= b.melds.length ? a : b
  }

  function makeSearch(mode) {
    const memo = new Map()
    function search(mask, sequences = 0, hasPure = false) {
      if (mask === 0) return mode === 'pure' || (sequences >= 2 && hasPure) ? empty : null
      // Numeric state keys avoid string allocation in joker-heavy searches.
      // Pure-only protection has no life requirement, so its suffix solution
      // does not depend on the sequences already selected by the caller.
      const key = mode === 'pure' ? mask : mask * 6 + Math.min(2, sequences) * 2 + (hasPure ? 1 : 0)
      if (memo.has(key)) return memo.get(key)
      let first = 0
      while (!(mask & (1 << first))) first += 1
      let best = mode === 'complete' ? null : search(mask ^ (1 << first), sequences, hasPure)
      for (const meld of byCard[first]) {
        if ((meld.mask & mask) !== meld.mask) continue
        const tail = search(mask ^ meld.mask, Math.min(2, sequences + (meld.sequence ? 1 : 0)), hasPure || meld.pure)
        if (!tail) continue
        const candidate = {
          protectedPoints: tail.protectedPoints + (mode !== 'pure' || meld.pure ? meld.coveredPoints : 0),
          coveredCount: tail.coveredCount + counts[meld.mask],
          pureCards: tail.pureCards + (meld.pure ? counts[meld.mask] : 0),
          pureCount: tail.pureCount + (meld.pure ? 1 : 0),
          sequences: tail.sequences + (meld.sequence ? 1 : 0),
          meldCount: tail.melds.length + 1,
        }
        // Most overlapping joker combinations lose immediately. Allocate the
        // actual group list only for a better solution, not every candidate.
        let wins = !best
        if (best) {
          let decided = false
          for (const objective of ['protectedPoints', 'coveredCount', 'pureCards', 'pureCount', 'sequences']) {
            if (candidate[objective] === best[objective]) continue
            wins = candidate[objective] > best[objective]
            decided = true
            break
          }
          if (!decided) wins = candidate.meldCount < best.melds.length
        }
        if (wins) best = { ...candidate, melds: [meld, ...tail.melds] }
      }
      memo.set(key, best)
      return best
    }
    return search
  }

  // A legal declaration takes priority over a tempting longer run that leaves
  // only one sequence. At 14 cards, leave exactly one legal finish discard.
  const complete = makeSearch('complete')
  let solution = cards.length === 13 ? complete(fullMask) : null
  let discardCard = null
  if (cards.length === 14) {
    for (let index = 0; index < cards.length; index += 1) {
      const candidate = complete(fullMask ^ (1 << index))
      if (candidate && better(solution, candidate) === candidate) {
        solution = candidate
        discardCard = cards[index]
      }
    }
  }
  const declarationReady = !!solution
  if (!solution) {
    // Match 101 scoring: before both lives, only pure sequences are protected.
    // Sets and impure runs can still be displayed without incorrectly making
    // their points disappear. With both lives, every valid meld is protected.
    solution = better(makeSearch('pure')(fullMask), makeSearch('full')(fullMask)) || empty
  }

  const typeOrder = { pure_sequence: 0, sequence: 1, set: 2 }
  const selectedMelds = [...solution.melds].sort((a, b) => typeOrder[a.type] - typeOrder[b.type] || a.mask - b.mask)
  let usedMask = 0
  const groups = selectedMelds.map(meld => {
    usedMask |= meld.mask
    return orderMeldCards(cards.filter((_, index) => meld.mask & (1 << index)), meld, wildJoker)
  })
  const meldTypes = selectedMelds.map(meld => meld.type)
  const leftovers = cards.filter((_, index) => !(usedMask & (1 << index)))
  const suitGroups = new Map()
  for (const card of leftovers.filter(card => !isJokerCard(card, wildJoker))) {
    const key = SORT_SUIT_KEYS[card.suit] || card.suit
    if (!suitGroups.has(key)) suitGroups.set(key, [])
    suitGroups.get(key).push(card)
  }
  for (const group of suitGroups.values()) {
    groups.push(group)
    meldTypes.push('invalid')
  }
  const unusedJokers = leftovers.filter(card => isJokerCard(card, wildJoker))
  if (unusedJokers.length) {
    groups.push(unusedJokers)
    meldTypes.push('joker')
  }
  return {
    groups,
    meldTypes,
    declarationReady,
    discardCard,
    penalty: Math.min(80, Math.max(0, totalPoints - solution.protectedPoints)),
  }
}


/** Point 5 is offered once to the actual opener, independently of the open-deck joker. */
export function canFirstCardDeclare({playerId, openingPlayerId, turnPlayerId, cardCount, roundStarted, drewAnyCard}) {
  return roundStarted === true && playerId != null && playerId === openingPlayerId
    && playerId === turnPlayerId && cardCount === 13 && drewAnyCard === false
}

export function validate101Declaration(hand, wildJoker = null) {
  if (!Array.isArray(hand) || hand.length !== 13) {
    return { valid: false, reason: 'A declaration must contain exactly 13 cards.' }
  }

  if (!hasUniqueCardIds(hand, true)) return { valid:false, reason:'Every physical card must have a unique card ID.' }
  const copies = new Map()
  for (const card of hand) {
    if (!isPrintedJoker(card) && !hasValidNaturalCardShape(card)) return { valid:false, reason:'The hand contains an invalid rank or suit.' }
    const key = isPrintedJoker(card) ? 'printed' : `${normalizedRank(card.rank)}:${normalizedSuit(card.suit)}`
    copies.set(key, (copies.get(key) || 0) + 1)
    if (copies.get(key) > (key === 'printed' ? 4 : 2)) return { valid:false, reason:'This hand contains more card copies than the two decks allow.' }
  }

  const melds = enumerateMelds(hand, wildJoker)
  const byCard = buildMeldIndex(hand, melds)
  const fullMask = (1 << hand.length) - 1
  const memo = new Map()

  function search(remainingMask, sequenceCount, hasPureSequence) {
    if (remainingMask === 0) return sequenceCount >= 2 && hasPureSequence
    const key = `${remainingMask}:${Math.min(sequenceCount, 2)}:${hasPureSequence ? 1 : 0}`
    if (memo.has(key)) return memo.get(key)

    let first = 0
    while ((remainingMask & (1 << first)) === 0) first += 1
    for (const meld of byCard[first]) {
      if ((meld.mask & remainingMask) !== meld.mask) continue
      if (search(
        remainingMask ^ meld.mask,
        Math.min(2, sequenceCount + (meld.sequence ? 1 : 0)),
        hasPureSequence || meld.pure,
      )) {
        memo.set(key, true)
        return true
      }
    }

    memo.set(key, false)
    return false
  }

  const valid = search(fullMask, 0, false)
  return {
    valid,
    reason: valid ? '' : 'Need two sequences, including one pure sequence, with every card in a valid meld.',
  }
}

export function findDeclarationDiscard(hand, wildJoker = null) {
  if (!Array.isArray(hand) || hand.length !== 14 || !hasUniqueCardIds(hand, true)) return null
  for (const card of hand) {
    const remaining = hand.filter(candidate => String(candidate.id) !== String(card.id))
    if (remaining.length === 13 && validate101Declaration(remaining, wildJoker).valid) return card
  }
  return null
}

function orderScoringMeld(cards, meld) {
  if (!meld.sequence) return [...cards].sort((a, b) =>
    Number(a.joker) - Number(b.joker) || String(a.suit).localeCompare(String(b.suit)))
  const naturals = meld.pure ? cards : cards.filter(c => !c.joker)
  const jokers = meld.pure ? [] : cards.filter(c => c.joker)
  for (const aceHigh of [false, true]) {
    const positions = new Map(naturals.map(c => [rankNumber(c.rank, aceHigh), c]))
    const ranks = [...positions.keys()]
    const start = Math.min(Math.min(...ranks), 15 - cards.length)
    if (positions.size !== naturals.length || start < Math.max(1, Math.max(...ranks) - cards.length + 1)) continue
    let joker = 0
    const ordered = Array.from({length:cards.length}, (_,i) => positions.get(start+i) || jokers[joker++])
    if (ordered.every(Boolean)) return ordered
  }
  return cards
}

// A single solver supplies both the charged points and the displayed groups.
export function calculateHandBreakdown(hand, wildJoker = null, firstCardDeclaration = false) {
  if (!Array.isArray(hand) || hand.length > 14 || !hasUniqueCardIds(hand)
    || !hand.every(c => isPrintedJoker(c) || hasValidNaturalCardShape(c))) throw new TypeError('Invalid scoring hand.')
  const cards = hand
  const points = cards.map(c => getCardPoints(c, wildJoker))
  const total = points.reduce((sum, n) => sum + n, 0)
  const melds = enumerateMelds(cards, wildJoker)
  const byCard = buildMeldIndex(cards, melds)
  const all = (1 << cards.length) - 1
  const size = new Uint8Array(all + 1)
  for (let m = 1; m <= all; m++) size[m] = size[m >> 1] + (m & 1)
  const empty = { points:0, count:0, mask:0, meld:null, tail:null }
  const memo = new Map()
  const better = (a, b) => !b || a.points > b.points || (a.points === b.points && a.count > b.count)
  function search(mask, sequences = 0, pure = false) {
    if (!mask) return firstCardDeclaration || (sequences >= 2 && pure) ? empty : null
    const key = firstCardDeclaration ? mask : mask * 6 + sequences * 2 + Number(pure)
    if (memo.has(key)) return memo.get(key)
    const first = 31 - Math.clz32(mask & -mask)
    let best = search(mask ^ (1 << first), sequences, pure)
    for (const meld of byCard[first]) {
      if ((meld.mask & mask) !== meld.mask) continue
      const tail = search(mask ^ meld.mask, Math.min(2, sequences + Number(meld.sequence)), pure || meld.pure)
      if (!tail) continue
      const sum = meld.coveredPoints + tail.points
      const count = size[meld.mask] + tail.count
      if (!best || sum > best.points || (sum === best.points && count > best.count)) {
        best = { points:sum, count, mask:meld.mask | tail.mask, meld, tail }
      }
    }
    memo.set(key, best)
    return best
  }
  let best = search(all)
  if (!best) {
    // Without a second disjoint sequence, only the best single pure life counts.
    best = empty
    for (const meld of melds) if (meld.pure) {
      const candidate = { points:meld.coveredPoints, count:size[meld.mask], mask:meld.mask, meld, tail:empty }
      if (better(candidate, best)) best = candidate
    }
  }
  const typedCard = (card, i) => ({
    id: card.id ?? i, rank:card.rank, suit:card.suit, points:points[i],
    joker:isJokerCard(card, wildJoker), printedJoker:isPrintedJoker(card),
  })
  const renderedCards = cards.map(typedCard)
  const groups = []
  for (let node = best; node?.meld; node = node.tail) {
    const group = renderedCards.filter((_, i) => node.meld.mask & (1 << i))
    groups.push({type:node.meld.type, cards:orderScoringMeld(group, node.meld)})
  }
  const unprotectedCards = renderedCards.filter((_, i) => !(best.mask & (1 << i)))
  let rawPenalty = Math.max(0, total - best.points)
  let rule = firstCardDeclaration ? 'first_card_declaration' : 'normal_101'
  if (firstCardDeclaration && cards.length && !melds.length) {
    const rank = String(getWildJokerRank(wildJoker) || 'A')
    const value = HIGH_CARDS.has(rank) ? 10 : Number(rank) || 0
    rawPenalty = Math.max(0, 40 - value / 2 * renderedCards.filter(c => c.joker).length)
    rule = 'first_card_no_meld'
  }
  return {rule, groups, unprotectedCards, rawPenalty, cappedPenalty:Math.min(80, rawPenalty)}
}

export function calculate101Penalty(hand, wildJoker = null) {
  return calculateHandBreakdown(hand || [], wildJoker).cappedPenalty
}

export function calculateFirstCardPenalty(hand, wildJoker = null) {
  return calculateHandBreakdown(hand || [], wildJoker, true).cappedPenalty
}

export function scoreUndeclaredHand(hand, wildJoker, firstCardDeclaration) {
  return calculateHandBreakdown(hand || [], wildJoker, firstCardDeclaration).cappedPenalty
}

export function refillTablePiles(deck, discardPile, shuffle) {
  if (!discardPile.length && deck.length) {
    const shuffled = shuffle(deck)
    return { deck: shuffled.slice(1), discardPile: shuffled.slice(0, 1) }
  }
  if (deck.length <= 1 && discardPile.length > 1) {
    const recycled = shuffle(discardPile.slice(0, -1))
    return { deck: [...deck, ...recycled], discardPile: discardPile.slice(-1) }
  }
  return null
}

// Resolve the stock draw and any resulting refill as one table update.
export function takeClosedPileCard(deck, discardPile, shuffle, chooseIndex = () => 0) {
  const before = refillTablePiles(deck, discardPile, shuffle) ?? { deck, discardPile }
  if (!before.deck.length) return null
  const index = chooseIndex(before.deck.length)
  const card = before.deck[index]
  if (!card) return null
  const remaining = [...before.deck.slice(0, index), ...before.deck.slice(index + 1)]
  const after = refillTablePiles(remaining, before.discardPile, shuffle)
  return { card, ...(after ?? { deck: remaining, discardPile: before.discardPile }) }
}

export const POOL_101 = Object.freeze({
  eliminationScore: 101,
  firstDrop: 20,
  middleDrop: 40,
  invalidDeclaration: 80,
  maxRoundPenalty: 80,
})
export function rankedDropTurnId(originalRankedIds, eligibleIds) {
  if (originalRankedIds.length !== 6) return null
  const eligible = new Set(eligibleIds)
  return originalRankedIds.find(id => eligible.has(id)) ?? null
}

export function dealOrderAfterDealer(seatIds, dealerId) {
  const firstSeat = seatIds.indexOf(dealerId) + 1
  return [...seatIds.slice(firstSeat), ...seatIds.slice(0, firstSeat)]
}


/** Accept only bounded, disjoint IDs owned by this hand, never client card values. */
export function validateScoreGroupIds(groupIds, hand) {
  if (!Array.isArray(groupIds) || groupIds.length > 14) throw new TypeError('Invalid scoring groups.')
  const own = new Set(hand.map(card => String(card.id)))
  const seen = new Set()
  return groupIds.map(group => {
    if (!Array.isArray(group) || group.length < 1 || group.length > 14) throw new TypeError('Invalid scoring group.')
    return group.map(id => {
      if (typeof id !== 'string' || !own.has(id) || seen.has(id)) throw new TypeError('Scoring groups must use each card in your hand at most once.')
      seen.add(id)
      return id
    })
  })
}

function scorePlayerGroups(hand, wildJoker, groupIds) {
  const cards = hand.map(card => ({id:card.id, rank:card.rank, suit:card.suit, points:getCardPoints(card, wildJoker),
    joker:isJokerCard(card, wildJoker), printedJoker:isPrintedJoker(card)}))
  const byId = new Map(hand.map((card, i) => [String(card.id), i]))
  const melds = validateScoreGroupIds(groupIds, hand).flatMap(ids => {
    const indices = ids.map(id => byId.get(id))
    const meld = evaluateMeld(indices.map(i => hand[i]), wildJoker)
    return meld ? [{...meld, cards:orderScoringMeld(indices.map(i => cards[i]), meld)}] : []
  })
  const pure = melds.find(meld => meld.pure)
  // Keep the existing life requirements, without moving cards between groups.
  const eligible = !pure ? [] : melds.filter(meld => meld.sequence).length < 2 ? [pure] : melds
  const protectedIds = new Set(eligible.flatMap(group => group.cards.map(card => card.id)))
  const unprotectedCards = cards.filter(card => !protectedIds.has(card.id))
  const rawPenalty = unprotectedCards.reduce((total, card) => total + card.points, 0)
  return {rule:'player_groups', groups:eligible.map(({type,cards}) => ({type,cards})), unprotectedCards,
    rawPenalty, cappedPenalty:Math.min(80, rawPenalty)}
}

function scoreOpponentHand(hand, wildJoker, firstCardDeclaration, declaredOpponent, groupIds) {
  if (declaredOpponent && !firstCardDeclaration) {
    if (validate101Declaration(hand, wildJoker).valid) {
      return {...calculateHandBreakdown(hand, wildJoker), rule:'ready_undeclared', rawPenalty:2, cappedPenalty:2}
    }
    if (groupIds !== undefined) return scorePlayerGroups(hand, wildJoker, groupIds)
  }
  return calculateHandBreakdown(hand, wildJoker, firstCardDeclaration)
}

// Round points are capped before addition; a pool total is never capped.
export function finalize101Score(previousScore, result, {hand, wildJoker, firstCardDeclaration, declaredOpponent = false, groupIds, includeBreakdown = false} = {}) {
  const fixed = { win: 0, valid_show: 0, wrong_show: 80, declaration_timeout: 80, first_drop: 20, middle_drop: 40 }
  if (result !== 'normal_loss' && !Object.hasOwn(fixed, result)) throw new TypeError('Unknown round result.')
  const breakdown = result === 'normal_loss' ? scoreOpponentHand(hand, wildJoker, firstCardDeclaration, declaredOpponent, groupIds)
    : { rule:result, groups:[], unprotectedCards:[], rawPenalty:fixed[result], cappedPenalty:fixed[result] }
  const roundScore = breakdown.cappedPenalty
  const totalScore = previousScore + roundScore
  return { result, previousScore, roundScore, totalScore, eliminated: totalScore >= POOL_101.eliminationScore, ...(includeBreakdown ? { breakdown } : {}) }
}

// Practice hands are client-owned (no room or wallet state). Validate the cards
// and result inputs, never accept client-supplied round points.
export function scorePracticeRound(input) {
  const { roundNumber, players, winnerPlayerId, wildJoker, reason } = input || {}
  const declaration = reason === 'valid_declaration' || reason === 'first_card_declaration'
  const survivor = ['last_player_after_drop', 'wrong_declaration'].includes(reason)
  if (!Number.isSafeInteger(roundNumber) || roundNumber < 1 || !Array.isArray(players) || players.length < 2 || players.length > 6
    || (!declaration && !survivor)) throw new TypeError('Invalid practice scorecard.')
  const legalCard = card => card && typeof card.id === "string" && card.id.length <= 48 && card.id.length > 0
    && (isPrintedJoker(card) || hasValidNaturalCardShape(card))
  const ids = new Set(), copies = new Map()
  function checkCard(card) {
    if (!legalCard(card) || ids.has(card.id)) throw new TypeError('Invalid or duplicate practice card.')
    ids.add(card.id)
    const key = isPrintedJoker(card) ? 'printed' : normalizedRank(card.rank) + ':' + normalizedSuit(card.suit)
    const count = (copies.get(key) || 0) + 1
    if (count > (key === 'printed' ? 4 : 2)) throw new TypeError('Invalid practice deck copies.')
    copies.set(key, count)
  }
  if (wildJoker != null) checkCard(wildJoker)
  const playerIds = new Set()
  for (const p of players) {
    if (!p || typeof p.playerId !== "string" || !p.playerId || p.playerId.length > 48 || playerIds.has(p.playerId)
      || !Number.isFinite(p.previousScore) || p.previousScore < 0 || p.previousScore > 181 || !Number.isInteger(2 * p.previousScore)
      || !Array.isArray(p.hand) || p.hand.length > 14 || !['none','first_drop','middle_drop','show','timed_out'].includes(p.action)) throw new TypeError('Invalid practice seat.')
    playerIds.add(p.playerId)
    p.hand.forEach(checkCard)
    if (p.groupIds !== undefined) validateScoreGroupIds(p.groupIds, p.hand)
    if (p.previousScore < 101 && p.hand.length !== 13 && !(p.hand.length === 14 && p.action === 'middle_drop')) throw new TypeError('Invalid practice hand size.')
  }
  function inactive(p) { return p.previousScore >= 101 || p.action.endsWith('_drop') || p.action === 'timed_out' }
  const winner = players.find(p => p.playerId === winnerPlayerId)
  if (!winner || inactive(winner) || (declaration && !validate101Declaration(winner.hand, wildJoker).valid)
    || (survivor && players.some(p => p !== winner && !inactive(p) && !(p.action === 'show' && !validate101Declaration(p.hand, wildJoker).valid)))) throw new TypeError('Invalid practice winner.')
  return players.map(p => {
    const previousScore = p.previousScore
    if (previousScore >= 101) return { playerId:p.playerId, result:'did_not_play', previousScore, roundScore:null, totalScore:previousScore, eliminated:true }
    const result = p === winner ? 'win' : p.action.endsWith('_drop') ? p.action : p.action === 'timed_out' ? 'declaration_timeout'
      : p.action === 'show' ? (validate101Declaration(p.hand, wildJoker).valid ? 'valid_show' : 'wrong_show') : 'normal_loss'
    return { playerId:p.playerId, ...finalize101Score(previousScore, result, { hand:p.hand, wildJoker, includeBreakdown:true, firstCardDeclaration: reason === 'first_card_declaration', declaredOpponent:reason === 'valid_declaration', groupIds:p.groupIds }) }
  })
}

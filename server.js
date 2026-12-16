/* eslint-env node */
import { roomAvatar } from './server/roomAvatar.js';
import express from 'express';
import { createServer } from 'http';
import { Server } from 'socket.io';
import { normalizeSplitRules, splitEligible, allocateSplitTokens, distributableTokens } from './server/splitRules.js';
import { publicPagesRouter } from './server/publicPages.js';
import { billingConfigured, verifyAndCreditPlayPurchase } from './server/playBilling.js';
import { roomFundingFailure, walletConfigurationStatus } from './server/firebaseCredentials.js';
import { roomIdentityFailure } from './server/roomIdentityFailure.js';
import { isPrintedJoker as ruleIsPrintedJoker, isJokerCard as ruleIsJokerCard, validate101Declaration, selectWildJokerIndex, finalize101Score, scorePracticeRound, refillTablePiles, takeClosedPileCard, rankedDropTurnId, validateScoreGroupIds, canFirstCardDeclare } from './src/game/rummyRules.js';


function canTakeInitialOpenJoker(game, playerId) {
  const top = game.discardPile?.at(-1);
  return acceptsTurnMoves(game) && game.initialOpenJokerAvailable === true
    && game.drawnPlayerIds?.size === 0 && game.initialOpenJokerPlayerId === playerId
    && game.players[game.turnIndex]?.playerId === playerId
    && top?.id === game.initialOpenCardId && !game.lockedJokerIds?.has(String(top?.id));
}


const app = express();
app.use(publicPagesRouter());
const httpServer = createServer(app);

const io = new Server(httpServer, {
  cors: {
    origin: '*',
    methods: ['GET', 'POST'],
  },
  pingTimeout: 20000,
  pingInterval: 25000,
});

// Practice sessions are isolated from private rooms and wallet settlement.
const practiceScoreSessions = new Map();
const PRACTICE_SCORE_TTL_MS = 6 * 60 * 60 * 1000;
const MAX_PRACTICE_SCORE_SESSIONS = 4096;
const MAX_PLAYERS = 6;
const RECONNECT_GRACE_MS = 45_000;
const START_COUNTDOWN_SECONDS = 3;
const START_TOSS_FLIGHT_MS = 320;
const START_TOSS_GAP_MS = 110;
const START_FLIP_MS = 400;
const START_REVEAL_HOLD_MS = 850;
const START_HIGHEST_HOLD_MS = 1050;
const START_CROWN_MS = 620;
const START_DEALER_MS = 520;
const START_CLEAR_MS = 380;
const INITIAL_DEAL_FLIGHT_MS = 290;
const INITIAL_DEAL_GAP_MS = 95;
const INITIAL_DECK_SETUP_MS = 760;
const SCORE_WINDOW_SECONDS = 30;
const TURN_MAIN_SECONDS = 60;
const TURN_EXTRA_SECONDS = 30;
const ROUND_RESULT_SECONDS = 8;
const REJOIN_LOCK_SCORE = 80;
const MAX_REJOINS_PER_MATCH = 1;

function normaliseTableSize(value) {
  const parsed = Math.floor(Number(value) || MAX_PLAYERS);
  return Math.max(2, Math.min(MAX_PLAYERS, parsed));
}

function normaliseMinPlayers(value, tableSize = MAX_PLAYERS) {
  const maxSeats = normaliseTableSize(tableSize);
  const parsed = Math.floor(Number(value) || 2);
  return Math.max(2, Math.min(maxSeats, parsed));
}

// { code: { host, hostPlayerId, players: [{ id, playerId, name, connected }] } }
const rooms = {};
// { code: { players, deck, handsByPlayerId, discardPile, wildJoker, turnIndex, state } }
const games = {};
const disconnectTimers = new Map();

const SUITS = ['S', 'H', 'D', 'C'];
const RANKS = ['A', '2', '3', '4', '5', '6', '7', '8', '9', '10', 'J', 'Q', 'K'];

function normaliseCode(code) {
  return String(code || '').replace(/\D/g, '').slice(0, 4);
}

function isValidRoomCode(code) {
  return /^\d{4}$/.test(String(code || ''));
}

function buildDeck(offset = 0) {
  const deck = [];
  let id = offset;
  for (const suit of SUITS) {
    for (const rank of RANKS) {
      deck.push({ id: `${rank}${suit}_${id++}`, rank, suit });
    }
  }
  deck.push({
    id: `JKR_${offset}`,
    rank: 'JKR',
    suit: 'JOKER',
    isJoker: true,
  });
  deck.push({ id: `JKR_${offset}_2`, rank: 'JKR', suit: 'JOKER', isJoker: true });
  return deck;
}

function buildTwoDecks() {
  return [...buildDeck(0), ...buildDeck(100)];
}

function shuffle(deck) {
  const d = [...deck];
  for (let i = d.length - 1; i > 0; i -= 1) {
    const j = Math.floor(Math.random() * (i + 1));
    [d[i], d[j]] = [d[j], d[i]];
  }
  return d;
}

function seatingRankValue(rank) {
  rank = String(rank ?? '').trim().toUpperCase();
  if (['JKR', 'JOKER', '🃏'].includes(rank)) return 15;
  if (rank === 'A') return 14;
  if (rank === 'K') return 13;
  if (rank === 'Q') return 12;
  if (rank === 'J') return 11;
  return Number(rank) || 0;
}

function seatingSuitValue(suit) {
  // S, H, D, C: selection tie-break only, independent of hand grouping order.
  const values = { S:4, '♠':4, H:3, '♥':3, D:2, '♦':2, C:1, '♣':1 };
  return values[String(suit ?? '').trim().toUpperCase()] || 0;
}

function createSeatingDraw(players = []) {
  // Exactly one card per real player is taken from a server-shuffled selection
  // natural 52-card selection deck. A > K > Q > J > ... > 2.
  // Equal ranks use the project's
  // deterministic S > H > D > C order; no client performs randomness or
  // winner comparison, and no toss card is silently replaced before reveal.
  // Big Card selection ranks A through 2; game decks/jokers are untouched.
  const deck = shuffle(buildDeck(5000).filter(card => !ruleIsPrintedJoker(card)));
  const picks = players.map((player, index) => ({
    player,
    card: deck[index] || { id: `SEAT_${player.playerId}`, rank: '2', suit: 'C' },
  }));

  picks.sort((a, b) => {
    const rankDiff = seatingRankValue(b.card.rank) - seatingRankValue(a.card.rank);
    if (rankDiff) return rankDiff;
    return seatingSuitValue(b.card.suit) - seatingSuitValue(a.card.suit);
  });
  return picks.map(({ player, card }, rankOrder) => ({
    ...player,
    rankOrder,
    seatIndex: null,
    seatingCard: { id: card.id, rank: card.rank, suit: card.suit, isJoker: !!card.isJoker },
    hasCrown: rankOrder === 0,
  }));
}

function seatingDrawPayload(players = []) {
  return [...players]
    .sort((a, b) => (a.rankOrder ?? 99) - (b.rankOrder ?? 99))
    .map((p) => ({
      playerId: p.playerId,
      name: p.name,
      rankOrder: p.rankOrder ?? null,
      seatIndex: p.seatIndex ?? null,
      card: p.seatingCard || null,
      hasCrown: !!p.hasCrown,
    }));
}

function finalizeAutomaticSeating(room) {
  if (!room) return [];
  const pending = (room.pendingSeatingOrder || [])
    .sort((a, b) => (a.rankOrder ?? 99) - (b.rankOrder ?? 99));
  if (!pending.length) return [];

  // Highest card owns seat-order priority. The next-highest is immediately to
  // the RIGHT, then the next, continuing clockwise. With the local-player
  // rotation used by the clients this also keeps 2-player rooms opposite and
  // 3/4/5/6-player rooms evenly distributed with no fake/empty game seats.
  const liveById = new Map((room.players || []).map((player) => [player.playerId, player]));
  const seated = pending.map((rankedPlayer, rankOrder) => {
    const live = liveById.get(rankedPlayer.playerId) || rankedPlayer;
    return {
      ...rankedPlayer,
      ...live,
      rankOrder,
      seatIndex: rankOrder,
      seatingCard: rankedPlayer.seatingCard,
      hasCrown: rankOrder === 0,
    };
  });

  room.players = seated;
  room.pendingSeatingOrder = null;
  room.seatChoiceRequiredPlayerId = null;
  room.highCardPlayerId = seated[0]?.playerId || null;
  room.initialDealerPlayerId = seated.at(-1)?.playerId || null;
  return room.players;
}

function validateDeclaration(hand, wildJoker) {
  return validate101Declaration(hand, wildJoker);
}

function isEliminated(game, playerId) {
  return (game.scoresByPlayerId[playerId] || 0) >= 101;
}

function isRoundActive(game, player) {
  return !!player
    && player.isActive !== false && player.seatActive !== false
    && !player.hasLeft && !player.removed && !player.permanentlyDisconnected
    && (!Array.isArray(game.roundParticipantPlayerIds) || game.roundParticipantPlayerIds.includes(player.playerId))
    && !isEliminated(game, player.playerId)
    && Number(game.scoresByPlayerId[player.playerId] || 0) < 101
    && !game.droppedPlayerIds.has(player.playerId)
    && !(game.state === 'score_window' && game.scoreWindowStage === 'score'
      && (game.declaredPlayerIds?.has(player.playerId) || game.submittedScorePlayerIds?.has(player.playerId)));
}

function acceptsTurnMoves(game) {
  return game?.state === 'playing' && (!game.roundDeal || Date.now() >= game.roundDeal.playAt);
}

// Seat order is clockwise around the table. Moving +1 therefore moves to the
// player on the current player's RIGHT, which is the required 101 Pool turn direction.
function nextPlayableIndex(game, fromIndex) {
  if (!game.players.length) return -1;
  for (let offset = 1; offset <= game.players.length; offset += 1) {
    const index = (fromIndex + offset + game.players.length) % game.players.length;
    const player = game.players[index];
    if (isRoundActive(game, player) && player.connected !== false) return index;
  }
  return -1;
}

function selectRoundOpener(game, previousOpenerId) {
  const order = dealerRotationOrder(game);
  const participants = new Set(game.roundParticipantPlayerIds);
  const connected = new Set(game.players.filter(player => player.connected !== false).map(player => player.playerId));
  const start = order.indexOf(previousOpenerId) + 1;
  const ranked = [...order.slice(start), ...order.slice(0, start)];
  const eligible = ranked.filter(playerId => participants.has(playerId));
  return eligible.find(playerId => connected.has(playerId)) || eligible[0] || null;
}

function nextAfterDrop(game, fromIndex) {
  const id = rankedDropTurnId(game.dealerRotationPlayerIds || [],
    activeRoundPlayers(game).filter(player => player.connected !== false).map(player => player.playerId));
  return id ? game.players.findIndex(player => player.playerId === id) : nextPlayableIndex(game, fromIndex);
}

function activeRoundPlayers(game) {
  return game.players.filter((player) => isRoundActive(game, player));
}

function activeGamePlayers(game) {
  return game.players.filter((player) => !isEliminated(game, player.playerId));
}

// Next-round participation uses 101-point elimination and is independent of a
// temporary network loss. A disconnected seat remains reserved for the
// existing reconnect grace period; only a permanent exit removes eligibility.
function eligibleRolePlayers(game) {
  return (game.players || []).filter(player => player.playerId
    && player.isActive !== false && player.seatActive !== false
    && !player.hasLeft && !player.removed && !player.permanentlyDisconnected
    && Number(game.scoresByPlayerId?.[player.playerId] ?? 0) < 101);
}

// Rejoin eligibility uses surviving seats, not table capacity or socket presence.
function isRejoinLockedForFinalSeats(game) {
  return eligibleRolePlayers(game).length <= 2;
}

function shouldReturnEliminatedPlayerToLobby(game, player) {
  return !!player && !player.hasLeft && !player.removed && !player.permanentlyDisconnected
    && player.isActive !== false && player.seatActive !== false
    && isEliminated(game, player.playerId) && isRejoinLockedForFinalSeats(game)
    && (game.state === 'round_over' || game.state === 'finished' || !!game.lastFinalizedRoundNumber);
}

function closeFinalSeatsRejoinWindow(game) {
  if (!isRejoinLockedForFinalSeats(game)) return;
  game.rejoinCandidatePlayerIds = [];
  game.rejoinEndsAt = null;
}

function rejoinCandidates(game) {
  if (!game || game.state === 'finished' || game.splitFinalized) return [];
  const survivors = eligibleRolePlayers(game);
  if (survivors.length <= 2 || survivors.some((player) => (game.scoresByPlayerId[player.playerId] || 0) >= REJOIN_LOCK_SCORE)) return [];
  return game.players.filter(player => isEliminated(game, player.playerId)
    && Number(game.rejoinCountByPlayerId?.[player.playerId] || 0) < MAX_REJOINS_PER_MATCH
    && !game.rejoinDeclinedPlayerIds?.has(player.playerId)
    && player.isActive !== false && player.seatActive !== false
    && !player.hasLeft && !player.removed && !player.permanentlyDisconnected).map(player => player.playerId);
}

function rejoinStartingScore(game) {
  return Math.max(...eligibleRolePlayers(game).map((player) => game.scoresByPlayerId[player.playerId] || 0), 0) + 1;
}

function rejoinPlayerStatus(game, player) {
  if (player.hasLeft || player.removed || player.permanentlyDisconnected || player.isActive === false) return 'left';
  if (game.rejoinedWaitingPlayerIds?.has(player.playerId)) return 'rejoined_waiting';
  if (isEliminated(game, player.playerId)) return rejoinCandidates(game).includes(player.playerId) ? 'rejoin_pending' : 'eliminated';
  if (player.connected === false) return 'disconnected';
  return game.droppedPlayerIds.has(player.playerId) ? 'dropped' : 'active';
}

function rejoinOfferFor(game, playerId) {
  const player = game.players.find(p => p.playerId === playerId);
  const count = Number(game.rejoinCountByPlayerId?.[playerId] || 0);
  let reason = '';
  if (game.state === 'finished' || game.splitFinalized) reason = 'This match is complete.';
  else if (!player || player.hasLeft || player.removed || player.permanentlyDisconnected || player.isActive === false) reason = 'This seat has permanently left the table.';
  else if (isEliminated(game, playerId) && isRejoinLockedForFinalSeats(game)) reason = 'Rejoin closes when two or fewer players remain.';
  else if (count >= MAX_REJOINS_PER_MATCH) reason = 'Your one rejoin opportunity has already been used.';
  else if (game.rejoinDeclinedPlayerIds?.has(playerId)) reason = 'You declined this rejoin opportunity.';
  else if (game.state !== 'round_over' || !game.rejoinEndsAt || Date.now() >= game.rejoinEndsAt) reason = 'The between-round rejoin window is closed.';
  else if (!isEliminated(game, playerId)) reason = 'You are not eliminated.';
  else if (!rejoinCandidates(game).includes(playerId)) reason = 'Every remaining active player must be below 80 points.';
  return { available: !reason, reason, currentScore: Number(game.scoresByPlayerId[playerId] || 0),
    score: reason ? null : rejoinStartingScore(game), fee: game.entryFee || 0,
    remaining: Math.max(0, MAX_REJOINS_PER_MATCH - count), endsAt: game.rejoinEndsAt || null,
    status: player ? rejoinPlayerStatus(game, player) : 'left',
    returnToLobby: shouldReturnEliminatedPlayerToLobby(game, player) };
}

async function loadRejoinWallet() { return import('./server/rejoinWallet.js'); }

function withWalletIdentity(socket, handler) {
  return async (payload = {}, ack) => {
    if (!payload.idToken) {
      const player = rooms[normaliseCode(payload.code)]?.players.find(p => p.playerId === payload.playerId);
      if (player?.walletUid) { ack?.({ ok: false, message: 'Sign in again to restore this table.' }); return; }
      socket.walletUid = null;
      return handler(payload, ack);
    }
    let uid;
    try {
      const wallet = await loadRejoinWallet();
      uid = await wallet.verifyWalletIdentity(payload.idToken);
    } catch (error) {
      console.warn('[Room identity]', /^[a-z/-]+$/i.test(String(error?.code || '')) ? error.code : 'verification-failed');
      ack?.(roomIdentityFailure(error));
      return;
    }
    const player = rooms[normaliseCode(payload.code)]?.players.find(p => p.playerId === payload.playerId);
    if (player?.walletUid && player.walletUid !== uid) {
      ack?.({ok:false,code:'ROOM_ACCOUNT_MISMATCH',message:'This table seat belongs to a different account. Use that account or leave the old table first.'});
      return;
    }
    socket.walletUid = uid;
    return handler(payload, ack);
  };
}

function withRoomBalance(socket, mode, handler) {
  return withWalletIdentity(socket, async (payload, ack) => {
    const uid = socket.walletUid;
    if (!uid) { ack?.({ok:false,code:'ROOM_AUTH_REQUIRED',message:'Sign in to create or join a room.'}); return; }
    const code = normaliseCode(payload.code);
    const playerId = String(payload.playerId || '').trim();
    const room = rooms[code];
    const existing = room?.players.find(p => p.playerId === playerId);
    if (!isValidRoomCode(code) || !playerId || (mode === 'join' && !room) || (mode === 'create' && room && room.hostPlayerId !== playerId)) return handler(payload, ack);
    const fee = room ? (room.entryFee || 0) : Math.max(0, Math.floor(Number(payload.entryFee) || 0));
    if (!Number.isSafeInteger(fee)) return handler(payload, ack);
    // Reconnects use their existing seat: the entry fee may already be escrowed.
    if (existing || fee === 0) return handler(payload, ack);
    try {
      const wallet = await loadRejoinWallet();
      await wallet.requireRoomBalance(uid, fee);
    } catch (error) {
      const insufficient = error.code === 'ROOM_INSUFFICIENT_COINS';
      ack?.({ok:false,code:insufficient ? error.code : 'ROOM_BALANCE_CHECK_FAILED', message:insufficient ? error.message : 'Unable to verify your coin balance. Please retry.'});
      return;
    }
    if (socket.connected === false || socket.walletUid !== uid || rooms[code] !== room || (room && (room.entryFee || 0) !== fee)) {
      ack?.({ok:false,code:'ROOM_CHANGED',message:'The room or sign-in changed. Please retry.'});
      return;
    }
    return handler(payload, ack);
  });
}
function confirmRejoinState(code, game, actor, score, receipt = null) {
  game.rejoinCountByPlayerId ||= {};
  game.rejoinedWaitingPlayerIds ||= new Set();
  game.confirmedRejoinsByPlayerId ||= {};
  game.rejoinCountByPlayerId[actor.playerId] = 1;
  game.scoresByPlayerId[actor.playerId] = score;
  game.rejoinedWaitingPlayerIds.add(actor.playerId);
  const response = { ok: true, startingScore: score, fee: game.entryFee || 0,
    status: 'rejoined_waiting', roundNumber: game.roundNumber, balanceAfter: receipt?.balanceAfter };
  game.confirmedRejoinsByPlayerId[actor.playerId] = response;
  if (receipt) game.poolAmount = receipt.poolAfter;
  game.rejoinCandidatePlayerIds = rejoinCandidates(game);
  // Role selection is deferred to the EXISTING next-round transition.
  // No crown animation, Big Card draw or dealer rotation happens on confirmation.
  io.to(code).emit('player_rejoined_game', { code, playerId: actor.playerId, ...response });
  broadcastGameState(code);
  return response;
}

async function confirmPaidRejoin(code, game, actor, idToken) {
  const wallet = await loadRejoinWallet();
  const uid = await wallet.verifyWalletIdentity(idToken);
  if (!actor.walletUid || uid !== actor.walletUid) throw new Error('Rejoin requires the same account that joined this table.');
  const assertEligible = () => {
    if (games[code] !== game || !rejoinOfferFor(game, actor.playerId).available) throw new Error('This rejoin window has closed or eligibility changed.');
  };
  assertEligible();
  const details = { uid, matchId: game.matchId, playerId: actor.playerId, fee: game.entryFee,
    score: rejoinStartingScore(game), roundNumber: game.roundNumber,
    poolAfter: game.poolAmount + game.entryFee, fundedPool:true, assertEligible };
  const receipt = await wallet.chargeRejoinTokens(details);
  // A socket disconnect is temporary, not a failure. A permanent exit after
  // committing is rolled back, without reactivating a left seat.
  if (games[code] !== game || game.state !== 'round_over' || isRejoinLockedForFinalSeats(game) || actor.hasLeft || actor.permanentlyDisconnected || actor.isActive === false) {
    await wallet.refundRejoinTokens(details);
    throw new Error('Rejoin was cancelled; the token fee was refunded.');
  }
  return confirmRejoinState(code, game, actor, receipt.score, receipt);
}

// Preserve the ORIGINAL next-lower card distributor rotation for the session.
// The crown remains with its eligible owner; the distributor skips that seat.
function dealerRotationOrder(game) {
  const configured = Array.isArray(game?.dealerRotationPlayerIds)
    ? game.dealerRotationPlayerIds.filter(Boolean)
    : [];
  const ranked = [...(game?.players || [])]
    .sort((a, b) => (a.rankOrder ?? 99) - (b.rankOrder ?? 99))
    .map((player) => player.playerId);
  return configured.length ? [...configured, ...ranked.filter(id => !configured.includes(id))] : ranked;
}

function nextDealerIndexByTossRank(game, fromIndex) {
  const order = dealerRotationOrder(game);
  if (!order.length) return -1;
  const currentId = game.players[fromIndex]?.playerId || null;
  const currentOrderIndex = Math.max(-1, order.indexOf(currentId));
  for (let offset = 1; offset <= order.length; offset += 1) {
    const playerId = order[(currentOrderIndex + offset + order.length) % order.length];
    const playerIndex = game.players.findIndex((player) => player.playerId === playerId);
    if (playerIndex < 0) continue;
    const crownId = game.crownPlayerId || game.highCardPlayerId;
    if (playerId !== crownId && eligibleRolePlayers(game).some(p => p.playerId === playerId)) return playerIndex;
  }
  return -1;
}

// The single authoritative role flow for every real-player table size. Keep
// an eligible crown, rotate the distributor by the existing next-lower card
// order, and use points then original seat order only for required replacement.
function calculateTableRoles(game, { initial = false, rotate = false } = {}) {
  const eligible = eligibleRolePlayers(game);
  const eligiblePlayerIds = eligible.map(player => player.playerId);
  if (eligible.length < 2) return { crownPlayerId: null, distributorPlayerId: null, eligiblePlayerIds, reassigned: false };
  const order = dealerRotationOrder(game);
  const rankSorted = [...eligible].sort((a, b) => order.indexOf(a.playerId) - order.indexOf(b.playerId));
  const pointSorted = [...eligible].sort((a, b) =>
    Number(game.scoresByPlayerId?.[a.playerId] ?? 0) - Number(game.scoresByPlayerId?.[b.playerId] ?? 0)
    || (a.seatIndex ?? game.players.indexOf(a)) - (b.seatIndex ?? game.players.indexOf(b)));
  const previousCrown = game.crownPlayerId || game.highCardPlayerId || rankSorted[0].playerId;
  const previousDistributor = game.distributorPlayerId || game.players[game.dealerIndex]?.playerId;
  const crownValid = eligiblePlayerIds.includes(previousCrown);
  const crownPlayerId = initial ? rankSorted[0].playerId : crownValid ? previousCrown : pointSorted[0].playerId;
  const distributorValid = eligiblePlayerIds.includes(previousDistributor) && previousDistributor !== crownPlayerId;
  let distributorPlayerId;
  if (initial) distributorPlayerId = rankSorted.at(-1).playerId;
  else if (!distributorValid) distributorPlayerId = pointSorted.find(player => player.playerId !== crownPlayerId).playerId;
  else if (rotate) {
    const index = nextDealerIndexByTossRank({ ...game, crownPlayerId }, game.players.findIndex(player => player.playerId === previousDistributor));
    distributorPlayerId = game.players[index]?.playerId || previousDistributor;
  } else distributorPlayerId = previousDistributor;
  return { crownPlayerId, distributorPlayerId, eligiblePlayerIds, reassigned: !initial && (!crownValid || !distributorValid) };
}

function syncDealerCrown(game, options = {}) {
  const roles = calculateTableRoles(game, options);
  game.crownPlayerId = roles.crownPlayerId;
  game.distributorPlayerId = roles.distributorPlayerId;
  game.eligiblePlayerIds = roles.eligiblePlayerIds;
  game.dealerIndex = game.players.findIndex(player => player.playerId === roles.distributorPlayerId);
  if (roles.reassigned) game.rolesReassignedForNextRound = true;
  for (const player of game.players) {
    player.hasCrown = !!roles.crownPlayerId && player.playerId === roles.crownPlayerId;
    player.hasDealer = !!roles.distributorPlayerId && player.playerId === roles.distributorPlayerId;
  }
  return roles;
}

function safePoolAmount(game) {
  return distributableTokens(Math.max(0, Math.floor(Number(game.poolAmount) || 0)), game.splitRules?.feeBps || 0);
}

function buildSplitOffer(game) {
  if (game.splitFinalized || game.poolSettled) return null;
  const pending = game.splitProposal;
  const remaining = eligibleRolePlayers(game);
  const pendingRejoin = game.rejoinEndsAt > Date.now() && rejoinCandidates(game).length > 0;
  if (!pending && !splitEligible(game, remaining, pendingRejoin)) return null;
  const rules = normalizeSplitRules(pending?.automatic ? { ...game.splitRules, method:'equal' } : game.splitRules);
  const players = pending?.players || allocateSplitTokens(safePoolAmount(game), remaining.map(p=>({playerId:p.playerId,name:p.name,avatar:p.avatar,gender:p.gender,score:game.scoresByPlayerId[p.playerId] || 0})), rules);
  const confirmed = game.splitConfirmedPlayerIds || new Set();
  return {
    eligible:true, playerCount:players.length, poolAmount:pending?.poolAmount ?? safePoolAmount(game),
    playerIds:players.map(p=>p.playerId), players:players.map(p=>({...p,connected:game.players.find(x=>x.playerId===p.playerId)?.connected !== false})),
    sharesByPlayerId:Object.fromEntries(players.map(p=>[p.playerId,p.tokens])),
    method:rules.method, proposalId:pending?.id || null, endsAt:pending?.endsAt || null,
    twoPlayerConfigured:game.originTableSize===2 && rules.tableTypes.includes(2) && rules.minPlayers===2,
    originTableSize:game.originTableSize, manualButton:rules.manualButton, autoPopup:rules.autoPopup, precision:rules.precision,
    settlementPending:!!game.settlementPending, locked:!!pending?.locked, error:game.settlementError || '',
    confirmedPlayerIds:players.filter(p=>confirmed.has(p.playerId)).map(p=>p.playerId),
    requiresAllPlayers: !pending?.automatic, automatic: !!pending?.automatic,
  };
}

function roundHistoryEntry(game, details = {}) {
  const winnerPlayerId = game.roundWinnerPlayerId || null;
  return {
    roundNumber: game.roundNumber || 1, winnerPlayerId,
    reason: details.reason || 'round_over', message: details.message || 'Round completed.', finalizedAt: Date.now(),
    players: Object.values(game.roundScoreSeats || {}).map(player => {
      const row = game.roundResultsByPlayerId?.[player.playerId];
      const totalScore = row?.totalScore ?? player.previousScore;
      return { ...player, ...row, totalScore, roundScore: row?.roundScore ?? null,
        result: row?.result || 'did_not_play',
        status: totalScore >= 101 ? 'ELIMINATED' : row?.result === 'win' ? 'ROUND WINNER'
          : player.left ? 'LEFT' : row && isFixedExit(row.result) ? 'DROPPED' : 'ACTIVE' };
    }),
    split: game.splitFinalized ? game.splitResult || null : null,
  };
}

function isFixedExit(result) {
  return ['first_drop', 'middle_drop', 'wrong_show', 'declaration_timeout'].includes(result);
}

function saveScoreGroups(game, actor, roundNumber, groupIds) {
  if (!actor || Number(roundNumber) !== game.roundNumber || !isRoundActive(game, actor)
    || game.submittedScorePlayerIds?.has(actor.playerId)
    || !(acceptsTurnMoves(game) || (game.state === 'score_window' && Date.now() < game.scoreWindowEndsAt))) {
    return {ok:false, message:'This hand can no longer be rearranged for scoring.'};
  }
  try {
    const hand = game.handsByPlayerId[actor.playerId];
    if (![13, 14].includes(hand?.length)) return {ok:false,message:'The room hand is not ready.'};
    const groups = validateScoreGroupIds(groupIds, hand);
    game.scoreGroupsByPlayerId ||= Object.create(null);
    game.scoreGroupsByPlayerId[actor.playerId] = groups;
    game.preparedRoundScores = null;
    return {ok:true};
  } catch {
    return {ok:false,message:'The arrangement contains cards outside your current hand or uses a card twice.'};
  }
}

function computeRoundScore(game, playerId, result) {
  const hand = game.handsByPlayerId[playerId];
  if (result === "normal_loss" && (hand?.length !== 13 || hand.some(c => c?.id == null))) {
    throw new Error("Missing authoritative scoring hand");
  }
  const saved = game.scoreGroupsByPlayerId?.[playerId];
  const own = new Set((hand || []).map(card => String(card.id)));
  const groupIds = saved?.map(group => group.filter(id => own.has(id))).filter(group => group.length);
  return finalize101Score(Number(game.scoresByPlayerId[playerId] || 0), result, {
    hand, wildJoker:game.wildJoker, firstCardDeclaration:game.firstCardDeclaration, includeBreakdown:true,
    declaredOpponent:game.pendingRoundDetails?.reason === 'valid_declaration', groupIds,
  });
}

function commitRoundScore(game, playerId, row) {
  game.roundResultsByPlayerId ||= Object.create(null);
  if (game.roundResultsByPlayerId[playerId] || game.scoredPlayerIds?.has(playerId)) return false;
  return addPoints(game, playerId, row.roundScore, row);
}

function recordRoundScore(game, playerId, result) {
  if (game.roundResultsByPlayerId?.[playerId] || game.scoredPlayerIds?.has(playerId)) return false;
  return commitRoundScore(game, playerId, computeRoundScore(game, playerId, result));
}

function prepareRoundScores(game, winnerId) {
  const participants = game.roundParticipantPlayerIds || game.players.map(p => p.playerId);
  const rows = game.preparedRoundScores;
  if (rows && rows.winnerId === winnerId) return rows.entries;
  const entries = [];
  const ids = new Set();
  for (const id of participants) {
    if (game.scoredPlayerIds?.has(id)) continue;
    const hand = game.handsByPlayerId[id];
    // Cross-seat validation makes a corrupt deal a retryable server error, not a penalty.
    if (hand?.length !== 13 && id !== winnerId) throw new Error("Missing authoritative opponent hand");
    for (const c of hand || []) {
      const key = String(c?.id ?? "");
      if (!key || ids.has(key)) throw new Error("Duplicate or missing physical card id");
      ids.add(key);
    }
    entries.push([id, computeRoundScore(game, id, id === winnerId ? 'win' : 'normal_loss')]);
  }
  game.preparedRoundScores = {winnerId, entries};
  return entries;
}

function addPoints(game, playerId, points, row) {
  game.scoredPlayerIds ||= new Set();
  if (game.scoredPlayerIds.has(playerId)) return false;
  const safePoints = Math.max(0, Math.min(80, Number(points) || 0));
  game.scoresByPlayerId[playerId] = (Number(game.scoresByPlayerId[playerId]) || 0) + safePoints;
  game.roundPointsByPlayerId[playerId] = safePoints;
  game.scoredPlayerIds.add(playerId);
  if (row) game.roundResultsByPlayerId[playerId] = row;
  return true;
}

// Optional repeated-timeout policy. Disabled by default; one missed turn
// always retains the existing client auto-draw/auto-discard behavior.
function autoDropThreshold() {
  const configured = Number(process.env.AUTO_DROP_MISSED_TURNS || 0);
  return Number.isFinite(configured) && configured >= 2 ? Math.min(10, Math.floor(configured)) : 0;
}

function dropOfferFor(game, playerId) {
  const player = game.players.find(p => p.playerId === playerId);
  const currentScore = Number(game.scoresByPlayerId[playerId] || 0);
  const hasDrawn = game.drawnPlayerIds?.has(playerId) || false;
  const penalty = hasDrawn ? 40 : 20;
  const handSize = game.handsByPlayerId[playerId]?.length || 0;
  return {
    allowed: acceptsTurnMoves(game) && game.players[game.turnIndex]?.playerId === playerId
      && isRoundActive(game, player) && !game.scoredPlayerIds?.has(playerId) && [13, 14].includes(handSize),
    roundNumber: game.roundNumber, currentScore, penalty,
    type: hasDrawn ? 'Middle drop' : 'First drop',
    projectedScore: currentScore + penalty, eliminated: currentScore + penalty >= 101,
  };
}

function applyRoundDrop(code, game, actor, reason = 'voluntary') {
  const offer = dropOfferFor(game, actor.playerId);
  if (!offer.allowed || !recordRoundScore(game, actor.playerId, offer.penalty === 40 ? 'middle_drop' : 'first_drop')) {
    return { ok: false, message: 'This drop is no longer available.' };
  }
  game.droppedPlayerIds.add(actor.playerId);
  game.initialOpenJokerAvailable = false;
  const result = { ok: true, playerId: actor.playerId, roundNumber: game.roundNumber,
    previousScore: offer.currentScore, penalty: offer.penalty, totalScore: offer.projectedScore,
    dropType: offer.type, status: offer.eliminated ? 'ELIMINATED' : 'DROPPED', reason };
  io.to(code).emit('player_dropped', { code, ...result });
  const stillPlaying = activeRoundPlayers(game);
  if (stillPlaying.length <= 1) {
    finishRound(code, {
      reason: 'last_player_after_drop', roundWinnerPlayerId: stillPlaying[0]?.playerId || null,
      message: stillPlaying.length === 1
        ? `${stillPlaying[0].name} wins the round after the other players dropped.`
        : 'Round ended because no active players remain.',
    });
    return { ...result, roundOver: true };
  }
  const nextTurnIndex = nextAfterDrop(game, game.turnIndex);
  if (nextTurnIndex < 0) {
    finishRound(code, { reason: 'no_connected_players', message: 'Round paused because no active player is connected.' });
    return { ...result, roundOver: true };
  }
  game.turnIndex = nextTurnIndex;
  broadcastGameState(code);
  return { ...result, roundOver: false, nextTurnPlayerId: game.players[nextTurnIndex]?.playerId || null };
}

function clearDropTurnClock(game) {
  if (game.dropTurnTimer) clearTimeout(game.dropTurnTimer);
  game.dropTurnTimer = null;
  game.dropTurnClock = null;
}

function noteMissedTurn(code, game, turnId) {
  const clock = game.dropTurnClock;
  const actor = game.players[game.turnIndex];
  if (!clock || clock.id !== turnId || Date.now() < clock.endsAt
    || game.state !== 'playing' || !isRoundActive(game, actor) || actor.connected === false) return false;
  if (!clock.missed) {
    clock.missed = true;
    game.missedTurnsByPlayerId ||= {};
    game.missedTurnsByPlayerId[actor.playerId] = (game.missedTurnsByPlayerId[actor.playerId] || 0) + 1;
  }
  const threshold = autoDropThreshold();
  if (threshold && game.missedTurnsByPlayerId[actor.playerId] >= threshold) {
    return applyRoundDrop(code, game, actor, 'repeated_timeout').ok;
  }
  return false;
}

function syncDropTurnClock(code, game) {
  const actor = game.players[game.turnIndex];
  if (!acceptsTurnMoves(game) || !isRoundActive(game, actor)) {
    clearDropTurnClock(game);
    return;
  }
  const key = `${game.roundNumber}:${actor.playerId}`;
  if (game.dropTurnClock?.key === key) return;
  clearDropTurnClock(game);
  const now = Date.now();
  const clock = { key, id: `${key}:${game.dropTurnSerial = (game.dropTurnSerial || 0) + 1}`,
    startedAt: now, endsAt: now + (TURN_MAIN_SECONDS + TURN_EXTRA_SECONDS) * 1000, missed: false };
  game.dropTurnClock = clock;
  if (autoDropThreshold()) game.dropTurnTimer = setTimeout(() => {
    if (games[code] === game) noteMissedTurn(code, game, clock.id);
  }, clock.endsAt - now);
}

function validateDropTurnRequest(code, game, payload) {
  if (payload.roundNumber != null && Number(payload.roundNumber) !== game.roundNumber) {
    return { ok: false, message: 'That request belongs to an earlier round.' };
  }
  if (payload.turnId != null && payload.turnId !== game.dropTurnClock?.id) {
    return { ok: false, message: 'That turn has already ended.' };
  }
  if (payload.timeout === true) {
    if (!game.dropTurnClock || Date.now() < game.dropTurnClock.endsAt) {
      return { ok: false, message: 'The turn timer has not expired.' };
    }
    if (noteMissedTurn(code, game, game.dropTurnClock.id)) return { ok: true, autoDropped: true };
  }
  return null;
}

function dealRound(game, incrementRound = true) {
  clearDropTurnClock(game);
  if (game.roundDealTimer) clearTimeout(game.roundDealTimer);
  game.roundDealTimer = null;
  game.roundDeal = null;
  game.missedTurnsByPlayerId = {};
  if (game.nextRoundTimer) {
    clearTimeout(game.nextRoundTimer);
    game.nextRoundTimer = null;
  }
  if (game.scoreWindowTimer) {
    clearTimeout(game.scoreWindowTimer);
    game.scoreWindowTimer = null;
  }
  const previousRoundNumber = game.roundNumber || 0;
  syncDealerCrown(game, { initial: previousRoundNumber === 0, rotate: previousRoundNumber > 0 && !game.rolesReassignedForNextRound });
  game.rolesReassignedForNextRound = false;
  game.roundParticipantPlayerIds = [...game.eligiblePlayerIds];
  if (game.roundParticipantPlayerIds.length < 2) {
    game.state = 'finished';
    game.winnerPlayerId = game.roundParticipantPlayerIds[0] || game.roundWinnerPlayerId || null;
    return;
  }
  // Original toss ranks, not the dealer, crown, seat array position or last move,
  // determine both the first draw and the server-supplied deal animation.
  game.firstTurnPlayerId = selectRoundOpener(game, previousRoundNumber ? game.firstTurnPlayerId : null);
  const deck = shuffle(buildTwoDecks());
  const handsByPlayerId = Object.fromEntries(game.players.map((player) => [player.playerId, []]));
  const activePlayers = initialDealOrder(game);
  let cursor = 0;

  // Real-table style distribution: one card per active seat per pass instead
  // of giving 13-card blocks. Client hands are animated LEFT -> RIGHT.
  for (let cardNo = 0; cardNo < 13; cardNo++) {
    for (const player of activePlayers) {
      handsByPlayerId[player.playerId].push(deck[cursor++]);
    }
  }

  const remaining = deck.slice(cursor);
  // 101 Pool joker indicator can be any natural rank (including 2-10) or
  // the printed joker. This uses the same selection practice as the client.
  const wildIndex = selectWildJokerIndex(remaining);
  const [wildJoker = null] = wildIndex >= 0 ? remaining.splice(wildIndex, 1) : [];
  const firstDiscard = remaining.shift() || null;

  game.deck = remaining;
  game.handsByPlayerId = handsByPlayerId;
  game.discardPile = firstDiscard ? [firstDiscard] : [];
  game.lastDiscardByPlayerId = {};
  // Per-player action history for the current round. This is public table
  // information: tapping a profile can show every card that player discarded.
  game.discardHistoryByPlayerId = Object.fromEntries(game.players.map((player) => [player.playerId, []]));
  game.wildJoker = wildJoker;
  game.droppedPlayerIds = new Set();
  game.drawnPlayerIds = new Set();
  game.scoredPlayerIds = new Set();
  game.roundResultsByPlayerId = Object.create(null);
  game.preparedRoundScores = null;
  game.declarationInterrupted = false;
  game.roundScoreSeats = Object.fromEntries(game.players.map((player, index) => [player.playerId, {
    playerId: player.playerId, name: player.name, seatIndex: player.seatIndex ?? index,
    previousScore: Number(game.scoresByPlayerId[player.playerId] || 0),
  }]));
  game.rejoinedWaitingPlayerIds = new Set();
  game.rejoinDeclinedPlayerIds = new Set();
  if (!game.lastRoundPointsByPlayerId) {
    game.lastRoundPointsByPlayerId = Object.fromEntries(game.players.map((player) => [player.playerId, 0]));
  }
  game.roundPointsByPlayerId = Object.fromEntries(game.players.map((player) => [player.playerId, 0]));
  game.roundNumber = incrementRound ? previousRoundNumber + 1 : (previousRoundNumber || 1);
  game.state = 'playing';
  game.winnerPlayerId = null;
  game.roundWinnerPlayerId = null;
  game.declarationPlayerId = null;
  game.declarationSubmitted = false;
  game.firstCardDeclaration = false;
  game.scoreGroupsByPlayerId = Object.create(null);
  game.scoreWindowStage = null;
  game.scoreWindowEndsAt = null;
  game.submittedScorePlayerIds = new Set();
  game.declaredPlayerIds = new Set();
  game.rejoinCandidatePlayerIds = [];
  game.rejoinEndsAt = null;
  game.splitConfirmedPlayerIds = new Set();
  game.lastRoundDetails = null;

  game.turnIndex = game.players.findIndex(player => player.playerId === game.firstTurnPlayerId);
  game.lastAction = null;
  game.lockedJokerIds = new Set(); // Card IDs are reused across hands.
  game.initialOpenJokerAvailable = true;
  game.initialOpenJokerPlayerId = game.firstTurnPlayerId;
  game.initialOpenCardId = firstDiscard?.id ?? null;
}

function publicPlayers(players) {
  return players.map((p) => ({
    id: p.id,
    playerId: p.playerId,
    name: p.name,
    avatar: p.avatar || null,
    connected: p.connected !== false,
    seatIndex: p.seatIndex ?? null,
    rankOrder: p.rankOrder ?? null,
    seatingCard: p.seatingCard || null,
    hasCrown: !!p.hasCrown,
    hasDealer: !!p.hasDealer,
  }));
}

function recordPlayerDiscard(game, playerId, card) {
  if (!game || !playerId || !card) return;
  game.lockedJokerIds ||= new Set();
  if (ruleIsJokerCard(card, game.wildJoker)) game.lockedJokerIds.add(String(card.id));
  if (!game.discardHistoryByPlayerId) game.discardHistoryByPlayerId = {};
  if (!Array.isArray(game.discardHistoryByPlayerId[playerId])) game.discardHistoryByPlayerId[playerId] = [];
  game.discardHistoryByPlayerId[playerId].push(card);
  game.lastDiscardByPlayerId[playerId] = card;
}

function recordGameAction(game, action) {
  game.actionSequence = (game.actionSequence || 0) + 1;
  game.lastAction = {
    id: `${game.roundNumber || 1}-${game.actionSequence}`,
    ...action,
  };
}

function emitRoomUpdate(code) {
  const room = rooms[code];
  if (!room) return;
  const game = games[code];
  const phase = room.startSequence?.phase || null;
  const revealCards = ['revealed', 'highest', 'seat_order', 'dealer', 'cleanup', 'initial_deal', 'complete'].includes(phase);
  const revealHigh = ['highest', 'seat_order', 'dealer', 'cleanup', 'initial_deal', 'complete'].includes(phase);
  const revealDealer = ['dealer', 'cleanup', 'initial_deal', 'complete'].includes(phase);
  const pendingDraw = seatingDrawPayload(room.pendingSeatingOrder || []);
  const publicDraw = revealCards
    ? pendingDraw
    : phase === 'toss_flying'
      ? pendingDraw.map((pick) => ({ ...pick, card: null, hasCrown: false }))
      : [];

  io.to(code).emit('room_update', {
    code,
    hostPlayerId: room.hostPlayerId || null,
    tableSize: normaliseTableSize(room.tableSize),
    minPlayers: normaliseMinPlayers(room.minPlayers, room.tableSize),
    highCardPlayerId: revealHigh ? (room.highCardPlayerId || null) : null,
    dealerPlayerId: game ? game.distributorPlayerId || null : revealDealer ? (room.initialDealerPlayerId || null) : null,
    ...(game ? {
      crownPlayerId: game.crownPlayerId || null,
      distributorPlayerId: game.distributorPlayerId || null,
      eligiblePlayerIds: [...(game.eligiblePlayerIds || [])],
    } : {}),
    seatChoiceRequiredPlayerId: null,
    seatingDraw: publicDraw.length ? publicDraw : (room.pendingSeatingOrder ? [] : seatingDrawPayload(room.players)),
    players: publicPlayers(room.players).map(player => game ? {
      ...player,
      hasCrown: player.playerId === game.crownPlayerId,
      hasDealer: player.playerId === game.distributorPlayerId,
    } : player),
  });
}

function timerKey(code, playerId) {
  return `${code}:${playerId}`;
}

function clearDisconnectTimer(code, playerId) {
  const key = timerKey(code, playerId);
  const timer = disconnectTimers.get(key);
  if (timer) clearTimeout(timer);
  disconnectTimers.delete(key);
}

function bindPlayerSocket(code, player, socket) {
  if (!player || player.hasLeft || player.isActive === false) return;
  clearDisconnectTimer(code, player.playerId);
  player.id = socket.id;
  player.connected = true;
  socket.join(code);

  const game = games[code];
  if (game) {
    const gamePlayer = game.players.find((p) => p.playerId === player.playerId);
    if (gamePlayer) {
      gamePlayer.id = socket.id;
      gamePlayer.connected = true;
      gamePlayer.avatar = player.avatar || null;
    }
  }
}

function findGamePlayer(game, playerId, socketId) {
  return game?.players.find((p) =>
    p.id === socketId && (!playerId || p.playerId === playerId)
  );
}

function scoreAction(game, actor, payload, kind, perform) {
  if (!game || !actor) return {ok:false,message:'No active round was found.'};
  const roundNumber = payload.roundNumber == null ? game.roundNumber : Number(payload.roundNumber);
  const key = JSON.stringify([roundNumber, actor.playerId, kind]);
  game.scoreActionReceipts ||= new Map();
  const previous = payload.roundNumber == null ? null : game.scoreActionReceipts.get(key);
  if (previous) return previous;
  if (roundNumber !== game.roundNumber) return {ok:false,message:'That request belongs to an earlier round.'};
  const response = { ...perform(), roundNumber };
  if (response.ok && payload.roundNumber != null) game.scoreActionReceipts.set(key, response);
  return response;
}

function scoreWindowRequiredPlayerIds(game) {
  if (!game || game.state !== 'score_window') return [];
  if (game.scoreWindowStage === 'declare') {
    return game.declarationPlayerId ? [game.declarationPlayerId] : [];
  }
  return game.players
    .filter((player) => player.playerId !== game.roundWinnerPlayerId)
    .filter((player) => !player.hasLeft && !player.permanentlyDisconnected)
    .filter((player) => !Array.isArray(game.roundParticipantPlayerIds) || game.roundParticipantPlayerIds.includes(player.playerId))
    .filter((player) => !game.declaredPlayerIds?.has(player.playerId))
    .filter((player) => !game.droppedPlayerIds.has(player.playerId))
    .filter((player) => !isEliminated(game, player.playerId))
    .filter((player) => Number(game.scoresByPlayerId[player.playerId] || 0) < 101)
    .map((player) => player.playerId);
}

function isFirstCardDeclarationAvailable(game, playerId) {
  const actor = game.players.find(player => player.playerId === playerId);
  return !!actor && isRoundActive(game, actor) && canFirstCardDeclare({
    playerId, openingPlayerId:game.firstTurnPlayerId,
    turnPlayerId:game.players[game.turnIndex]?.playerId,
    cardCount:game.handsByPlayerId[playerId]?.length,
    roundStarted:acceptsTurnMoves(game),
    drewAnyCard:(game.drawnPlayerIds?.size || 0) > 0,
  });
}

function buildSnapshot(game, forPlayerId) {
  const playerMeta = game.players.map((p) => ({
    id: p.id,
    playerId: p.playerId,
    name: p.name,
    avatar: p.avatar || null,
    connected: p.connected !== false,
    seatIndex: p.seatIndex ?? game.players.indexOf(p),
    rankOrder: p.rankOrder ?? null,
    seatingCard: p.seatingCard || null,
    hasCrown: !!p.hasCrown,
    hasDealer: !!p.hasDealer,
    roundEligible: Number(game.scoresByPlayerId[p.playerId] || 0) < 101
      && (!Array.isArray(game.roundParticipantPlayerIds) || game.roundParticipantPlayerIds.includes(p.playerId)),
    handSize: (game.handsByPlayerId[p.playerId] || []).length,
    score: game.scoresByPlayerId[p.playerId] || 0,
    roundPoints: game.roundPointsByPlayerId[p.playerId] || 0,
    lastRoundPoints: game.lastRoundPointsByPlayerId?.[p.playerId] || 0,
    lastDiscard: game.lastDiscardByPlayerId?.[p.playerId] || null,
    discardHistory: [...(game.discardHistoryByPlayerId?.[p.playerId] || [])],
    dropped: game.droppedPlayerIds.has(p.playerId),
    isEliminated: isEliminated(game, p.playerId),
    rejoinCount: Number(game.rejoinCountByPlayerId?.[p.playerId] || 0),
    playerStatus: rejoinPlayerStatus(game, p),
    scoreSubmitted: game.submittedScorePlayerIds?.has(p.playerId) || false,
  }));

  const turnPlayer = game.players[game.turnIndex] || null;
  const current = acceptsTurnMoves(game) && isRoundActive(game, turnPlayer) ? turnPlayer : null;

  return {
    players: playerMeta,
    hand: game.handsByPlayerId[forPlayerId] || [],
    discardPile: game.discardPile.map(card => ({...card,openPickupLocked:game.lockedJokerIds?.has(String(card.id)) || false})),
    deckSize: game.deck.length,
    wildJoker: game.wildJoker || null,
    turnIndex: game.turnIndex,
    currentTurn: current?.id ?? null,
    currentTurnPlayerId: current?.playerId ?? null,
    firstTurnPlayerId: game.firstTurnPlayerId || null,
    state: game.state,
    roundNumber: game.roundNumber || 1,
    roundDeal: game.roundDeal && Date.now() < game.roundDeal.playAt ? game.roundDeal : null,
    dealerIndex: game.dealerIndex ?? 0,
    dealerPlayerId: game.players[game.dealerIndex]?.playerId || null,
    crownPlayerId: game.crownPlayerId || null,
    distributorPlayerId: game.distributorPlayerId || null,
    eligiblePlayerIds: [...(game.eligiblePlayerIds || [])],
    roundParticipantPlayerIds: [...(game.roundParticipantPlayerIds || game.eligiblePlayerIds || [])],
    highCardPlayerId: game.highCardPlayerId || null,
    seatingDraw: game.seatingDraw || [],
    winnerPlayerId: game.winnerPlayerId || null,
    roundWinnerPlayerId: game.roundWinnerPlayerId || null,
    declarationPlayerId: game.declarationPlayerId || null,
    declarationSubmitted: !!game.declarationSubmitted,
    scoreWindowStage: game.scoreWindowStage || null,
    scoreWindowEndsAt: game.scoreWindowEndsAt || null,
    scoreWindowSeconds: SCORE_WINDOW_SECONDS,
    turnMainSeconds: TURN_MAIN_SECONDS,
    turnExtraSeconds: TURN_EXTRA_SECONDS,
    turnTotalSeconds: TURN_MAIN_SECONDS + TURN_EXTRA_SECONDS,
    serverNow: Date.now(),
    turnId: game.dropTurnClock?.id || null,
    turnStartedAt: game.dropTurnClock?.startedAt || null,
    turnEndsAt: game.dropTurnClock?.endsAt || null,
    autoDropMissedTurns: autoDropThreshold(),
    hasDrawnThisRound: game.drawnPlayerIds?.has(forPlayerId) || false,
    dropOffer: dropOfferFor(game, forPlayerId),
    scoreWindowSecondsRemaining: game.scoreWindowEndsAt ? Math.max(0, Math.ceil((game.scoreWindowEndsAt - Date.now()) / 1000)) : null,
    requiredScorePlayerIds: scoreWindowRequiredPlayerIds(game),
    submittedScorePlayerIds: [...(game.submittedScorePlayerIds || new Set())],
    declaredPlayerIds: [...(game.declaredPlayerIds || new Set())],
    firstCardDeclarationAvailable: isFirstCardDeclarationAvailable(game, forPlayerId),
    canPickInitialOpenJoker: canTakeInitialOpenJoker(game, forPlayerId),
    rejoinCandidatePlayerIds: game.state === 'round_over' ? [...(game.rejoinCandidatePlayerIds || [])] : [],
    rejoinStartingScore: game.state === 'round_over' && game.rejoinCandidatePlayerIds?.length ? rejoinStartingScore(game) : null,
    rejoinEndsAt: game.rejoinEndsAt || null,
    rejoinOffer: rejoinOfferFor(game, forPlayerId),
    rejoinPaymentPending: game.rejoinPaymentsPending > 0,
    roundHistory: [...(game.roundHistory || [])],
    poolAmount: safePoolAmount(game),
    splitOffer: buildSplitOffer(game),
    splitFinalized: !!game.splitFinalized,
    splitResult: game.splitResult || null,
    prizeResult:game.prizeResult || null, settlementPending:!!game.settlementPending, settlementError:game.settlementError || null,
    lastAction: game.lastAction || null,
  };
}

function sendGameStateToPlayer(code, player) {
  const game = games[code];
  if (!game || !player?.connected || !player.id) return;
  io.to(player.id).emit('game_state', { code, ...buildSnapshot(game, player.playerId) });
}

function sendLatestRoundResult(code, player) {
  const game = games[code];
  if (!game?.lastRoundDetails || !player?.connected || !player.id) return;
  io.to(player.id).emit(
    'round_result',
    buildRoundResult(code, game, player.playerId, game.lastRoundDetails),
  );
}

function broadcastGameState(code) {
  const game = games[code];
  if (!game) return;
  if (acceptsTurnMoves(game)) {
    const piles = refillTablePiles(game.deck, game.discardPile, shuffle);
    if (piles) Object.assign(game, piles);
  }
  syncDropTurnClock(code, game);
  maybeAutoSplit(code, game);
  if (game.state === 'finished' && game.winnerPlayerId && !game.splitFinalized && !game.poolSettled && !game.settlementPending && !game.settlementError) void settleWinner(code);
  for (const player of game.players) sendGameStateToPlayer(code, player);
}

function startNextRoomDeal(code, game) {
  dealRound(game);
  if (game.state !== 'playing') {
    broadcastGameState(code);
    return;
  }
  const dealOrderPlayerIds = initialDealOrder(game).map(player => player.playerId);
  const startedAt = Date.now();
  const cardGapMs = 50;
  const cardFlightMs = 280;
  const dealStartDelayMs = INITIAL_DECK_SETUP_MS;
  const dealCardsDurationMs = (dealOrderPlayerIds.length * 13 - 1) * cardGapMs + cardFlightMs + 120;
  const endsAt = startedAt + dealStartDelayMs + dealCardsDurationMs;
  const playAt = endsAt + 3000;
  const roundDeal = { startedAt, endsAt, playAt, cardGapMs, cardFlightMs, dealStartDelayMs, dealCardsDurationMs, dealOrderPlayerIds, firstTurnPlayerId: game.firstTurnPlayerId };
  game.roundDeal = roundDeal;
  game.roundDealTimer = setTimeout(() => {
    if (games[code] !== game || game.roundDeal !== roundDeal) return;
    game.roundDealTimer = null;
    game.roundDeal = null;
    broadcastGameState(code);
  }, playAt - startedAt);
  io.to(code).emit('round_started', { code, roundNumber: game.roundNumber });
  broadcastGameState(code);
}

function buildRoundResult(code, game, forPlayerId, details = {}) {
  return {
    code,
    crownPlayerId: game.crownPlayerId || null,
    distributorPlayerId: game.distributorPlayerId || null,
    eligiblePlayerIds: [...(game.eligiblePlayerIds || [])],
    roundNumber: game.roundNumber || 1,
    state: game.state,
    reason: details.reason || 'round_over',
    message: details.message || 'Round over.',
    declarerPlayerId: details.declarerPlayerId || null,
    validDeclaration: details.validDeclaration ?? null,
    roundWinnerPlayerId: details.roundWinnerPlayerId || null,
    winnerPlayerId: game.winnerPlayerId || null,
    nextRoundInSeconds: game.state === 'round_over' ? ROUND_RESULT_SECONDS : null,
    rejoinCandidatePlayerIds: [...(game.rejoinCandidatePlayerIds || [])],
    rejoinStartingScore: game.rejoinCandidatePlayerIds?.length ? rejoinStartingScore(game) : null,
    rejoinEndsAt: game.rejoinEndsAt || null,
    rejoinOffer: rejoinOfferFor(game, forPlayerId),
    rejoinPaymentPending: game.rejoinPaymentsPending > 0,
    declaredPlayerIds: [...(game.declaredPlayerIds || new Set())],
    scoreWindowEndsAt: game.scoreWindowEndsAt || null,
    roundHistory: [...(game.roundHistory || [])],
    poolAmount: safePoolAmount(game),
    splitOffer: buildSplitOffer(game),
    splitFinalized: !!game.splitFinalized,
    splitResult: game.splitResult || null,
    prizeResult:game.prizeResult || null, settlementPending:!!game.settlementPending, settlementError:game.settlementError || null,
    scoresByPlayerId: { ...game.scoresByPlayerId },
    roundPointsByPlayerId: { ...game.roundPointsByPlayerId },
    lastRoundPointsByPlayerId: { ...(game.lastRoundPointsByPlayerId || game.roundPointsByPlayerId) },
    hand: [...(game.handsByPlayerId[forPlayerId] || [])],
    // Hands are revealed only in the completed round result so every client
    // receives the same reference-style scoreboard without leaking live cards.
    revealedHandsByPlayerId: Object.fromEntries(
      game.players.map((player) => [player.playerId, [...(game.handsByPlayerId[player.playerId] || [])]]),
    ),
    wildJoker: game.wildJoker || null,
    players: game.players.map((player) => ({
      id: player.id,
      playerId: player.playerId,
      name: player.name,
      avatar: player.avatar || null,
      connected: player.connected !== false,
      seatIndex: player.seatIndex ?? game.players.indexOf(player),
      rankOrder: player.rankOrder ?? null,
      seatingCard: player.seatingCard || null,
      hasCrown: !!player.hasCrown,
      hasDealer: !!player.hasDealer,
      score: game.scoresByPlayerId[player.playerId] || 0,
      roundPoints: game.roundPointsByPlayerId[player.playerId] || 0,
      lastRoundPoints: game.roundPointsByPlayerId[player.playerId] || 0,
      dropped: game.droppedPlayerIds.has(player.playerId),
      isEliminated: isEliminated(game, player.playerId),
      rejoinCount: Number(game.rejoinCountByPlayerId?.[player.playerId] || 0),
      playerStatus: rejoinPlayerStatus(game, player),
      handSize: (game.handsByPlayerId[player.playerId] || []).length,
      lastDiscard: game.lastDiscardByPlayerId?.[player.playerId] || null,
      discardHistory: [...(game.discardHistoryByPlayerId?.[player.playerId] || [])],
    })),
  };
}

function finishRound(code, details = {}) {
  const game = games[code];
  if (!game) return;
  if (game.lastFinalizedRoundNumber === game.roundNumber) return true;
  const winnerId = details.roundWinnerPlayerId || game.roundWinnerPlayerId || null;
  let entries;
  try {
    // No score mutations or finalized marker until all required rows validate.
    entries = prepareRoundScores(game, winnerId);
  } catch (error) {
    if (!game.scoreRecoveryLogged) {
      console.warn?.('[Scoring] Round not finalized:', code, game.roundNumber, error.message);
      game.scoreRecoveryLogged = true;
    }
    if (!game.scoreWindowTimer) {
      const round = game.roundNumber;
      game.scoreWindowTimer = setTimeout(() => {
        if (games[code] !== game || game.roundNumber !== round) return;
        game.scoreWindowTimer = null;
        finishRound(code, details);
      }, 1500);
    }
    return false;
  }
  game.scoreRecoveryLogged = false;
  for (const [id, row] of entries) commitRoundScore(game, id, row);
  game.roundWinnerPlayerId = winnerId;

  if (game.scoreWindowTimer) {
    clearTimeout(game.scoreWindowTimer);
    game.scoreWindowTimer = null;
  }
  if (game.scoreWindowInterval) {
    clearInterval(game.scoreWindowInterval);
    game.scoreWindowInterval = null;
  }
  game.scoreWindowEndsAt = null;
  // Preserve the completed round points and append immutable history before
  // the next deal resets roundPointsByPlayerId.
  game.lastRoundPointsByPlayerId = { ...game.roundPointsByPlayerId };
  game.roundHistory = game.roundHistory || [];
  game.roundHistory.push(roundHistoryEntry(game, details));
  game.lastFinalizedRoundNumber = game.roundNumber;

  const remaining = eligibleRolePlayers(game);
  const finalPair = game.originTableSize === 6 && game.originPlayerCount === 6 && remaining.length === 2;
  game.rejoinCandidatePlayerIds = finalPair ? [] : rejoinCandidates(game);
  game.rejoinEndsAt = game.rejoinCandidatePlayerIds.length ? Date.now() + ROUND_RESULT_SECONDS * 1000 : null;
  if (finalPair) {
    game.state = 'finished';
    game.winnerPlayerId = null;
    if (game.nextRoundTimer) clearTimeout(game.nextRoundTimer);
    game.nextRoundTimer = null;
    if (rooms[code]) rooms[code].gameStartScheduled = false;
    const rules = normalizeSplitRules({ ...game.splitRules, method:'equal' });
    const poolAmount = safePoolAmount(game);
    const players = allocateSplitTokens(poolAmount, remaining.map(p => ({ playerId:p.playerId,
      name:p.name, avatar:p.avatar, gender:p.gender, score:game.scoresByPlayerId[p.playerId] || 0 })), rules);
    game.splitProposal = { id:`${game.matchId}:final-pair`, players, poolAmount, automatic:true, locked:true, endsAt:null };
  } else if (remaining.length <= 1 && !game.rejoinCandidatePlayerIds.length) {
    game.state = 'finished';
    game.winnerPlayerId = remaining[0]?.playerId || game.roundWinnerPlayerId || null;
    if (game.nextRoundTimer) clearTimeout(game.nextRoundTimer);
    game.nextRoundTimer = null;
    game.rejoinCandidatePlayerIds = [];
    game.rejoinEndsAt = null;
    if (rooms[code]) rooms[code].gameStartScheduled = false;
  } else {
    game.state = 'round_over';
    game.winnerPlayerId = null;
  }

  syncDealerCrown(game);
  game.lastRoundDetails = finalPair ? { ...details, reason:'final_pair', message:'Two winners. The match is complete; the prize pool is split equally.' } : { ...details };
  game.splitOfferShownAt=buildSplitOffer(game) ? Date.now() : null;
  for (const player of game.players) {
    if (!player.connected || !player.id) continue;
    io.to(player.id).emit('round_result', buildRoundResult(code, game, player.playerId, game.lastRoundDetails));
  }
  broadcastGameState(code);

  if (finalPair) void finalizeSplit(code);

  // Earlier or smaller-table splits are optional and must never trap active players on the
  // result screen. Keep the offer visible during the normal result pause, but
  // automatically continue the game if all eligible players do not confirm it.
  // finalizeSplit() clears this timer when a split is accepted unanimously.
  if (game.state === 'round_over') {
    const advanceAfterResults = () => {
      const current = games[code];
      if (!current || current.state !== 'round_over' || current.splitFinalized) return;
      if (current.rejoinPaymentsPending > 0 || current.splitProposal || current.settlementPending) {
        current.nextRoundTimer = setTimeout(advanceAfterResults, 200);
        return;
      }
      current.rejoinCandidatePlayerIds = [];
      current.rejoinEndsAt = null;
      if(!current.splitOfferShownAt && buildSplitOffer(current)){
        current.splitOfferShownAt=Date.now();
        broadcastGameState(code);
        current.nextRoundTimer=setTimeout(advanceAfterResults,ROUND_RESULT_SECONDS*1000);
        return;
      }
      if (eligibleRolePlayers(current).length <= 1) {
        current.state = 'finished';
        current.winnerPlayerId = eligibleRolePlayers(current)[0]?.playerId || current.roundWinnerPlayerId || null;
        syncDealerCrown(current);
        broadcastGameState(code);
        return;
      }
      startNextRoomDeal(code, current);
    };
    game.nextRoundTimer = setTimeout(advanceAfterResults, ROUND_RESULT_SECONDS * 1000);
  }
  return true;
}

function resumeAfterWrongShow(code, playerId, reason) {
  const game = games[code];
  if (!game) return;
  if (game.scoreWindowTimer) clearTimeout(game.scoreWindowTimer);
  if (game.scoreWindowInterval) clearInterval(game.scoreWindowInterval);
  game.scoreWindowTimer = null;
  game.scoreWindowInterval = null;
  game.scoreWindowEndsAt = null;
  game.scoreWindowStage = null;
  game.declarationPlayerId = null;
  game.declarationSubmitted = false;
  game.roundWinnerPlayerId = null;
  game.pendingRoundDetails = null;
  game.submittedScorePlayerIds = new Set();
  game.state = 'playing';
  game.preparedRoundScores = null;
  if (reason !== 'declaration_interrupted') {
    recordRoundScore(game, playerId, reason === 'declaration_timeout' ? 'declaration_timeout' : 'wrong_show');
    game.droppedPlayerIds.add(playerId);
    io.to(code).emit('player_dropped', { code, roundNumber:game.roundNumber, playerId, penalty:80, reason });
  }
  const remaining = activeRoundPlayers(game);
  if (remaining.length <= 1) {
    finishRound(code, { reason, roundWinnerPlayerId: remaining[0]?.playerId || null,
      message: reason === 'declaration_interrupted' ? 'The declaration was interrupted. No timeout penalty was charged.' : 'Wrong show: 80 points. The remaining player wins the round.' });
    return;
  }
  const nextIndex = nextPlayableIndex(game, game.turnIndex);
  game.initialOpenJokerAvailable = false;
  if (nextIndex >= 0) game.turnIndex = nextIndex;
  broadcastGameState(code);
}

function finalizeScoreWindow(code) {
  const game = games[code];
  if (!game || game.state !== 'score_window') return;
  // The deadline is a maximum, not a mandatory wait after everyone submits.
  const allSubmitted = game.scoreWindowStage === 'score'
    && scoreWindowRequiredPlayerIds(game).every(id => game.submittedScorePlayerIds?.has(id));
  if (game.scoreWindowStage === 'score' && !allSubmitted && Date.now() < game.scoreWindowEndsAt) return;
  if (game.scoreWindowTimer) {
    clearTimeout(game.scoreWindowTimer);
    game.scoreWindowTimer = null;
  }
  if (game.scoreWindowInterval) {
    clearInterval(game.scoreWindowInterval);
    game.scoreWindowInterval = null;
  }

  // Only an uninterrupted, enabled declaration review can incur a timeout.
  if (game.scoreWindowStage === 'declare' && game.declarationPlayerId && !game.declarationSubmitted) {
    const actor = game.players.find(p => p.playerId === game.declarationPlayerId);
    const canCharge = actor && actor.connected !== false && !actor.hasLeft && !game.declarationInterrupted
      && process.env.DECLARATION_TIMEOUT_PENALTY !== '0' && game.handsByPlayerId[actor.playerId]?.length === 13;
    resumeAfterWrongShow(code, game.declarationPlayerId, canCharge ? 'declaration_timeout' : 'declaration_interrupted');
    return;
  }

  const winnerId = game.roundWinnerPlayerId;

  const details = game.pendingRoundDetails || {
    reason: 'declaration_window_complete',
    message: 'The 30-second declaration window ended.',
    declarerPlayerId: game.declarationPlayerId || null,
    validDeclaration: !!winnerId,
    roundWinnerPlayerId: winnerId,
  };
  if (finishRound(code, { ...details, scoreWindowFinalized: true })) game.pendingRoundDetails = null;
}

function emitDeclarationWindowState(code) {
  const game = games[code];
  if (!game || game.state !== 'score_window' || !game.scoreWindowEndsAt) return;
  const seconds = Math.max(0, Math.ceil((game.scoreWindowEndsAt - Date.now()) / 1000));
  io.to(code).emit('score_window_started', {
    code,
    roundNumber: game.roundNumber || 1,
    stage: game.scoreWindowStage || 'declare',
    declarerPlayerId: game.declarationPlayerId || null,
    winnerPlayerId: game.roundWinnerPlayerId || null,
    scoreWindowStartedAt: game.scoreWindowEndsAt - SCORE_WINDOW_SECONDS * 1000,
    scoreWindowEndsAt: game.scoreWindowEndsAt,
    seconds,
    requiredPlayerIds: scoreWindowRequiredPlayerIds(game),
    submittedPlayerIds: [...(game.submittedScorePlayerIds || new Set())],
    declaredPlayerIds: [...(game.declaredPlayerIds || new Set())],
    message: game.scoreWindowStage === 'declare'
      ? 'Finish confirmed. Arrange your 13 cards and press DECLARE SHOW before the 30-second timer reaches 0.'
      : 'Tap Score Hand to confirm, or wait for automatic scoring after 30 seconds.',
  });
}

function advanceScoreWindowTurn(code, fromIndex = null) {
  const game = games[code];
  if (!game || game.state !== 'score_window' || game.scoreWindowStage !== 'score') return;
  // Calculate from the authoritative deal as soon as a winner is known.
  if (game.roundWinnerPlayerId) {
    try { prepareRoundScores(game, game.roundWinnerPlayerId); } catch { /* Finalization retries without adding points. */ }
  }
  game.turnIndex = -1;
  if (scoreWindowRequiredPlayerIds(game).every(id => game.submittedScorePlayerIds?.has(id))) {
    finalizeScoreWindow(code);
    return;
  }
  broadcastGameState(code);
}

function submitFollowingDeclaration(code, actor, cardId, groupIds, roundNumber) {
  const game = games[code];
  if (cardId) return {ok:false,message:'The round already has a winner. Score your existing hand.'};
  if (!game?.roundWinnerPlayerId || game.scoreWindowStage !== 'score' ||
    !game.scoreWindowEndsAt || Date.now() >= game.scoreWindowEndsAt ||
    !scoreWindowRequiredPlayerIds(game).includes(actor.playerId)) {
    return {ok:false,message:'This hand will be scored automatically when the round ends.'};
  }
  if (groupIds !== undefined) {
    const saved = saveScoreGroups(game, actor, roundNumber ?? game.roundNumber, groupIds);
    if (!saved.ok) return saved;
  }
  let row;
  try {
    row = new Map(prepareRoundScores(game, game.roundWinnerPlayerId)).get(actor.playerId);
  } catch {
    return {ok:false,message:'The server is still validating the round. No penalty was added.'};
  }
  if (!row) return {ok:false,message:'This hand will be scored automatically.'};
  game.submittedScorePlayerIds.add(actor.playerId);
  const endsAt = game.scoreWindowEndsAt;
  advanceScoreWindowTurn(code);
  return {ok:true, valid:true, wrongShow:false, submitted:true, roundResult:row,
    scoreWindow:true, stage:'score', scoreWindowEndsAt:endsAt,
    winnerPlayerId:game.roundWinnerPlayerId, roundOver:game.state !== 'score_window', state:game.state};
}

function beginDeclarationWindow(code, actor, cardId, firstCardOnly = false) {
  const game = games[code];
  if (!game || !actor) return { ok: false, message: 'No active round was found.' };
  if (firstCardOnly && (cardId || !isFirstCardDeclarationAvailable(game, actor.playerId))) {
    return {ok:false, message:'Opening declaration is only for the first player before drawing, using all 13 cards.'};
  }
  if (game.state === 'score_window' && game.scoreWindowStage === 'score') {
    if (!game.scoreWindowEndsAt || Date.now() >= game.scoreWindowEndsAt) {
      return { ok: false, message: 'The 30-second declaration window has expired.' };
    }
    // Older clients label this action Declare; it cannot be a wrong show once a winner exists.
    return submitFollowingDeclaration(code, actor, cardId);
  }
  if (!acceptsTurnMoves(game)) return { ok: false, message: 'The round is not accepting a finish right now.' };
  const currentPlayer = game.players[game.turnIndex];
  if (!currentPlayer || actor.playerId !== currentPlayer.playerId || !isRoundActive(game, actor)) {
    return { ok: false, message: 'You can only finish on your turn.' };
  }

  const hand = game.handsByPlayerId[actor.playerId] || [];
  if (!cardId && isFirstCardDeclarationAvailable(game, actor.playerId)) {
    const verdict = validateDeclaration(hand, game.wildJoker);
    if (!verdict.valid) return { ok: false, message: `Initial 13 cards are not a valid declaration: ${verdict.reason}` };
    game.state = 'score_window';
    game.scoreWindowStage = 'score';
    game.firstCardDeclaration = true;
    game.declarationPlayerId = actor.playerId;
    game.declarationSubmitted = true;
    game.roundWinnerPlayerId = actor.playerId;
      game.submittedScorePlayerIds = new Set([actor.playerId]);
    game.declaredPlayerIds = new Set([actor.playerId]);
    game.declaredPlayerIds.add(actor.playerId);
    game.pendingRoundDetails = {
      reason: 'first_card_declaration',
      message: `${actor.name} declared with the initial 13 cards. Opponents are scored automatically after 30 seconds.`,
      declarerPlayerId: actor.playerId,
      roundWinnerPlayerId: actor.playerId,
      validDeclaration: true,
    };
    game.scoreWindowEndsAt = Date.now() + SCORE_WINDOW_SECONDS * 1000;
    if (game.scoreWindowTimer) clearTimeout(game.scoreWindowTimer);
    if (game.scoreWindowInterval) clearInterval(game.scoreWindowInterval);
    game.scoreWindowTimer = setTimeout(() => finalizeScoreWindow(code), SCORE_WINDOW_SECONDS * 1000);
    game.scoreWindowInterval = setInterval(() => emitDeclarationWindowState(code), 1000);
    emitDeclarationWindowState(code);
    advanceScoreWindowTurn(code, game.turnIndex);
    return { ok: true, firstCardDeclaration: true, roundOver: game.state !== 'score_window', valid: true, stage:'score', scoreWindow:true, scoreWindowEndsAt:game.scoreWindowEndsAt, winnerPlayerId:actor.playerId };
  }
  if (hand.length !== 14) return { ok: false, message: 'Draw a card before using Finish.' };
  const discardIndex = hand.findIndex((card) => card.id === cardId);
  if (discardIndex < 0) return { ok: false, message: 'Select a card from your hand for the finish slot.' };

  const [discardedCard] = hand.splice(discardIndex, 1);
  game.discardPile.push(discardedCard);
  recordPlayerDiscard(game, actor.playerId, discardedCard);
  game.handsByPlayerId[actor.playerId] = hand;
  game.state = 'score_window';
  game.scoreWindowStage = 'declare';
  game.declarationInterrupted = false;
  game.declarationPlayerId = actor.playerId;
  game.declarationSubmitted = false;
  game.roundWinnerPlayerId = null;
  game.pendingRoundDetails = null;
  game.submittedScorePlayerIds = new Set();
  game.declaredPlayerIds = new Set();
  game.rejoinCandidatePlayerIds = [];
  game.rejoinEndsAt = null;
  game.scoreWindowEndsAt = Date.now() + SCORE_WINDOW_SECONDS * 1000;

  if (game.nextRoundTimer) {
    clearTimeout(game.nextRoundTimer);
    game.nextRoundTimer = null;
  }
  if (game.scoreWindowTimer) clearTimeout(game.scoreWindowTimer);
  if (game.scoreWindowInterval) clearInterval(game.scoreWindowInterval);

  emitDeclarationWindowState(code);
  broadcastGameState(code);

  const emitTick = () => {
    const current = games[code];
    if (!current || current.state !== 'score_window' || !current.scoreWindowEndsAt) return;
    const seconds = Math.max(0, Math.ceil((current.scoreWindowEndsAt - Date.now()) / 1000));
    io.to(code).emit('score_window_tick', {
      code,
      roundNumber: current.roundNumber || 1,
      stage: current.scoreWindowStage || 'declare',
      declarerPlayerId: current.declarationPlayerId || null,
      winnerPlayerId: current.roundWinnerPlayerId || null,
      scoreWindowEndsAt: current.scoreWindowEndsAt,
      seconds,
      requiredPlayerIds: scoreWindowRequiredPlayerIds(current),
      submittedPlayerIds: [...(current.submittedScorePlayerIds || new Set())],
      declaredPlayerIds: [...(current.declaredPlayerIds || new Set())],
    });
    if (seconds <= 0 && current.scoreWindowInterval) {
      clearInterval(current.scoreWindowInterval);
      current.scoreWindowInterval = null;
    }
  };
  emitTick();
  game.scoreWindowInterval = setInterval(emitTick, 1000);
  game.scoreWindowTimer = setTimeout(() => finalizeScoreWindow(code), SCORE_WINDOW_SECONDS * 1000);

  return {
    ok: true,
    scoreWindow: true,
    stage: 'declare',
    declarerPlayerId: actor.playerId,
    scoreWindowEndsAt: game.scoreWindowEndsAt,
    discardedCard,
  };
}

function submitDeclarationShow(code, actor) {
  const game = games[code];
  if (!game || game.state !== 'score_window' || game.scoreWindowStage !== 'declare') {
    return { ok: false, message: 'The 30-second declaration window is not open.' };
  }
  if (!game.scoreWindowEndsAt || Date.now() >= game.scoreWindowEndsAt) {
    return { ok: false, message: 'The 30-second declaration window has expired.' };
  }
  if (!actor || actor.playerId !== game.declarationPlayerId) {
    return { ok: false, message: 'Only the player who used Finish can submit this declaration.' };
  }
  if (game.declarationSubmitted) return { ok: false, message: 'Declaration has already been submitted.' };

  const hand = game.handsByPlayerId[actor.playerId] || [];
  if (hand.length !== 13 || new Set(hand.map(c => String(c?.id ?? ""))).size !== 13 || hand.some(c=>c?.id == null)) {
    game.declarationInterrupted = true;
    return {ok:false,message:'The authoritative hand is not ready. No penalty was added.'};
  }

  const verdict = validateDeclaration(hand, game.wildJoker);
  if (!verdict.valid && !verdict.reason.startsWith('Need two sequences')) {
    game.declarationInterrupted = true;
    return {ok:false,message:'The server could not validate the deal. No penalty was added.'};
  }
  game.declarationSubmitted = true;
  game.submittedScorePlayerIds.add(actor.playerId);
  game.scoreWindowStage = 'score';

  io.to(code).emit('player_declared', {
    code,
    roundNumber: game.roundNumber,
    playerId: actor.playerId,
    valid: verdict.valid,
    reason: verdict.reason,
  });

  if (verdict.valid) {
    game.roundWinnerPlayerId = actor.playerId;
    game.declaredPlayerIds.add(actor.playerId);
    game.scoreWindowEndsAt = Date.now() + SCORE_WINDOW_SECONDS * 1000;
    if (game.scoreWindowTimer) clearTimeout(game.scoreWindowTimer);
    game.scoreWindowTimer = setTimeout(() => finalizeScoreWindow(code), SCORE_WINDOW_SECONDS * 1000);
    game.pendingRoundDetails = {
      reason: 'valid_declaration',
      message: `${actor.name} made a valid declaration. Scores finalize when everyone finishes or the 30-second timer expires.`,
      declarerPlayerId: actor.playerId,
      validDeclaration: true,
      roundWinnerPlayerId: actor.playerId,
    };
  } else {
    resumeAfterWrongShow(code, actor.playerId, 'wrong_declaration');
    return { ok: true, valid: false, wrongShow: true, penalty: 80, reason: verdict.reason, state:game.state, roundOver:game.state !== 'playing' };
  }

  emitDeclarationWindowState(code);
  const response = {
    ok: true,
    valid: verdict.valid,
    reason: verdict.reason,
    scoreWindow: true,
    stage: 'score',
    scoreWindowEndsAt: game.scoreWindowEndsAt,
    winnerPlayerId: game.roundWinnerPlayerId || null,
  };
  advanceScoreWindowTurn(code, game.turnIndex);
  response.roundOver = game.state !== 'score_window';
  response.state = game.state;
  return response;
}

async function loadPrizeWallet() { return import('./server/prizeWallet.js'); }

function createSplitProposal(code, game, offer) {
  game.splitRequestCount=(game.splitRequestCount || 0)+1;
  game.splitRequestCountsByCount ||= {};
  game.splitRequestCountsByCount[offer.playerCount]=(game.splitRequestCountsByCount[offer.playerCount] || 0)+1;
  game.splitConfirmedPlayerIds=new Set();
  game.splitProposal={id:`${game.matchId}:${game.splitRequestCount}`,players:offer.players,poolAmount:offer.poolAmount,
    endsAt:Date.now()+normalizeSplitRules(game.splitRules).timeoutSeconds*1000};
  game.splitProposal.timer=setTimeout(()=>cancelSplit(code,'Voting timed out. Not all players agreed. The game will continue until a winner is decided.'),game.splitProposal.endsAt-Date.now());
}

function maybeAutoSplit(code, game) {
  if (game.splitProposal || !normalizeSplitRules(game.splitRules).autoPopup) return;
  const offer=buildSplitOffer(game);
  if (!offer) return;
  const key=`${offer.playerCount}:${[...offer.playerIds].sort().join(',')}`;
  game.autoSplitShownKeys ||= new Set();
  if (game.autoSplitShownKeys.has(key)) return;
  game.autoSplitShownKeys.add(key);
  createSplitProposal(code, game, offer);
  io.to(code).emit('split_update',{code,splitOffer:buildSplitOffer(game)});
}

function cancelSplit(code, message = 'Not all players agreed. The game will continue until a winner is decided.') {
  const game=games[code];
  if (!game?.splitProposal || game.settlementPending || game.splitProposal.locked) return false;
  clearTimeout(game.splitProposal.timer);
  game.splitProposal=null;
  game.splitConfirmedPlayerIds=new Set();
  game.settlementError=null;
  io.to(code).emit('split_update',{code,splitOffer:null,declined:true,message});
  broadcastGameState(code);
  return true;
}

async function settleWinner(code) {
  const game=games[code];
  if (!game || game.poolSettled || game.settlementPending || !game.winnerPlayerId || game.splitFinalized) return;
  game.settlementPending=true;
  try {
    const winner=game.players.find(p=>p.playerId===game.winnerPlayerId);
    const tokens=safePoolAmount(game);
    if (!winner) throw new Error('Winner wallet is not available.');
    if (tokens>0) {
      const wallet=await loadPrizeWallet();
      await wallet.settlePool(wallet.walletDb(),{matchId:game.matchId,kind:'winner',awards:[{uid:winner.walletUid,playerId:winner.playerId,tokens}],
        assertEligible:()=>{if(games[code]!==game || game.state!=='finished' || game.winnerPlayerId!==winner.playerId || game.splitFinalized) throw new Error('Winner changed before settlement.')}});
    }
    game.poolSettled=true;
    game.prizeResult={kind:'winner',poolAmount:tokens,awards:[{playerId:winner.playerId,tokens}],settled:true};
    game.settlementError=null;
  } catch(error) { game.settlementError=error.message || 'Wallet settlement is unavailable. No prize success is confirmed.'; }
  finally { game.settlementPending=false; broadcastGameState(code); }
}

async function finalizeSplit(code) {
  const game = games[code];
  if (!game || game.splitFinalized || game.settlementPending || !game.splitProposal) return false;
  const offer = buildSplitOffer(game);
  if (!offer) return false;
  const proposal = game.splitProposal;
  if (game.state !== (proposal.automatic ? 'finished' : 'round_over')) return false;
  const confirmed = game.splitConfirmedPlayerIds || new Set();
  if (!proposal.automatic && !offer.playerIds.every((playerId) => confirmed.has(playerId))) return false;
  if (!proposal.locked && !offer.players.every(p=>p.connected)) return false;
  if (!proposal.locked && offer.endsAt <= Date.now()) { cancelSplit(code,'Split expired. The match continues.'); return false; }
  // Once unanimous agreement locks settlement, a network/credential error
  // must not resume gameplay: an ambiguous commit can only be retried using
  // the same persistent pool ID and allocation.
  proposal.locked=true;
  game.settlementPending=true;
  clearTimeout(proposal.timer);
  try {
    if (offer.poolAmount > 0) {
      const wallet=await loadPrizeWallet();
      const awards=offer.players.map(p=>({uid:game.players.find(x=>x.playerId===p.playerId)?.walletUid,playerId:p.playerId,tokens:p.tokens}));
      await wallet.settlePool(wallet.walletDb(),{matchId:game.matchId,kind:'split',awards,assertEligible:()=>{
        if(games[code]!==game || game.splitProposal!==proposal || game.state!==(proposal.automatic ? 'finished' : 'round_over')) throw new Error('Split changed before settlement.');
      }});
    }
  } catch(error) {
    game.settlementPending=false;
    game.settlementError=error.message || 'Wallet settlement failed. Tokens were not confirmed.';
    io.to(code).emit('split_update',{code,splitOffer:buildSplitOffer(game)});
    broadcastGameState(code);
    return false;
  }

  if (game.nextRoundTimer) {
    clearTimeout(game.nextRoundTimer);
    game.nextRoundTimer = null;
  }
  game.splitFinalized = true;
  game.poolSettled=true;
  game.settlementPending=false;
  game.settlementError=null;
  game.splitProposal=null;
  game.state = 'finished';
  game.winnerPlayerId = null;
  game.splitResult = {
    playerCount:offer.playerCount, method:offer.method, precision:offer.precision,
    poolAmount: offer.poolAmount,
    sharesByPlayerId:offer.sharesByPlayerId,
    players:offer.players,
    status:'SPLIT_COMPLETED', settled:true,
    playerIds: [...offer.playerIds],
    finalizedAt: Date.now(),
  };

  game.roundHistory = game.roundHistory || [];
  game.roundHistory.push({
    type: 'split',
    roundNumber: game.roundNumber || 1,
    finalizedAt: Date.now(),
    poolAmount: offer.poolAmount,
    sharesByPlayerId:offer.sharesByPlayerId,
    playerIds: [...offer.playerIds],
  });

  io.to(code).emit('split_finalized', { code, ...game.splitResult });
  game.lastRoundDetails = {
    reason: 'split_finalized',
    message: proposal.automatic ? 'Match complete. Two winners split the prize pool equally.' : 'All players agreed. The funded token pool has been distributed successfully.',
    roundWinnerPlayerId: game.roundWinnerPlayerId || null,
  };
  for (const player of game.players) {
    if (!player.connected || !player.id) continue;
    io.to(player.id).emit('round_result', buildRoundResult(code, game, player.playerId, game.lastRoundDetails));
  }
  broadcastGameState(code);
  return true;
}

function stopActiveGameForExit(code, playerId, playerName, reason = 'left') {
  const game = games[code];
  if (!game) return false;
  const player = game.players.find(p => p.playerId === playerId);
  if (!player) return false;
  player.hasLeft = true;
  player.isActive = false;
  player.permanentlyDisconnected = reason === 'connection_closed';
  syncDealerCrown(game);
  return true;
}

function removePlayerAfterGrace(code, playerId) {
  const room = rooms[code];
  if (!room) return;

  const player = room.players.find((p) => p.playerId === playerId);
  if (!player || player.connected) return;

  // Keep disconnected hands for authoritative timeout scoring and the result
  // snapshot. Leaving cannot remove a hand or terminate this window early.
  const pendingGame = games[code];
  if(pendingGame?.settlementPending || pendingGame?.splitProposal?.locked){const key=timerKey(code,playerId);disconnectTimers.set(key,setTimeout(()=>removePlayerAfterGrace(code,playerId),1000));return;}
  player.hasLeft = true;
  player.isActive = false;
  const exitingGamePlayer = pendingGame?.players.find(p => p.playerId === playerId);
  if (exitingGamePlayer) {
    exitingGamePlayer.hasLeft = true;
    exitingGamePlayer.isActive = false;
    exitingGamePlayer.permanentlyDisconnected = true;
    syncDealerCrown(pendingGame);
    if(pendingGame.splitProposal)cancelSplit(code,'A split participant permanently left. The match continues.');
  }
  if (pendingGame?.state === 'score_window' && pendingGame.scoreWindowStage === 'declare' && pendingGame.declarationPlayerId === playerId) {
    resumeAfterWrongShow(code, playerId, 'declaration_interrupted');
  }
  if (pendingGame?.state === 'score_window' && pendingGame.scoreWindowStage === 'score') {
    const key = timerKey(code, playerId);
    clearDisconnectTimer(code, playerId);
    disconnectTimers.set(key, setTimeout(() => {
      disconnectTimers.delete(key);
      removePlayerAfterGrace(code, playerId);
    }, Math.max(1, pendingGame.scoreWindowEndsAt - Date.now()) + ROUND_RESULT_SECONDS * 1000));
    advanceScoreWindowTurn(code);
    return;
  }

  const removedRoomIndex = room.players.findIndex((p) => p.playerId === playerId);
  if (removedRoomIndex >= 0) room.players.splice(removedRoomIndex, 1);

  const game = games[code];
  if (game) {
    const previousTurnPlayerId = game.players[game.turnIndex]?.playerId || null;
    const removedGameIndex = game.players.findIndex((p) => p.playerId === playerId);
    if (removedGameIndex >= 0) {
      if (playerId === game.initialOpenJokerPlayerId) game.initialOpenJokerAvailable = false;
      if (game.roundScoreSeats?.[playerId] && game.lastFinalizedRoundNumber !== game.roundNumber) {
        game.roundScoreSeats[playerId].left = true;
        if (game.roundParticipantPlayerIds?.includes(playerId) && !game.scoredPlayerIds?.has(playerId)) {
          // A disconnected seat in the declaration window still gets its hand scored.
          const length = game.handsByPlayerId[playerId]?.length;
          if (length === 13 || length === 14) recordRoundScore(game, playerId, length === 13 ? 'normal_loss' : 'middle_drop');
        }
      }
      game.players.splice(removedGameIndex, 1);
      delete game.handsByPlayerId[playerId];
      delete game.scoresByPlayerId[playerId];
      delete game.roundPointsByPlayerId[playerId];
      if (game.lastRoundPointsByPlayerId) delete game.lastRoundPointsByPlayerId[playerId];
      game.droppedPlayerIds.delete(playerId);

      if (game.players.length === 0) {
        delete games[code];
      } else {
        if (removedGameIndex < game.turnIndex) game.turnIndex -= 1;
        if (game.turnIndex >= game.players.length) game.turnIndex = 0;
        syncDealerCrown(game);

        if (['playing', 'initial_deal'].includes(game.state) && activeRoundPlayers(game).length <= 1) {
          finishRound(code, {
            reason: 'opponents_left',
            roundWinnerPlayerId: activeRoundPlayers(game)[0]?.playerId || null,
            message: 'Round completed because no other active opponent remains.',
          });
        } else {
          if (game.state === 'round_over') closeFinalSeatsRejoinWindow(game);
          if (game.state === 'round_over' && eligibleRolePlayers(game).length <= 1 && !rejoinCandidates(game).length && !game.rejoinPaymentsPending) {
            game.state = 'finished';
            game.winnerPlayerId = eligibleRolePlayers(game)[0]?.playerId || game.roundWinnerPlayerId || null;
            game.rejoinCandidatePlayerIds = [];
            game.rejoinEndsAt = null;
            if (game.nextRoundTimer) clearTimeout(game.nextRoundTimer);
            game.nextRoundTimer = null;
          }
          const currentStillValid = game.players[game.turnIndex]?.playerId === previousTurnPlayerId
            && isRoundActive(game, game.players[game.turnIndex]);
          if (game.state === 'playing' && !currentStillValid) {
            const nextIndex = previousTurnPlayerId === playerId
              ? nextAfterDrop(game, game.turnIndex - 1)
              : nextPlayableIndex(game, game.turnIndex - 1);
            if (nextIndex >= 0) game.turnIndex = nextIndex;
          }
          broadcastGameState(code);
        }
      }
    }
  }

  if (room.players.length === 0) {
    delete rooms[code];
    delete games[code];
    return;
  }

  if (room.hostPlayerId === playerId) {
    const nextHost = room.players.find((p) => p.connected) || room.players[0];
    room.hostPlayerId = nextHost.playerId;
    room.host = nextHost.id;
    io.to(code).emit('host_changed', {
      code,
      newHost: nextHost.id,
      newHostPlayerId: nextHost.playerId,
    });
  }

  emitRoomUpdate(code);
}


function clearSeatingChoiceTimer(room) {
  if (room?.seatingChoiceTimer) clearTimeout(room.seatingChoiceTimer);
  if (room) room.seatingChoiceTimer = null;
}

function cancelPendingSeating(code, message = 'Seating draw cancelled.') {
  const room = rooms[code];
  if (!room) return;
  if(room.fundingConfirmed && !games[code])void refundRoomFunding(code,room);
  clearSeatingChoiceTimer(room);
  room.pendingSeatingOrder = null;
  room.seatChoiceRequiredPlayerId = null;
  room.highCardPlayerId = null;
  room.initialDealerPlayerId = null;
  for (const p of room.players) {
    p.rankOrder = null;
    p.seatIndex = null;
    p.seatingCard = null;
    p.hasCrown = false;
  }
  emitRoomUpdate(code);
  io.to(code).emit('game_error', { message });
}

async function refundRoomFunding(code,room) {
  if(room.refundPending)return;
  room.refundPending=true;room.fundingPending=true;
  try {
    const wallet=await loadPrizeWallet();
    await wallet.refundUnstartedPool(wallet.walletDb(),room.fundingMatchId);
    room.fundingMatchId=null;room.fundingConfirmed=false;
    io.to(code).emit('game_error',{message:'Starting sequence cancelled. Entry fees were refunded; expired monthly tokens remain expired.'});
  } catch(error) {io.to(code).emit('game_error',{message:`Entry refund pending: ${error.message}`});}
  finally {room.fundingPending=false;room.refundPending=false;}
}

function clearStartSequenceTimers(room) {
  for (const timer of room?.startSequenceTimers || []) clearTimeout(timer);
  if (room) room.startSequenceTimers = [];
}

function storeStartSequence(room, phase, payload = {}) {
  if (!room) return;
  room.startSequence = {
    phase,
    updatedAt: Date.now(),
    ...payload,
  };
}

function emitStartSequenceEvent(code, eventName, phase, payload = {}) {
  const room = rooms[code];
  if (!room) return;
  const body = { code, ...payload };
  storeStartSequence(room, phase, body);
  io.to(code).emit(eventName, body);
}

function makeInitialGame(currentRoom, players) {
  const initialDealerIndex = players.findIndex((p) => p.playerId === currentRoom.initialDealerPlayerId);
  return {
    players,
    matchId: currentRoom.fundingMatchId || `${Date.now()}-${Math.random().toString(36).slice(2)}`,
    originTableSize:normaliseTableSize(currentRoom.tableSize), originPlayerCount:players.length,
    splitRules:normalizeSplitRules(currentRoom.splitRules),
    splitRequestCount:0, splitRequestCountsByCount:{}, autoSplitShownKeys:new Set(), splitProposal:null, poolSettled:false, settlementPending:false, settlementError:null,
    entryFee: Math.max(0, Math.floor(Number(currentRoom.entryFee) || 0)),
    rejoinCountByPlayerId: {},
    rejoinedWaitingPlayerIds: new Set(),
    rejoinDeclinedPlayerIds: new Set(),
    confirmedRejoinsByPlayerId: {},
    rejoinPaymentsPending: 0,
    scoresByPlayerId: Object.fromEntries(players.map((player) => [player.playerId, 0])),
    roundPointsByPlayerId: {},
    lastRoundPointsByPlayerId: Object.fromEntries(players.map((player) => [player.playerId, 0])),
    droppedPlayerIds: new Set(),
    lastDiscardByPlayerId: {},
    discardHistoryByPlayerId: {},
    roundNumber: 0,
    dealerIndex: initialDealerIndex >= 0 ? initialDealerIndex : Math.max(0, players.length - 1),
    initialDealerIndex: initialDealerIndex >= 0 ? initialDealerIndex : Math.max(0, players.length - 1),
    highCardPlayerId: currentRoom.highCardPlayerId || players.find((p) => p.hasCrown)?.playerId || null,
    seatingDraw: seatingDrawPayload(players),
    dealerRotationPlayerIds: seatingDrawPayload(players)
      .sort((a, b) => (a.rankOrder ?? 99) - (b.rankOrder ?? 99))
      .map((player) => player.playerId),
    winnerPlayerId: null,
    actionSequence: 0,
    lastAction: null,
    roundHistory: [],
    roundWinnerPlayerId: null,
    declarationPlayerId: null,
    declarationSubmitted: false,
    scoreWindowStage: null,
    scoreWindowEndsAt: null,
    scoreWindowTimer: null,
    scoreWindowInterval: null,
    submittedScorePlayerIds: new Set(),
    declaredPlayerIds: new Set(),
    rejoinCandidatePlayerIds: [],
    rejoinEndsAt: null,
    splitConfirmedPlayerIds: new Set(),
    splitFinalized: false,
    splitResult: null,
    poolAmount: Math.max(0, Number(currentRoom.entryFee) || 0) * players.length,
  };
}

function initialDealOrder(game) {
  const active = game.players.filter(player => game.roundParticipantPlayerIds?.includes(player.playerId));
  const playersById = new Map(active.map(player => [player.playerId, player]));
  const ranked = dealerRotationOrder(game).filter(playerId => playersById.has(playerId));
  const start = Math.max(0, ranked.indexOf(game.firstTurnPlayerId));
  return [...ranked.slice(start), ...ranked.slice(0, start)].map(playerId => playersById.get(playerId));
}

function buildInitialDealPayload(code, game, playerId, common = {}) {
  const order = initialDealOrder(game);
  return {
    code,
    phase: 'initial_deal',
    roundNumber: game.roundNumber,
    serverNow: Date.now(),
    players: publicPlayers(game.players),
    seatingDraw: game.seatingDraw || [],
    highCardPlayerId: game.highCardPlayerId || null,
    dealerPlayerId: game.players[game.dealerIndex]?.playerId || null,
    crownPlayerId: game.crownPlayerId || null,
    distributorPlayerId: game.distributorPlayerId || null,
    eligiblePlayerIds: [...(game.eligiblePlayerIds || [])],
    roundParticipantPlayerIds: [...(game.roundParticipantPlayerIds || [])],
    dealOrderPlayerIds: order.map((player) => player.playerId),
    firstTurnPlayerId: game.firstTurnPlayerId,
    cardsPerPlayer: 13,
    cardFlightMs: INITIAL_DEAL_FLIGHT_MS,
    cardGapMs: order.length >= 5 ? 82 : INITIAL_DEAL_GAP_MS,
    deckSize: game.deck.length,
    openCard: game.discardPile[game.discardPile.length - 1] || null,
    wildJoker: game.wildJoker || null,
    hand: [...(game.handsByPlayerId[playerId] || [])],
    ...game.initialDealTiming,
    ...common,
  };
}

function sendInitialDealToPlayer(code, game, player, common = {}) {
  if (!player?.id || player.connected === false) return;
  io.to(player.id).emit('initialDealStarted', buildInitialDealPayload(code, game, player.playerId, common));
}

function restoreStartOrGameState(code, room, player, socket) {
  if (room?.startSequence && room.startSequence.phase !== 'complete') {
    socket.emit('startSequenceState', { ...room.startSequence, code });
  }

  const game = games[code];
  const gamePlayer = findGamePlayer(game, player?.playerId, socket.id);
  if (!gamePlayer) return { inGame: false, state: null };

  gamePlayer.id = socket.id;
  gamePlayer.connected = true;
  if (game?.state === 'initial_deal') {
    const startedAt = game.initialDealStartedAt || Date.now();
    const endsAt = game.initialDealEndsAt || Date.now();
    sendInitialDealToPlayer(code, game, gamePlayer, {
      startedAt,
      endsAt,
      dealDurationMs: Math.max(0, endsAt - startedAt),
      resume: true,
    });
  } else {
    sendGameStateToPlayer(code, gamePlayer);
    sendLatestRoundResult(code, gamePlayer);
  }
  return { inGame: true, state: game?.state || null };
}

function scheduleGameStart(code) {
  const room = rooms[code];
  if (!room || games[code] || room.gameStartScheduled) return false;
  const connectedPlayers = room.players.filter((p) => p.connected !== false);
  const requiredPlayers = normaliseMinPlayers(room.minPlayers, room.tableSize);
  if (connectedPlayers.length < requiredPlayers) {
    cancelPendingSeating(code, `Need at least ${requiredPlayers} connected real players to start.`);
    return false;
  }

  const rankedPlayers = (room.pendingSeatingOrder || [])
    .filter((ranked) => connectedPlayers.some((player) => player.playerId === ranked.playerId))
    .sort((a, b) => (a.rankOrder ?? 99) - (b.rankOrder ?? 99));
  if (rankedPlayers.length !== connectedPlayers.length) return false;

  clearSeatingChoiceTimer(room);
  clearStartSequenceTimers(room);
  room.gameStartScheduled = true;
  room.startSequenceTimers = [];

  const participantIds = rankedPlayers.map((player) => player.playerId);
  const preSeatPlayers = connectedPlayers.map((player) => ({
    ...player,
    seatIndex: null,
    rankOrder: null,
    seatingCard: null,
    hasCrown: false,
  }));
  const fullSeatingDraw = seatingDrawPayload(rankedPlayers).map((pick) => ({ ...pick, seatIndex: null }));
  const backOnlyDraw = fullSeatingDraw.map((pick) => ({
    playerId: pick.playerId,
    name: pick.name,
    rankOrder: null,
    seatIndex: null,
    card: null,
    hasCrown: false,
  }));

  const countdownStartedAt = Date.now();
  const countdownEndsAt = countdownStartedAt + START_COUNTDOWN_SECONDS * 1000;
  const countdownPayload = {
    players: publicPlayers(preSeatPlayers),
    countdown: START_COUNTDOWN_SECONDS,
    countdownStartedAt,
    countdownEndsAt,
  };
  storeStartSequence(room, 'countdown', { code, ...countdownPayload });
  io.to(code).emit('gameStarting', { code, ...countdownPayload });
  // Legacy event retained so older APKs still show their existing countdown.
  io.to(code).emit('game_starting', { code, ...countdownPayload });

  const addTimer = (delayMs, fn) => {
    const timer = setTimeout(() => {
      const currentRoom = rooms[code];
      if (!currentRoom || !currentRoom.gameStartScheduled) return;
      fn(currentRoom);
    }, delayMs);
    room.startSequenceTimers.push(timer);
  };

  const playerCount = rankedPlayers.length;
  const tossFlightWindow = Math.max(START_TOSS_FLIGHT_MS, (playerCount - 1) * START_TOSS_GAP_MS + START_TOSS_FLIGHT_MS);
  const tossAt = START_COUNTDOWN_SECONDS * 1000;
  const revealAt = tossAt + tossFlightWindow + 260;
  // Keep every face-up toss card visible long enough for all clients to read
  // the complete table before the authoritative high-card result is shown.
  const highestAt = revealAt + START_FLIP_MS + START_REVEAL_HOLD_MS;
  const seatAt = highestAt + START_HIGHEST_HOLD_MS + START_CROWN_MS;
  const dealerAt = seatAt + 430;
  const clearAt = dealerAt + START_DEALER_MS + 720;
  const dealAt = clearAt + START_CLEAR_MS + 120;

  addTimer(tossAt, () => {
    emitStartSequenceEvent(code, 'tossCardsGenerated', 'toss_flying', {
      players: publicPlayers(preSeatPlayers),
      seatingDraw: backOnlyDraw,
      cardFlightMs: START_TOSS_FLIGHT_MS,
      cardGapMs: START_TOSS_GAP_MS,
      startedAt: Date.now(),
    });
  });

  addTimer(revealAt, () => {
    emitStartSequenceEvent(code, 'tossCardsRevealed', 'revealed', {
      players: publicPlayers(preSeatPlayers),
      seatingDraw: fullSeatingDraw,
      flipMs: START_FLIP_MS,
      startedAt: Date.now(),
    });
  });

  addTimer(highestAt, () => {
    const high = fullSeatingDraw.find((pick) => pick.playerId === room.highCardPlayerId) || fullSeatingDraw[0] || null;
    emitStartSequenceEvent(code, 'highestCardPlayer', 'highest', {
      players: publicPlayers(preSeatPlayers),
      seatingDraw: fullSeatingDraw,
      highCardPlayerId: room.highCardPlayerId,
      playerId: room.highCardPlayerId,
      card: high?.card || null,
      highlightMs: START_HIGHEST_HOLD_MS,
      crownTravelMs: START_CROWN_MS,
      startedAt: Date.now(),
    });
  });

  addTimer(seatAt, (currentRoom) => {
    finalizeAutomaticSeating(currentRoom);
    const seatedDraw = seatingDrawPayload(currentRoom.players);
    emitStartSequenceEvent(code, 'seatOrder', 'seat_order', {
      players: publicPlayers(currentRoom.players),
      seatingDraw: seatedDraw,
      highCardPlayerId: currentRoom.highCardPlayerId,
      seatOrderPlayerIds: currentRoom.players.map((player) => player.playerId),
      startedAt: Date.now(),
    });
    emitRoomUpdate(code);
  });

  addTimer(dealerAt, (currentRoom) => {
    const seatedDraw = seatingDrawPayload(currentRoom.players);
    const dealerPick = seatedDraw.find((pick) => pick.playerId === currentRoom.initialDealerPlayerId) || seatedDraw[0] || null;
    emitStartSequenceEvent(code, 'dealerPlayerId', 'dealer', {
      players: publicPlayers(currentRoom.players),
      seatingDraw: seatedDraw,
      highCardPlayerId: currentRoom.highCardPlayerId,
      dealerPlayerId: currentRoom.initialDealerPlayerId,
      playerId: currentRoom.initialDealerPlayerId,
      card: dealerPick?.card || null,
      dealerTravelMs: START_DEALER_MS,
      startedAt: Date.now(),
    });
  });

  addTimer(clearAt, (currentRoom) => {
    emitStartSequenceEvent(code, 'selectionCardsCleared', 'cleanup', {
      players: publicPlayers(currentRoom.players),
      seatingDraw: seatingDrawPayload(currentRoom.players),
      highCardPlayerId: currentRoom.highCardPlayerId,
      dealerPlayerId: currentRoom.initialDealerPlayerId,
      clearMs: START_CLEAR_MS,
      startedAt: Date.now(),
    });
  });

  addTimer(dealAt, (currentRoom) => {
    if (games[code]) return;
    const liveById = new Map(currentRoom.players.map((player) => [player.playerId, player]));
    const missingParticipant = participantIds.some((playerId) => liveById.get(playerId)?.connected === false || !liveById.has(playerId));
    if (missingParticipant) {
      currentRoom.gameStartScheduled = false;
      cancelPendingSeating(code, 'A player disconnected before the initial deal. Reconnect and start again.');
      return;
    }

    const players = currentRoom.players
      .filter((p) => participantIds.includes(p.playerId) && p.connected !== false)
      .sort((a, b) => (a.seatIndex ?? 99) - (b.seatIndex ?? 99))
      .map((p) => ({ ...p }));
    if (players.length < requiredPlayers) {
      currentRoom.gameStartScheduled = false;
      cancelPendingSeating(code, 'Too many players disconnected before the game started.');
      return;
    }

    const game = makeInitialGame(currentRoom, players);
    games[code] = game;
    dealRound(game);
    // dealRound creates the real hands/decks, but gameplay remains locked until
    // every visual card-flight has completed on all clients.
    game.state = 'initial_deal';
    const order = initialDealOrder(game);
    const cardGapMs = order.length >= 5 ? 82 : INITIAL_DEAL_GAP_MS;
    const totalCards = order.length * 13;
    const startedAt = Date.now();
    const dealCardsDurationMs = Math.max(
      INITIAL_DEAL_FLIGHT_MS,
      Math.max(0, totalCards - 1) * cardGapMs + INITIAL_DEAL_FLIGHT_MS + 160,
    );
    // Match the reference table flow: settle the closed deck, open card and joker
    // first, then begin the visible 13-card round-robin deal. Gameplay stays locked
    // until that complete visual sequence is over.
    const dealDurationMs = INITIAL_DECK_SETUP_MS + dealCardsDurationMs;
    const endsAt = startedAt + dealDurationMs;
    game.initialDealStartedAt = startedAt;
    game.initialDealEndsAt = endsAt;
    const common = {
      startedAt, endsAt, dealDurationMs, dealCardsDurationMs,
      deckSetupMs: INITIAL_DECK_SETUP_MS,
      dealStartDelayMs: INITIAL_DECK_SETUP_MS,
    };
    game.initialDealTiming = common;
    const finalSeatingDraw = seatingDrawPayload(game.players);

    storeStartSequence(currentRoom, 'initial_deal', {
      code,
      players: publicPlayers(game.players),
      seatingDraw: finalSeatingDraw,
      highCardPlayerId: game.highCardPlayerId || null,
      dealerPlayerId: game.players[game.dealerIndex]?.playerId || null,
      dealOrderPlayerIds: order.map((player) => player.playerId),
      cardFlightMs: INITIAL_DEAL_FLIGHT_MS,
      cardGapMs,
      deckSize: game.deck.length,
      openCard: game.discardPile[game.discardPile.length - 1] || null,
      wildJoker: game.wildJoker || null,
      dealCardsDurationMs,
      deckSetupMs: INITIAL_DECK_SETUP_MS,
      dealStartDelayMs: INITIAL_DECK_SETUP_MS,
      startedAt,
      endsAt,
    });
    for (const player of game.players) sendInitialDealToPlayer(code, game, player, common);

    const finishTimer = setTimeout(() => {
      const finalRoom = rooms[code];
      const finalGame = games[code];
      if (!finalRoom || !finalGame || finalGame.state !== 'initial_deal') return;
      finalGame.state = 'playing';
      finalRoom.gameStartScheduled = false;
      storeStartSequence(finalRoom, 'complete', {
        code,
        completedAt: Date.now(),
        highCardPlayerId: finalGame.highCardPlayerId || null,
        dealerPlayerId: finalGame.players[finalGame.dealerIndex]?.playerId || null,
        players: publicPlayers(finalGame.players),
        seatingDraw: finalGame.seatingDraw || [],
      });
      io.to(code).emit('initialDealCompleted', {
        code,
        completedAt: Date.now(),
        dealerPlayerId: finalGame.players[finalGame.dealerIndex]?.playerId || null,
      });
      io.to(code).emit('turnStarted', {
        code,
        playerId: finalGame.players[finalGame.turnIndex]?.playerId || null,
        turnIndex: finalGame.turnIndex,
        startedAt: Date.now(),
        mainSeconds: TURN_MAIN_SECONDS,
        extraSeconds: TURN_EXTRA_SECONDS,
        totalSeconds: TURN_MAIN_SECONDS + TURN_EXTRA_SECONDS,
      });
      broadcastGameState(code);
    }, dealDurationMs);
    currentRoom.startSequenceTimers.push(finishTimer);
  });

  return true;
}

app.get('/', (req, res) => {
res.json({ ok: true, service: 'Star Rummy multiplayer', version: '1.7.72', finalPairSplitRevision:1, finalSeatsRejoinRevision:1, practiceScoringRevision:4, walletCredentialsConfigured:walletConfigurationStatus().configured, playBillingConfigured: billingConfigured(), playScoreLimit: 101, rejoinLockScore: 80, maxRejoins: 1, autoDropMissedTurns: autoDropThreshold(), rooms: Object.keys(rooms).length });
});

function scorePracticeSession(payload, now) {
  const { sessionId, roundNumber, players } = payload || {};
  if (typeof sessionId !== "string" || !/^practice-[0-9a-f]{48}$/.test(sessionId)
    || !Number.isSafeInteger(roundNumber) || roundNumber < 1 || roundNumber > 1024) throw new TypeError("Invalid practice session");
  let session = practiceScoreSessions.get(sessionId);
  if (session && now - session.lastSeen > PRACTICE_SCORE_TTL_MS) { practiceScoreSessions.delete(sessionId); session = null; }
  if (session?.rounds.has(roundNumber)) { session.lastSeen = now; return session.rounds.get(roundNumber); }
  if (!Array.isArray(players) || roundNumber !== (session?.rounds.size || 0) + 1) throw new TypeError("Invalid practice score order");
  let rejoinUsed = session?.rejoinUsed || false;
  if (!session) {
    if (players.some(p => p?.previousScore !== 0)) throw new TypeError("New practice totals must start at zero");
  } else {
    const previous = session.rounds.get(roundNumber - 1).players;
    if (players.length !== previous.length) throw new TypeError("Practice seats changed");
    const active = previous.filter(p => !p.eliminated);
    const high = active.length ? Math.max(...active.map(p=>p.totalScore)) : 101;
    for (const p of players) {
      const before = previous.find(row => row.playerId === p?.playerId);
      if (!before) throw new TypeError("Unknown practice seat");
      if (before.totalScore !== p.previousScore) {
        if (p.playerId !== "you" || rejoinUsed || !before.eliminated || high >= REJOIN_LOCK_SCORE
          || p.previousScore !== high + 1) throw new TypeError("Practice total does not match last round");
        rejoinUsed = true;
      }
    }
  }
  const result = {ok:true, roundNumber, players:scorePracticeRound(payload)};
  if (!session) {
    for (const [key,value] of practiceScoreSessions) {
      if (now - value.lastSeen > PRACTICE_SCORE_TTL_MS) practiceScoreSessions.delete(key);
    }
    if (practiceScoreSessions.size >= MAX_PRACTICE_SCORE_SESSIONS) throw new TypeError("Practice score service full");
    session = { rounds:new Map(), lastSeen:now, rejoinUsed:false };
    practiceScoreSessions.set(sessionId, session);
  }
  session.lastSeen = now;
  session.rejoinUsed = rejoinUsed;
  session.rounds.set(roundNumber, result);
  return result;
}

io.on('connection', (socket) => {
  console.log(`[connect] socket.id=${socket.id}`);
  socket.on('score_practice_round', (payload, ack) => {
    // Bounded computation on an isolated practice snapshot; no account or wallet writes.
    const now = Date.now();
    if (!socket.practiceScoreAt || now - socket.practiceScoreAt > 10000) { socket.practiceScoreAt = now; socket.practiceScoreCount = 0; }
    if (++socket.practiceScoreCount > 5) { ack?.({ok:false,message:'Please wait a few seconds and retry scoring.'}); return; }
    try { ack?.(scorePracticeSession(payload, now)); }
    catch { ack?.({ok:false,message:'The server could not validate this practice round.'}); }
  });
  socket.on('play_billing_status', (_payload, ack) => ack?.({ok:true,enabled:billingConfigured()}));
  socket.on('verify_play_purchase', async (payload = {}, ack) => {
    if (!billingConfigured()) { ack?.({ok:false,message:'Google Play purchases are not configured on the server.'}); return; }
    if (Date.now() - (socket.playPurchaseWindow || 0) > 60000) { socket.playPurchaseWindow = Date.now(); socket.playPurchaseCount = 0; }
    if (socket.playPurchaseBusy || (socket.playPurchaseCount || 0) >= 10) { ack?.({ok:false,message:'Purchase verification is already in progress or too many attempts were made. Retry shortly.'}); return; }
    socket.playPurchaseCount = (socket.playPurchaseCount || 0) + 1;
    socket.playPurchaseBusy = true;
    try {
      const identity = await loadRejoinWallet();
      const uid = await identity.verifyWalletIdentity(payload.idToken);
      const wallet = await import('./server/prizeWallet.js');
      const result = await verifyAndCreditPlayPurchase(wallet.walletDb(), {uid, productId:payload.productId, token:payload.token});
      ack?.({ok:true,tokens:result.tokens,alreadyCredited:!!result.alreadyCredited,consumptionPending:result.consumptionPending});
    } catch {
      // Never expose a Google API error URL: it can contain a purchase token.
      ack?.({ok:false,message:'Purchase verification could not finish. Check your connection and use Restore purchases, or contact support. Do not purchase the same pack again yet.'});
    } finally { socket.playPurchaseBusy = false; }
  });

  socket.on('register_room', withRoomBalance(socket, 'create', (payload = {}, ack) => {
    const code = normaliseCode(payload.code);
    const playerId = String(payload.playerId || '').trim();
    const playerName = String(payload.playerName || 'Host').trim().slice(0, 40) || 'Host';
    const entryFee = Math.max(0, Math.floor(Number(payload.entryFee) || 0));
    if(!Number.isSafeInteger(entryFee)){ack?.({ok:false,message:'Invalid token entry fee.'});return;}
    const tableSize = normaliseTableSize(payload.tableSize);
    const minPlayers = normaliseMinPlayers(payload.minPlayers, tableSize);

    if (!isValidRoomCode(code) || !playerId) {
      const response = { ok: false, message: 'A 4-digit numeric room code and player identity are required.' };
      socket.emit('room_error', response);
      ack?.(response);
      return;
    }

    const existing = rooms[code];
    if (existing) {
      if (existing.hostPlayerId !== playerId) {
        const response = { ok: false, message: 'That room code is already in use. Please create a new room.' };
        socket.emit('room_error', response);
        ack?.(response);
        return;
      }

      let hostPlayer = existing.players.find((p) => p.playerId === playerId);
      if (!hostPlayer) {
        hostPlayer = { id: socket.id, playerId, name: playerName, connected: true, walletUid: socket.walletUid || null };
        existing.players.unshift(hostPlayer);
      }
      hostPlayer.name = playerName;
      if (Object.hasOwn(payload, 'avatar')) hostPlayer.avatar = roomAvatar(payload.avatar);
      bindPlayerSocket(code, hostPlayer, socket);
      existing.host = socket.id;
      if (!games[code] && !existing.gameStartScheduled) { existing.tableSize = tableSize; existing.minPlayers = minPlayers; }
      socket.emit('room_registered', { code, resumed: true });
      emitRoomUpdate(code);
      restoreStartOrGameState(code, existing, hostPlayer, socket);
      const response = { ok: true, code, resumed: true, hostPlayerId: existing.hostPlayerId || null, entryFee: existing.entryFee || 0, tableSize: existing.tableSize, minPlayers: normaliseMinPlayers(existing.minPlayers, existing.tableSize), players: publicPlayers(existing.players) };
      ack?.(response);
      return;
    }

    rooms[code] = {
      host: socket.id,
      hostPlayerId: playerId,
      entryFee,
      tableSize,
      minPlayers,
      players: [{ id: socket.id, playerId, name: playerName, connected: true, avatar: roomAvatar(payload.avatar), walletUid: socket.walletUid || null }],
    };
    socket.join(code);
    socket.emit('room_registered', { code, resumed: false });
    emitRoomUpdate(code);
    ack?.({ ok: true, code, resumed: false, hostPlayerId: rooms[code].hostPlayerId || null, entryFee: rooms[code].entryFee || 0, tableSize, minPlayers, players: publicPlayers(rooms[code].players) });
  }));

  socket.on('validate_room', (payload = {}, ack) => {
    const code = normaliseCode(payload.code);
    const room = isValidRoomCode(code) ? rooms[code] : null;
    const roomTableSize = normaliseTableSize(room?.tableSize);
    const valid = isValidRoomCode(code) && !!room && !games[code] && !room.gameStartScheduled && room.players.length < roomTableSize;
    const response = { code, valid, entryFee: room?.entryFee || 0, tableSize: roomTableSize, minPlayers: normaliseMinPlayers(room?.minPlayers, roomTableSize), playerCount: room?.players?.length || 0 };
    socket.emit('room_validated', response);
    ack?.({ ok: true, ...response });
  });

  socket.on('join_room', withRoomBalance(socket, 'join', (payload = {}, ack) => {
    const code = normaliseCode(payload.code);
    const playerId = String(payload.playerId || '').trim();
    const playerName = String(payload.playerName || 'Player').trim().slice(0, 40) || 'Player';
    const room = rooms[code];

    if (!isValidRoomCode(code) || !playerId) {
      const response = { ok: false, message: 'Enter a valid 4-digit numeric room code.' };
      socket.emit('room_error', response);
      ack?.(response);
      return;
    }
    if (!room) {
      const response = { ok: false, message: 'Room not found. Ask the host to create the room first.' };
      socket.emit('room_error', response);
      ack?.(response);
      return;
    }

    let player = room.players.find((p) => p.playerId === playerId);
    if (player && (player.hasLeft || player.isActive === false)) {
      const response = { ok: false, message: 'This seat has left the match.' };
      socket.emit('room_error', response);
      ack?.(response);
      return;
    }
    if (room.gameStartScheduled && !player) {
      const response = { ok: false, message: 'This game is starting. New seats are locked until the session is restarted.' };
      socket.emit('room_error', response);
      ack?.(response);
      return;
    }
    if (games[code] && !player) {
      const response = { ok: false, message: 'This game has already started.' };
      socket.emit('room_error', response);
      ack?.(response);
      return;
    }
    if (!player && room.players.length >= normaliseTableSize(room.tableSize)) {
      const response = { ok: false, message: 'Room is full.' };
      socket.emit('room_error', response);
      ack?.(response);
      return;
    }

    if (!player) {
      player = { id: socket.id, playerId, name: playerName, connected: true, walletUid: socket.walletUid || null };
      room.players.push(player);
    } else {
      player.name = playerName;
    }

    if (Object.hasOwn(payload, 'avatar')) player.avatar = roomAvatar(payload.avatar);
    bindPlayerSocket(code, player, socket);
    emitRoomUpdate(code);
    socket.emit('room_joined', { code });

    restoreStartOrGameState(code, room, player, socket);

    ack?.({ ok: true, code, hostPlayerId: room.hostPlayerId || null, entryFee: room.entryFee || 0, tableSize: normaliseTableSize(room.tableSize), minPlayers: normaliseMinPlayers(room.minPlayers, room.tableSize), players: publicPlayers(room.players), resumed: !!games[code] });
  }));

  socket.on('leave_room', (payload = {}, ack) => {
    const code = normaliseCode(payload.code);
    const playerId = String(payload.playerId || '').trim();
    const room = rooms[code];
    const player = room?.players.find((p) => p.playerId === playerId);

    if (!room || !player) {
      ack?.({ ok: true, code, alreadyLeft: true });
      return;
    }
    if(player.id!==socket.id){ack?.({ok:false,message:'This seat belongs to another connection.'});return;}
    if(room.fundingConfirmed && !games[code])void refundRoomFunding(code,room);

    clearDisconnectTimer(code, playerId);
    stopActiveGameForExit(code, playerId, player.name, 'player_left');
    player.hasLeft = true;
    player.isActive = false;
    player.connected = false;
    const gamePlayer = games[code]?.players.find((p) => p.playerId === playerId);
    if (gamePlayer) gamePlayer.connected = false;
    socket.leave(code);
    io.to(code).emit('player_left', { code, playerId, name: player.name });
    removePlayerAfterGrace(code, playerId);
    ack?.({ ok: true, code });
  });

  socket.on('rejoin_room', withWalletIdentity(socket, (payload = {}, ack) => {
    const code = normaliseCode(payload.code);
    const playerId = String(payload.playerId || '').trim();
    const room = rooms[code];
    const player = room?.players.find((p) => p.playerId === playerId);

    if (!room || !player || player.hasLeft || player.isActive === false) {
      ack?.({ ok: false, message: 'Room is no longer available.' });
      return;
    }

    bindPlayerSocket(code, player, socket);
    if (room.hostPlayerId === playerId) room.host = socket.id;
    emitRoomUpdate(code);

    const restored = restoreStartOrGameState(code, room, player, socket);

    socket.emit('room_rejoined', { code });
    ack?.({ ok: true, code, inGame: restored.inGame, startPhase: room.startSequence?.phase || null });
  }));

  socket.on('update_room_avatar', withWalletIdentity(socket, (payload = {}, ack) => {
    const code = normaliseCode(payload.code);
    const room = rooms[code];
    const player = room?.players.find(p => p.playerId === payload.playerId && p.id === socket.id && p.walletUid && p.walletUid === socket.walletUid && !p.hasLeft);
    if (!player) { ack?.({ok:false,message:'No active room seat.'}); return; }
    const avatar = roomAvatar(payload.avatar);
    if (!avatar) { ack?.({ok:false,message:'Choose a supported avatar.'}); return; }
    player.avatar = avatar;
    const game = games[code];
    const current = game?.players.find(p => p.playerId === player.playerId);
    if (current) current.avatar = avatar;
    emitRoomUpdate(code);
    if (game) for (const viewer of game.players) sendGameStateToPlayer(code, viewer);
    ack?.({ok:true});
  }));

  socket.on('request_game_state', (payload = {}, ack) => {
    const code = normaliseCode(payload.code);
    const playerId = String(payload.playerId || '').trim();
    const game = games[code];
    if (!game) {
      ack?.({ ok: false, message: 'Game not found.' });
      return;
    }

    const player = findGamePlayer(game, playerId, socket.id);
    if (!player || player.hasLeft || player.isActive === false) {
      ack?.({ ok: false, message: 'Player is not part of this game.' });
      return;
    }

    player.id = socket.id;
    player.connected = true;
    socket.join(code);

    const roomPlayer = rooms[code]?.players.find((p) => p.playerId === player.playerId);
    if (roomPlayer) bindPlayerSocket(code, roomPlayer, socket);

    if (game.state === 'initial_deal') {
      socket.emit('startSequenceState', { ...(rooms[code]?.startSequence || {}), code });
      sendInitialDealToPlayer(code, game, player, {
        startedAt: game.initialDealStartedAt || Date.now(),
        endsAt: game.initialDealEndsAt || Date.now(),
        dealDurationMs: Math.max(0, (game.initialDealEndsAt || Date.now()) - (game.initialDealStartedAt || Date.now())),
        resume: true,
      });
    } else {
      sendGameStateToPlayer(code, player);
      sendLatestRoundResult(code, player);
    }
    ack?.({ ok: true, state: game.state });
  });

  socket.on('start_game', async (payload = {}, ack) => {
    const code = normaliseCode(payload.code);
    const playerId = String(payload.playerId || '').trim();
    const room = rooms[code];

    if (!room) {
      const response = { ok: false, message: 'Room not found.' };
      socket.emit('game_error', response);
      ack?.(response);
      return;
    }

    const hostPlayer = room.players.find((p) => p.playerId === playerId);
    if (!playerId || playerId !== room.hostPlayerId || hostPlayer?.id !== socket.id) {
      const response = { ok: false, message: 'Only the host can start the game.' };
      socket.emit('game_error', response);
      ack?.(response);
      return;
    }

    const connectedPlayers = room.players.filter((p) => p.connected !== false);
    const maxSeats = normaliseTableSize(room.tableSize);
    const requiredPlayers = normaliseMinPlayers(room.minPlayers, maxSeats);
    if (connectedPlayers.length < requiredPlayers) {
      const response = { ok: false, message: `Need at least ${requiredPlayers} connected real players to start. (${connectedPlayers.length}/${maxSeats} seated)` };
      socket.emit('game_error', response);
      ack?.(response);
      return;
    }

    if (games[code]) {
      ack?.({ ok: true, code, alreadyStarted: true });
      broadcastGameState(code);
      return;
    }

    if (room.gameStartScheduled || room.fundingPending) {
      ack?.({ ok: true, code, alreadyStarting: true, countdown: START_COUNTDOWN_SECONDS });
      return;
    }

    room.fundingPending=true;
    try {
      if (room.entryFee>0) {
        const wallet=await loadPrizeWallet();
        room.splitRules=await wallet.loadPrizeRules();
        if (room.entryFee>0) {
          room.fundingMatchId ||= `${Date.now()}-${Math.random().toString(36).slice(2)}`;
          await wallet.fundPool(wallet.walletDb(),{matchId:room.fundingMatchId,members:connectedPlayers.map(p=>({uid:p.walletUid,playerId:p.playerId})),
            fee:Math.floor(room.entryFee),rules:room.splitRules,assertEligible:()=>{
              if(rooms[code]!==room || connectedPlayers.some(p=>!p.connected || !room.players.includes(p))) throw new Error('Players changed before pool funding. No entry fees were charged.');
            }});
          room.fundingConfirmed=true;
          if(rooms[code]!==room || connectedPlayers.some(p=>!p.connected || !room.players.includes(p))){await refundRoomFunding(code,room);throw new Error('Starting players changed; funded entry fees were refunded.');}
        }
      } else room.splitRules=normalizeSplitRules();
    } catch(error) {
      room.fundingPending=false;
      ack?.(roomFundingFailure(error));
      return;
    }
    room.fundingPending=false;

    // Create the complete server-authoritative selection result once. Nothing
    // is broadcast yet: clients first see the locked 3 → 2 → 1 countdown.
    // Multiplayer rooms contain real players only; bots are never injected into multiplayer.
    const rankedPlayers = createSeatingDraw(connectedPlayers);
    room.pendingSeatingOrder = rankedPlayers;
    room.highCardPlayerId = rankedPlayers[0]?.playerId || null;
    room.initialDealerPlayerId = rankedPlayers.at(-1)?.playerId || null;
    room.seatChoiceRequiredPlayerId = null;
    clearSeatingChoiceTimer(room);

    const scheduled = scheduleGameStart(code);
    if (!scheduled) {
      const response = { ok: false, message: 'Could not schedule the synchronized game start.' };
      socket.emit('game_error', response);
      ack?.(response);
      return;
    }

    ack?.({ ok: true, code, countdown: START_COUNTDOWN_SECONDS });
  });

  socket.on('draw_card', (payload = {}, ack) => {
    const code = normaliseCode(payload.code);
    const playerId = String(payload.playerId || '').trim();
    const fromDiscard = !!payload.fromDiscard;
    const game = games[code];

    if (!game) {
      const response = { ok: false, message: 'Game not found.' };
      socket.emit('game_error', response);
      ack?.(response);
      return;
    }
    if (!acceptsTurnMoves(game)) {
      const response = { ok: false, message: 'This round is not accepting moves.' };
      socket.emit('game_error', response);
      ack?.(response);
      return;
    }

    const actor = findGamePlayer(game, playerId, socket.id);
    const currentPlayer = game.players[game.turnIndex];
    if (!actor || !currentPlayer || actor.playerId !== currentPlayer.playerId || !isRoundActive(game, actor)) {
      const response = { ok: false, message: 'Not your turn.' };
      socket.emit('game_error', response);
      ack?.(response);
      return;
    }

    const turnResponse = validateDropTurnRequest(code, game, payload);
    if (turnResponse) { ack?.(turnResponse); return; }
    actor.id = socket.id;
    actor.connected = true;
    const hand = game.handsByPlayerId[actor.playerId] || [];
    if (hand.length !== 13) {
      const response = { ok: false, message: 'You must discard before drawing again.' };
      socket.emit('game_error', response);
      ack?.(response);
      return;
    }

    let card;
    if (fromDiscard) {
      if (game.discardPile.length === 0) {
        const response = { ok: false, message: 'Discard pile is empty.' };
        socket.emit('game_error', response);
        ack?.(response);
        return;
      }
      const openCard = game.discardPile[game.discardPile.length - 1];
      if (game.lockedJokerIds?.has(String(openCard.id)) || ruleIsJokerCard(openCard, game.wildJoker) && !canTakeInitialOpenJoker(game, actor.playerId)) {
        const response = { ok: false, message: 'Joker cannot be picked from the open deck. Draw from the closed deck.' };
        socket.emit('game_error', response);
        ack?.(response);
        return;
      }
      card = game.discardPile.pop();
    } else {
      const drawn = takeClosedPileCard(game.deck, game.discardPile, shuffle);
      if (!drawn) {
        const response = { ok: false, message: 'No cards left to draw.' };
        socket.emit('game_error', response);
        ack?.(response);
        return;
      }
      card = drawn.card;
      game.deck = drawn.deck;
      game.discardPile = drawn.discardPile;
    }

    if (!card) {
      const response = { ok: false, message: 'No cards left.' };
      socket.emit('game_error', response);
      ack?.(response);
      return;
    }

    hand.push(card);
    game.initialOpenJokerAvailable = false;
    game.drawnPlayerIds.add(actor.playerId);
    game.handsByPlayerId[actor.playerId] = hand;
    recordGameAction(game, {
      type: 'draw',
      playerId: actor.playerId,
      source: fromDiscard ? 'discard' : 'closed',
    });
    broadcastGameState(code);
    ack?.({ ok: true, cardId: card.id });
  });

  socket.on('discard_card', (payload = {}, ack) => {
    const code = normaliseCode(payload.code);
    const playerId = String(payload.playerId || '').trim();
    const cardId = payload.cardId;
    const game = games[code];

    if (!game) {
      const response = { ok: false, message: 'Game not found.' };
      socket.emit('game_error', response);
      ack?.(response);
      return;
    }
    if (!acceptsTurnMoves(game)) {
      const response = { ok: false, message: 'This round is not accepting moves.' };
      socket.emit('game_error', response);
      ack?.(response);
      return;
    }

    const actor = findGamePlayer(game, playerId, socket.id);
    const currentPlayer = game.players[game.turnIndex];
    if (!actor || !currentPlayer || actor.playerId !== currentPlayer.playerId || !isRoundActive(game, actor)) {
      const response = { ok: false, message: 'Not your turn.' };
      socket.emit('game_error', response);
      ack?.(response);
      return;
    }

    const turnResponse = validateDropTurnRequest(code, game, payload);
    if (turnResponse) { ack?.(turnResponse); return; }
    actor.id = socket.id;
    actor.connected = true;
    const hand = game.handsByPlayerId[actor.playerId] || [];
    if (hand.length !== 14) {
      const response = { ok: false, message: 'Draw a card before discarding.' };
      socket.emit('game_error', response);
      ack?.(response);
      return;
    }

    const cardIndex = hand.findIndex((c) => c.id === cardId);
    if (cardIndex === -1) {
      const response = { ok: false, message: 'Card not in hand.' };
      socket.emit('game_error', response);
      ack?.(response);
      return;
    }

    const [card] = hand.splice(cardIndex, 1);
    game.discardPile.push(card);
    recordPlayerDiscard(game, actor.playerId, card);
    recordGameAction(game, {
      type: 'discard',
      playerId: actor.playerId,
      card,
    });
    const nextTurnIndex = nextPlayableIndex(game, game.turnIndex);
    if (nextTurnIndex < 0) {
      const response = { ok: false, message: 'No active player is available for the next turn.' };
      socket.emit('game_error', response);
      ack?.(response);
      return;
    }
    // A completed manual turn breaks a consecutive-miss streak. The draw
    // half of an automatic turn does not start a fresh timer or count twice.
    if (!game.dropTurnClock?.missed) {
      game.missedTurnsByPlayerId ||= {};
      game.missedTurnsByPlayerId[actor.playerId] = 0;
    }
    clearDropTurnClock(game);
    game.turnIndex = nextTurnIndex;
    broadcastGameState(code);
    ack?.({ ok: true, nextTurnPlayerId: game.players[game.turnIndex]?.playerId || null });
  });

  socket.on('drop_game', (payload = {}, ack) => {
    const code = normaliseCode(payload.code);
    const playerId = String(payload.playerId || '').trim();
    const game = games[code];

    const actor = findGamePlayer(game, playerId, socket.id);
    const priorDrop = actor && payload.roundNumber != null && game.scoreActionReceipts?.get(JSON.stringify([Number(payload.roundNumber), actor.playerId, "drop"]));
    if (priorDrop) { ack?.(priorDrop); return; }
    if (!game || game.state !== 'playing') {
      const response = { ok: false, message: 'No active round was found.' };
      socket.emit('game_error', response);
      ack?.(response);
      return;
    }

    const currentPlayer = game.players[game.turnIndex];
    if (!actor || !currentPlayer || actor.playerId !== currentPlayer.playerId || !isRoundActive(game, actor)) {
      const response = { ok: false, message: 'You can only drop on your turn.' };
      socket.emit('game_error', response);
      ack?.(response);
      return;
    }

    // New clients bind confirmation to the displayed round/turn. Older
    // clients may omit metadata, but can never choose the penalty themselves.
    const turnResponse = validateDropTurnRequest(code, game, payload);
    if (turnResponse) { ack?.(turnResponse); return; }
    ack?.(scoreAction(game, actor, payload, 'drop', () => applyRoundDrop(code, game, actor)));
  });

  const handleBeginDeclaration = (payload = {}, ack) => {

    const code = normaliseCode(payload.code);
    const playerId = String(payload.playerId || '').trim();
    const cardId = String(payload.cardId || '').trim();
    const game = games[code];
    const actor = findGamePlayer(game, playerId, socket.id);
    const response = scoreAction(game, actor, payload, payload.firstCard === true ? 'opening_show' : 'begin', () => beginDeclarationWindow(code, actor, cardId, payload.firstCard === true));
    if (!response.ok) socket.emit('game_error', response);
    ack?.(response);
  };

  // New clients use begin_declare. Keep declare as a compatibility alias so an
  // older APK still gets the safe 30-second review window instead of instant validation.
  socket.on('begin_declare', handleBeginDeclaration);
  socket.on('declare', handleBeginDeclaration);

  socket.on('confirm_declaration', (payload = {}, ack) => {
    const code = normaliseCode(payload.code);
    const playerId = String(payload.playerId || '').trim();
    const game = games[code];
    const actor = findGamePlayer(game, playerId, socket.id);
    const response = scoreAction(game, actor, payload, 'confirm', () => submitDeclarationShow(code, actor));
    if (!response.ok) socket.emit('game_error', response);
    ack?.(response);
  });

  socket.on('update_scoring_groups', (payload = {}, ack) => {
    const game = games[normaliseCode(payload.code)];
    const actor = findGamePlayer(game, String(payload.playerId || '').trim(), socket.id);
    ack?.(saveScoreGroups(game, actor, payload.roundNumber, payload.groupIds));
  });

  socket.on('submit_round_score', (payload = {}, ack) => {
    const code = normaliseCode(payload.code);
    const game = games[code];
    const actor = findGamePlayer(game, String(payload.playerId || "").trim(), socket.id);
    const finalized = actor && game.roundHistory?.find(round => round.roundNumber === Number(payload.roundNumber));
    const roundResult = finalized?.players?.find(p => p.playerId === actor.playerId);
    if (roundResult?.result === 'normal_loss' && !game.scoreActionReceipts?.has(JSON.stringify([Number(payload.roundNumber),actor.playerId,'score']))) {
      ack?.({ok:true, submitted:true, roundResult, roundNumber:finalized.roundNumber, roundOver:true, state:game.state});
      return;
    }
    ack?.(scoreAction(game, actor, payload, 'score', () => submitFollowingDeclaration(code, actor, '', payload.groupIds, payload.roundNumber)));
  });

  socket.on('rejoin_game', (payload = {}, ack) => {
    const code = normaliseCode(payload.code);
    const game = games[code];
    const actor = findGamePlayer(game, String(payload.playerId || '').trim(), socket.id);
    if (!game || game.state === 'finished' || game.splitFinalized || actor?.hasLeft || actor?.permanentlyDisconnected) {
      ack?.({ ok: false, message: 'This match or table seat is no longer available.' }); return;
    }
    if (actor && !isEliminated(game, actor.playerId) && game.confirmedRejoinsByPlayerId?.[actor.playerId]) {
      ack?.({ ...game.confirmedRejoinsByPlayerId[actor.playerId], alreadyConfirmed: true });
      return;
    }
    if (actor && isEliminated(game, actor.playerId) && isRejoinLockedForFinalSeats(game)) {
      ack?.({ ok: false, message: 'Rejoin closes when two or fewer players remain.', returnToLobby: true }); return;
    }
    if (!actor || actor.hasLeft || actor.isActive === false || actor.permanentlyDisconnected
      || game.state !== 'round_over' || !game.rejoinEndsAt || Date.now() >= game.rejoinEndsAt
      || !game.rejoinCandidatePlayerIds?.includes(actor.playerId) || !rejoinCandidates(game).includes(actor.playerId)) {
      ack?.({ ok: false, message: 'Rejoin is not available for this player or this round.' });
      return;
    }
    if (!game.entryFee) { ack?.(confirmRejoinState(code, game, actor, rejoinStartingScore(game))); return; }
    game.rejoinPaymentsPending += 1;
    // Serialize fee-bearing rejoin confirmations per table. A second player's
    // new score is calculated AFTER the first confirmed transaction.
    game.rejoinQueue = (game.rejoinQueue || Promise.resolve()).then(async () => {
      if (!isEliminated(game, actor.playerId) && game.confirmedRejoinsByPlayerId?.[actor.playerId]) return game.confirmedRejoinsByPlayerId[actor.playerId];
      return confirmPaidRejoin(code, game, actor, payload.idToken);
    }).then(response => ack?.(response)).catch(error => {
      const message = /Insufficient|window|account|cancelled|opportunity/.test(error.message || '') ? error.message : 'Token wallet verification is unavailable. No rejoin was confirmed. Please contact the administrator.';
      ack?.({ ok: false, message });
    }).finally(() => { game.rejoinPaymentsPending -= 1; broadcastGameState(code); });
  });

  socket.on('decline_rejoin', (payload = {}, ack) => {
    const code = normaliseCode(payload.code), game = games[code];
    const actor = findGamePlayer(game, String(payload.playerId || '').trim(), socket.id);
    if (!actor || game.state !== 'round_over' || game.rejoinPaymentsPending || !isEliminated(game, actor.playerId)) {
      ack?.({ ok: false, message: 'A pending rejoin cannot be declined right now.' }); return;
    }
    game.rejoinDeclinedPlayerIds.add(actor.playerId);
    game.rejoinCandidatePlayerIds = rejoinCandidates(game);
    if (eligibleRolePlayers(game).length <= 1 && !game.rejoinCandidatePlayerIds.length) {
      game.state = 'finished'; game.rejoinEndsAt = null;
      game.winnerPlayerId = eligibleRolePlayers(game)[0]?.playerId || game.roundWinnerPlayerId || null;
      syncDealerCrown(game);
    }
    broadcastGameState(code);
    ack?.({ ok: true });
  });

  socket.on('request_split', (payload = {}, ack) => {
    const code=normaliseCode(payload.code),game=games[code];
    if (!game) { ack?.({ok:false,message:'Game not found.'}); return; }
    const actor=findGamePlayer(game,String(payload.playerId || ''),socket.id);
    const offer=buildSplitOffer(game);
    if (!actor || !offer || !offer.playerIds.includes(actor.playerId)) { ack?.({ok:false,message:'Split is not eligible, or a rejoin is still pending.'}); return; }
    if (!game.splitProposal) {
      if (!normalizeSplitRules(game.splitRules).manualButton) { ack?.({ok:false,message:'Manual split requests are disabled for this table.'}); return; }
      createSplitProposal(code, game, offer);
    }
    const updated=buildSplitOffer(game);
    if(game.splitProposal && !game.settlementPending && game.splitProposal.players.some(p=>!eligibleRolePlayers(game).some(x=>x.playerId===p.playerId))){cancelSplit(code,'An eligible seat left. The match continues.');ack?.({ok:false});return;}
    io.to(code).emit('split_update',{code,splitOffer:updated});
    broadcastGameState(code);
    ack?.({ok:true,splitOffer:updated});
  });

  socket.on('decline_split', (payload = {}, ack) => {
    const code=normaliseCode(payload.code),game=games[code];
    const actor=game && findGamePlayer(game,String(payload.playerId || ''),socket.id);
    if (!actor || !game.splitProposal?.players.some(p=>p.playerId===actor.playerId) || payload.proposalId!==game.splitProposal.id || game.settlementPending || game.splitProposal.locked) {
      ack?.({ok:false,message:'This split vote is no longer available.'}); return;
    }
    cancelSplit(code); ack?.({ok:true});
  });

  socket.on('confirm_split', async (payload = {}, ack) => {
    const code = normaliseCode(payload.code);
    const playerId = String(payload.playerId || '').trim();
    const game = games[code];
    if (!game || !game.splitProposal || game.state !== (game.splitProposal.automatic ? 'finished' : 'round_over') || game.splitFinalized || game.rejoinPaymentsPending || game.settlementPending || payload.proposalId!==game.splitProposal.id) {
      ack?.({ ok: false, message: 'Split is not available right now.' });
      return;
    }
    const actor = findGamePlayer(game, playerId, socket.id);
    const offer = buildSplitOffer(game);
    if (!actor || !offer || !offer.playerIds.includes(actor.playerId)) {
      ack?.({ ok: false, message: 'You are not eligible for this split.' });
      return;
    }
    if (!game.splitProposal.locked && (game.splitProposal.endsAt<=Date.now() || game.splitProposal.players.some(p=>!eligibleRolePlayers(game).some(x=>x.playerId===p.playerId)))) {
      cancelSplit(code,'Split expired or eligible seats changed. The match continues.');
      ack?.({ok:false,message:'This proposal has expired.'}); return;
    }
    game.splitConfirmedPlayerIds = game.splitConfirmedPlayerIds || new Set();
    game.splitConfirmedPlayerIds.add(actor.playerId);
    const updated = buildSplitOffer(game);
    io.to(code).emit('split_update', { code, splitOffer: updated });
    const finalized = await finalizeSplit(code);
    ack?.({ ok: true, finalized, splitOffer: finalized ? null : updated, splitResult: game.splitResult || null });
  });

  socket.on('retry_prize_settlement', async (payload={},ack)=>{
    const code=normaliseCode(payload.code),game=games[code];
    if (!game || !findGamePlayer(game,String(payload.playerId || ''),socket.id) || game.state!=='finished' || game.splitFinalized) {ack?.({ok:false});return;}
    if (game.splitProposal?.automatic) {
      const actor=findGamePlayer(game,String(payload.playerId || ''),socket.id);
      if (!game.splitProposal.players.some(p=>p.playerId===actor.playerId)) { ack?.({ok:false}); return; }
      await finalizeSplit(code);
    } else { await settleWinner(code); }
    ack?.({ok:game.poolSettled,error:game.settlementError});
  });

  socket.on('start_next_round', (payload = {}, ack) => {
    const code = normaliseCode(payload.code);
    const playerId = String(payload.playerId || '').trim();
    const game = games[code];

    if (!game) {
      ack?.({ ok: false, message: 'Game not found.' });
      return;
    }
    if (!findGamePlayer(game, playerId, socket.id)) {
      ack?.({ ok: false, message: 'Player is not part of this game.' });
      return;
    }
    if (game.state === 'finished') {
      ack?.({ ok: false, message: 'The game is already finished.', winnerPlayerId: game.winnerPlayerId });
      return;
    }
    // A double tap or a slow acknowledgement can arrive after the server has
    // already dealt the next round. Treat that as success and re-send the
    // authoritative state instead of leaving the client stuck on the result UI.
    if (game.state === 'playing') {
      const actor = findGamePlayer(game, playerId, socket.id);
      if (actor) sendGameStateToPlayer(code, actor);
      ack?.({ ok: true, alreadyStarted: true, code, roundNumber: game.roundNumber });
      return;
    }
    if (game.state !== 'round_over') {
      ack?.({ ok: false, message: 'The next round is not ready yet.' });
      return;
    }
    if (game.rejoinPaymentsPending || game.splitProposal || game.settlementPending || (game.rejoinEndsAt && Date.now() < game.rejoinEndsAt && game.rejoinCandidatePlayerIds?.length)) {
      ack?.({ ok: false, message: 'Wait for the current rejoin window to close.', rejoinEndsAt: game.rejoinEndsAt });
      return;
    }
    if (eligibleRolePlayers(game).length <= 1) {
      game.state = 'finished';
      game.rejoinCandidatePlayerIds = [];
      game.rejoinEndsAt = null;
      game.winnerPlayerId = eligibleRolePlayers(game)[0]?.playerId || game.roundWinnerPlayerId || null;
      syncDealerCrown(game);
      broadcastGameState(code);
      ack?.({ ok: false, message: 'The pool is finished.', winnerPlayerId: game.winnerPlayerId });
      return;
    }

    if (game.nextRoundTimer) {
      clearTimeout(game.nextRoundTimer);
      game.nextRoundTimer = null;
    }
    startNextRoomDeal(code, game);
    ack?.({ ok: true, code, roundNumber: game.roundNumber });
  });

  socket.on('disconnect', () => {
    for (const code of Object.keys(rooms)) {
      const room = rooms[code];
      const player = room.players.find((p) => p.id === socket.id);
      if (!player) continue;

      player.connected = false;
      const gamePlayer = games[code]?.players.find((p) => p.playerId === player.playerId);
      if (gamePlayer) gamePlayer.connected = false;
      const game = games[code];
      if (game?.scoreWindowStage === 'declare' && game.declarationPlayerId === player.playerId) {
        game.declarationInterrupted = true;
      }
      emitRoomUpdate(code);
      broadcastGameState(code);

      clearDisconnectTimer(code, player.playerId);
      const key = timerKey(code, player.playerId);
      const timer = setTimeout(() => {
        disconnectTimers.delete(key);
        removePlayerAfterGrace(code, player.playerId);
      }, RECONNECT_GRACE_MS);
      disconnectTimers.set(key, timer);
    }
  });
});

const PORT = process.env.PORT || 3000;
httpServer.listen(PORT, () => {
  console.log(`Rummy server running on port ${PORT}`);
});

export const REJOIN_LIMIT = 1
export const REJOIN_LOCK_SCORE = 80

function survivingPlayers(players) {
  // Elimination and rejoin have different thresholds. The eliminated applicant
  // is not part of the surviving players whose scores determine the offer.
  return players.filter(player => !player.isEliminated && Number(player.score || 0) < 101
    && !player.hasLeft && !player.removed && !player.permanentlyDisconnected
    && player.isActive !== false && player.seatActive !== false)
}

// Same rule as live rooms: rejoin closes once two or fewer players remain.
export function rejoinScore(players) {
  const survivors = survivingPlayers(players)
  if (survivors.length <= 2 || survivors.some(player => Number(player.score || 0) >= REJOIN_LOCK_SCORE)) return null
  const score = Math.max(0, ...survivors.map(player => Number(player.score || 0))) + 1
  return score < 101 ? score : null
}

export function rejoinUnavailableReason(player, players, { completed = false, expired = false } = {}) {
  if (completed) return 'This match is complete.'
  if (player?.hasLeft || player?.removed || player?.permanentlyDisconnected || player?.isActive === false) return 'You permanently left this table.'
  if (Number(player?.rejoinCount || 0) >= REJOIN_LIMIT) return 'Your one rejoin opportunity has already been used.'
  if (expired) return 'The next-round rejoin window has closed.'
  if (survivingPlayers(players).length <= 2) return 'Rejoin closes when two or fewer players remain.'
  if (rejoinScore(players) == null) return 'Rejoin requires every remaining active player to be below 80 points.'
  return ''
}

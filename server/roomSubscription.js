export function hasActiveRoomSubscription(data, now = Date.now()) {
  const expiry = data?.subscriptionExpiresAt?.toMillis?.() ?? Number(data?.subscriptionExpiresAtMs || 0)
  return ['mini', 'basic', 'pro'].includes(data?.subscriptionPlanId)
    && data?.subscriptionStatus !== 'cancelled' && data?.subscriptionStatus !== 'revoked'
    && expiry > now
}

export function assertRoomSubscription(data, now = Date.now()) {
  if (!hasActiveRoomSubscription(data, now)) {
    throw Object.assign(new Error('An active subscription is required to create or join a room.'), {code:'SUBSCRIPTION_REQUIRED'})
  }
}

export const ENTRY_FEES = Object.freeze([100, 500, 1000])
export function normalizeEntryFeeOptions(value = {}) {
  return { 100:true, 500:value?.[500] === true, 1000:value?.[1000] === true }
}
export function enabledEntryFees(value) {
  const options=normalizeEntryFeeOptions(value)
  return ENTRY_FEES.filter(fee=>options[fee])
}
export function assertEntryFeeEnabled(fee, value) {
  if (!ENTRY_FEES.includes(fee) || !normalizeEntryFeeOptions(value)[fee]) {
    throw Object.assign(new Error('This entry fee is currently disabled by the admin. Choose a 100-token room or ask the admin to enable it.'),{code:'ENTRY_FEE_DISABLED'})
  }
}

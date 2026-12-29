/**
 * Shared error type for the smart-network engine, lease manager and provider
 * adapters. Kept in its own module so those layers can throw it without
 * importing each other.
 */
export class SmartNetworkError extends Error {
  constructor(code, message, options = {}) {
    super(message)
    this.name = 'SmartNetworkError'
    this.code = code
    this.status = options.status
    this.retryable = options.retryable === true
    if (options.cause !== undefined) this.cause = options.cause
    if (options.details !== undefined) this.details = options.details
  }
}

export function errorMessage(error) {
  return error instanceof Error ? error.message : String(error)
}

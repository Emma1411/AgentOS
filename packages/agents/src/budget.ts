export interface RunBudget {
  maxTotalTokens?: number
  maxDurationMs?: number
  maxToolCalls?: number
  maxHandoffs?: number
}

export type BudgetLimit = 'turns' | 'tokens' | 'duration' | 'toolCalls' | 'handoffs'

export class BudgetExceededError extends Error {
  constructor(readonly limit: BudgetLimit) {
    super(`Run budget exceeded: ${limit}`)
    this.name = 'BudgetExceededError'
  }
}

/** A token budget cannot be enforced without valid usage for each successful response. */
export class BudgetUsageUnavailableError extends Error {
  constructor() {
    super('Token usage unavailable for token-budgeted run')
    this.name = 'BudgetUsageUnavailableError'
  }
}

export class BudgetTracker {
  private readonly startedAt = Date.now()
  private tokens = 0
  private toolCalls = 0
  private handoffs = 0

  constructor(private readonly budget: RunBudget = {}) {
    for (const [key, value] of Object.entries(budget)) {
      const min = key === 'maxHandoffs' || key === 'maxToolCalls' ? 0 : 1
      if (value !== undefined && (!Number.isSafeInteger(value) || value < min)) {
        throw new Error(`${key} must be an integer >= ${min}`)
      }
    }
  }

  addTokens(input?: number, output?: number): void {
    if (typeof input !== 'number' || typeof output !== 'number' ||
        !Number.isSafeInteger(input) || !Number.isSafeInteger(output) || input < 0 || output < 0 ||
        !Number.isSafeInteger(this.tokens + input + output)) {
      if (this.budget.maxTotalTokens !== undefined) throw new BudgetUsageUnavailableError()
      return
    }
    this.tokens += input + output
  }

  assertCanContinue(): void {
    const { maxTotalTokens, maxDurationMs } = this.budget
    if (maxTotalTokens !== undefined && this.tokens >= maxTotalTokens) {
      throw new BudgetExceededError('tokens')
    }
    if (maxDurationMs !== undefined && Date.now() - this.startedAt >= maxDurationMs) {
      throw new BudgetExceededError('duration')
    }
  }

  useToolCall(): void {
    if (++this.toolCalls > (this.budget.maxToolCalls ?? Infinity)) {
      throw new BudgetExceededError('toolCalls')
    }
  }

  useHandoff(): void {
    if (++this.handoffs > (this.budget.maxHandoffs ?? Infinity)) {
      throw new BudgetExceededError('handoffs')
    }
  }
}
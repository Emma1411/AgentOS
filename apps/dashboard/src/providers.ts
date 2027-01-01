export const NAMES = {
  openai: 'OpenAI', deepseek: 'DeepSeek', anthropic: 'Anthropic', google: 'Google Gemini',
  mistral: 'Mistral', groq: 'Groq', openrouter: 'OpenRouter', xai: 'xAI',
  together: 'Together AI', fireworks: 'Fireworks', cerebras: 'Cerebras',
} as const

export type ProviderId = keyof typeof NAMES
export const isProviderId = (value: unknown): value is ProviderId => typeof value === 'string' && Object.hasOwn(NAMES, value)
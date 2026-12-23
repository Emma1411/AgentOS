import { Entry } from '@napi-rs/keyring'
import type { ModelProviderId } from './providers.js'

/** Credentials never enter the SQLite database or API responses. */
export interface CredentialStore {
  get(provider: ModelProviderId): string | undefined
  set(provider: ModelProviderId, key: string): void
  delete(provider: ModelProviderId): void
}

/** Uses the operating system's credential vault, without an in-memory Linux fallback. */
export class SystemCredentialStore implements CredentialStore {
  private entry(provider: ModelProviderId): Entry {
    return new Entry('AgentIA', provider, { linux: { store: 'secret-service' } })
  }

  get(provider: ModelProviderId): string | undefined {
    return this.entry(provider).getPassword() ?? undefined
  }

  set(provider: ModelProviderId, key: string): void {
    this.entry(provider).setPassword(key)
  }

  delete(provider: ModelProviderId): void {
    this.entry(provider).deletePassword()
  }
}
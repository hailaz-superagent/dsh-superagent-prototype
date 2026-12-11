/**
 * Pairing codes of the QQ Source, panel side: issuing, reading, and cancelling the one code the Source's bot matches
 * against inbound messages.
 *
 * The record, its lifetime, and its code alphabet belong to `sources/qq-pair.ts` because the bot reads the same entry;
 * this module only turns that record into what the panel's routes return, so the two sides cannot drift apart.
 */
import { PAIRING, newPairing, type PairingRandom, type QqPairing } from '../sources/qq-pair.ts'
import type { Store } from './store.ts'

/** What `POST sources/:id/pair` returns: the code to show and the moment it stops working. */
export interface QqPairIssued {
  code: string
  expiresAt: string
}
/** What `GET sources/:id/pair` returns: the current code, if any, and whether the bot already used it. */
export interface QqPairStatus {
  code?: string
  expiresAt?: string
  usedAt?: string
}

/**
 * Issues, reads, and cancels the pairing code of the QQ Source.
 *
 * Every `issue()` overwrites the recorded code, so the previous one stops matching what the bot reads; the panel never
 * keeps a code of its own, and the KV entry is the only state there is.
 */
export class QqPairService {
  private readonly state: Pick<Store, 'get' | 'set' | 'delete'>
  private readonly now: () => Date
  /** Undefined keeps the host's cryptographic pick, which `newPairing` falls back to. */
  private readonly random: PairingRandom | undefined
  constructor(state: Pick<Store, 'get' | 'set' | 'delete'>,
    options: { now?: () => Date; random?: PairingRandom } = {}) {
    this.state = state
    this.now = options.now ?? (() => new Date())
    this.random = options.random
  }

  /** Records a new code, replacing any earlier one, and returns it with the time it expires. */
  issue(): QqPairIssued {
    const pairing = newPairing(this.now(), this.random)
    this.state.set(PAIRING, pairing)
    return { code: pairing.code, expiresAt: pairing.expiresAt }
  }

  /** Reads the recorded code as stored, including a code the bot already used; an absent record reads as empty. */
  status(): QqPairStatus {
    const pairing: QqPairing | undefined = this.state.get(PAIRING)
    if (!pairing) return {}
    return { code: pairing.code, expiresAt: pairing.expiresAt, ...pairing.usedAt ? { usedAt: pairing.usedAt } : {} }
  }

  /** Removes the recorded code, so the panel shows no code and the bot refuses the old one. */
  cancel(): void { this.state.delete(PAIRING) }
}

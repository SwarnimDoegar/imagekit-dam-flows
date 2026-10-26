import type { FieldMap } from '../../dsl'
import type { PieceAuthDefinition, PieceAuthValue, StoredCredential } from '../types'
import { BaseAuthMethod } from './base'

export class SecretTextMethod extends BaseAuthMethod {
  readonly id = 'secret-text'
  readonly label = 'API key'

  handles(definition: PieceAuthDefinition): boolean {
    return definition.type === 'SECRET_TEXT'
  }

  fields(definition: PieceAuthDefinition): FieldMap {
    return { secret_text: { type: 'text', label: definition.displayName ?? this.label, secret: true, required: true, max: 5000 } }
  }

  protected store(_definition: PieceAuthDefinition, values: Record<string, unknown>): StoredCredential {
    return { secret_text: values.secret_text }
  }

  async unlock(_definition: PieceAuthDefinition, stored: StoredCredential): Promise<PieceAuthValue> {
    return { type: 'SECRET_TEXT', secret_text: stored.secret_text }
  }
}

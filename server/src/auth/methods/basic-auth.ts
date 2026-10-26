import type { FieldMap } from '../../dsl'
import type { PieceAuthDefinition, PieceAuthValue, StoredCredential } from '../types'
import { BaseAuthMethod } from './base'

export class BasicAuthMethod extends BaseAuthMethod {
  readonly id = 'basic-auth'
  readonly label = 'Username and password'

  handles(definition: PieceAuthDefinition): boolean {
    return definition.type === 'BASIC_AUTH'
  }

  fields(definition: PieceAuthDefinition): FieldMap {
    const props = (definition.props ?? {}) as Record<string, { displayName?: string; description?: string }>
    return {
      username: { type: 'text', label: props.username?.displayName ?? 'Username', help: props.username?.description, secret: false, required: true, max: 500 },
      password: { type: 'text', label: props.password?.displayName ?? 'Password', help: props.password?.description, secret: true, required: true, max: 2000 },
    }
  }

  protected store(_definition: PieceAuthDefinition, values: Record<string, unknown>): StoredCredential {
    return { username: values.username, password: values.password }
  }

  async unlock(_definition: PieceAuthDefinition, stored: StoredCredential): Promise<PieceAuthValue> {
    return { type: 'BASIC_AUTH', username: stored.username, password: stored.password }
  }
}

import type { FieldMap } from '../../dsl'
import type { PieceAuthDefinition, PieceAuthValue, StoredCredential } from '../types'
import { BaseAuthMethod, propFields } from './base'

export class CustomFieldsMethod extends BaseAuthMethod {
  readonly id = 'custom-fields'
  readonly label = 'Account details'

  handles(definition: PieceAuthDefinition): boolean {
    return definition.type === 'CUSTOM_AUTH'
  }

  fields(definition: PieceAuthDefinition): FieldMap {
    return propFields(definition.props)
  }

  protected store(_definition: PieceAuthDefinition, values: Record<string, unknown>): StoredCredential {
    return { props: values }
  }

  async unlock(_definition: PieceAuthDefinition, stored: StoredCredential): Promise<PieceAuthValue> {
    const props = stored.props && typeof stored.props === 'object' ? stored.props : stored
    return { type: 'CUSTOM_AUTH', props }
  }
}

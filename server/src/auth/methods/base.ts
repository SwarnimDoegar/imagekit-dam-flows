import { parseFields } from '../../dsl'
import type { AuthForm, AuthFormKind, FieldMap, FieldSpec } from '../../dsl'
import type { AnyProp } from '../../runner/piece-registry'
import type { AuthMethod, Availability, CredentialResult, ConnectionRef, PieceAuthDefinition, PieceAuthValue, StoredCredential } from '../types'

const SECRET_NAME = /key|secret|token|password|credential|private|cert/i

export function propField(name: string, prop: AnyProp): FieldSpec {
  const common = { label: prop.displayName ?? name, help: prop.description, required: Boolean(prop.required) }
  switch (prop.type) {
    case 'STATIC_DROPDOWN':
      return { ...common, type: 'select', options: (prop.options?.options ?? []).map((option) => ({ value: String(option.value), label: option.label })) }
    case 'CHECKBOX':
      return { ...common, type: 'boolean' }
    case 'NUMBER':
      return { ...common, type: 'number' }
    case 'LONG_TEXT':
      return { ...common, type: 'text', multiline: true, secret: true, max: 20_000 }
    case 'SHORT_TEXT':
      return { ...common, type: 'text', secret: SECRET_NAME.test(name), max: 2000 }
    default:
      return { ...common, type: 'text', secret: true, max: 2000 }
  }
}

export function propFields(props: Record<string, AnyProp> | undefined): FieldMap {
  return Object.fromEntries(Object.entries(props ?? {}).filter(([, prop]) => prop.type !== 'MARKDOWN').map(([name, prop]) => [name, propField(name, prop)]))
}

export const isSecretField = (spec: FieldSpec) => spec.type !== 'select' && spec.type !== 'boolean' && spec.type !== 'number' && (spec.type !== 'text' || spec.secret !== false)

export abstract class BaseAuthMethod implements AuthMethod {
  abstract readonly id: string
  abstract readonly label: string
  protected readonly formKind: AuthFormKind = 'form'

  abstract handles(definition: PieceAuthDefinition): boolean
  abstract fields(definition: PieceAuthDefinition): FieldMap
  abstract unlock(definition: PieceAuthDefinition, stored: StoredCredential, connection: ConnectionRef): Promise<PieceAuthValue>
  protected abstract store(definition: PieceAuthDefinition, values: Record<string, unknown>): StoredCredential

  availability(_definition: PieceAuthDefinition, _piece: string): Availability {
    return { available: true }
  }

  protected title(definition: PieceAuthDefinition, _pieceName: string): string {
    return definition.displayName && definition.displayName !== 'Connection' ? definition.displayName : this.label
  }

  describe(definition: PieceAuthDefinition, piece: { name: string; displayName: string }): AuthForm {
    const availability = this.availability(definition, piece.name)
    return {
      method: this.id,
      label: this.title(definition, piece.displayName),
      kind: this.formKind,
      description: definition.description?.replace(/Activepieces/g, 'DAM Flows').replace(/\s*<br\s*\/?>\s*/gi, '\n'),
      fields: this.fields(definition),
      available: availability.available,
      unavailableReason: availability.available ? undefined : availability.reason,
    }
  }

  connect(definition: PieceAuthDefinition, values: Record<string, unknown>): CredentialResult {
    const parsed = parseFields(this.fields(definition), values)
    return { value: this.store(definition, parsed) }
  }

  publicFields(definition: PieceAuthDefinition): string[] {
    return Object.entries(this.fields(definition))
      .filter(([, spec]) => !isSecretField(spec))
      .map(([key]) => key)
  }
}

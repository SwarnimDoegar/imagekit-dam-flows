import { authMethods } from '../auth'
import { authTypes, type AnyAction, type AnyProp } from '../runner/piece-registry'
import { Capability, SourcePatternCapability, type PieceUnderReview } from './capability'

export class ServerCallbacks extends SourcePatternCapability {
  readonly id = 'server-callbacks'
  readonly supported = false
  readonly message = 'Calls back into the Activepieces server (webhooks or resume links), which DAM Flows does not provide'
  protected readonly pattern = /\.server\.(apiUrl|token|publicUrl)/
}

export class PauseAndResume extends SourcePatternCapability {
  readonly id = 'pause-and-resume'
  readonly supported = false
  readonly message = 'Pauses a run and waits to be resumed, which DAM Flows does not support yet'
  protected readonly pattern = /run\.pause|createWaitpoint|waitForWaitpoint|generateResumeUrl/
}

export class StopOrRespond extends SourcePatternCapability {
  readonly id = 'stop-or-respond'
  readonly supported = false
  readonly message = 'Stops the run or answers an incoming request from inside a step, which DAM Flows does not support yet'
  protected readonly pattern = /run\.respond\(|run\.stop\(/
}

export class ConnectionLookup extends SourcePatternCapability {
  readonly id = 'connection-lookup'
  readonly supported = false
  readonly message = 'Reads other connections by name, which DAM Flows does not allow'
  protected readonly pattern = /connections\.get\(/
}

export class FlowLookup extends SourcePatternCapability {
  readonly id = 'flow-lookup'
  readonly supported = false
  readonly message = 'Lists flows from inside a step, which DAM Flows does not allow'
  protected readonly pattern = /flows\.list\(/
}

export class SignInMethod extends Capability {
  readonly id = 'sign-in'
  readonly supported = false
  readonly message = 'Signs in in a way DAM Flows does not support yet'

  inPiece({ piece }: PieceUnderReview): boolean {
    const definitions = authTypes(piece)
    return definitions.length > 0 && authMethods.supported(definitions).length === 0
  }
}

const FIELD_TYPES = new Set([
  'SHORT_TEXT',
  'LONG_TEXT',
  'NUMBER',
  'CHECKBOX',
  'STATIC_DROPDOWN',
  'STATIC_MULTI_SELECT_DROPDOWN',
  'DROPDOWN',
  'MULTI_SELECT_DROPDOWN',
  'ARRAY',
  'OBJECT',
  'JSON',
  'FILE',
  'MARKDOWN',
  'DATE_TIME',
  'RICH_TEXT',
])

const requiredProps = (action: AnyAction): AnyProp[] => Object.values(action.props).filter((prop) => prop.required)

export class DynamicFields extends Capability {
  readonly id = 'dynamic-fields'
  readonly supported = false
  readonly message = 'Has a required setting whose fields change with other settings, which the builder cannot show yet'

  inAction(_subject: PieceUnderReview, action: AnyAction): boolean {
    return requiredProps(action).some((prop) => prop.type === 'DYNAMIC')
  }
}

export class UnknownFieldTypes extends Capability {
  readonly id = 'unknown-field-types'
  readonly supported = false
  readonly message = 'Has a required setting of a kind the builder does not know'

  inAction(_subject: PieceUnderReview, action: AnyAction): boolean {
    return requiredProps(action).some((prop) => prop.type !== 'DYNAMIC' && !FIELD_TYPES.has(prop.type))
  }
}

export class WritesFiles extends SourcePatternCapability {
  readonly id = 'writes-files'
  readonly supported = true
  readonly message = 'Produces files, stored in DAM Flows file storage'
  protected readonly pattern = /\.files\.write\(/
}

export class PieceStorage extends SourcePatternCapability {
  readonly id = 'piece-storage'
  readonly supported = true
  readonly message = 'Keeps its own data between steps of a run'
  protected readonly pattern = /\.store\.(get|put|delete)\(/
}

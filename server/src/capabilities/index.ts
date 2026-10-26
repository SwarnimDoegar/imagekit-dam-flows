import { getPiece, type AnyAction } from '../runner/piece-registry'
import type { Capability, Finding, PieceUnderReview } from './capability'
import { ConnectionLookup, DynamicFields, FlowLookup, PauseAndResume, PieceStorage, ServerCallbacks, SignInMethod, StopOrRespond, UnknownFieldTypes, WritesFiles } from './checks'

export type { Finding } from './capability'
export { Capability, SourcePatternCapability } from './capability'

export const CAPABILITIES: Capability[] = [
  new ServerCallbacks(),
  new PauseAndResume(),
  new StopOrRespond(),
  new ConnectionLookup(),
  new FlowLookup(),
  new SignInMethod(),
  new DynamicFields(),
  new UnknownFieldTypes(),
  new WritesFiles(),
  new PieceStorage(),
]

export type Assessment = { piece: Finding[]; actions: Record<string, Finding[]> }

export function assessPiece(pieceName: string, actionNames: string[], capabilities: Capability[] = CAPABILITIES): Assessment {
  const piece = getPiece(pieceName)
  const subject: PieceUnderReview = { name: pieceName, piece }
  const all = piece.actions()
  const actions: Record<string, Finding[]> = {}
  for (const name of actionNames) {
    const action: AnyAction | undefined = all[name]
    if (action) actions[name] = capabilities.flatMap((capability) => capability.checkAction(subject, action) ?? [])
  }
  return { piece: capabilities.flatMap((capability) => capability.checkPiece(subject) ?? []), actions }
}

export const blockers = (findings: Finding[]) => findings.filter((finding) => !finding.supported).map((finding) => finding.message)

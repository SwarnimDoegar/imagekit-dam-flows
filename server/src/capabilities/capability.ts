import type { AnyAction, AnyPiece } from '../runner/piece-registry'

export type PieceUnderReview = { name: string; piece: AnyPiece }

export type Finding = { capability: string; supported: boolean; message: string }

export abstract class Capability {
  abstract readonly id: string
  abstract readonly supported: boolean
  abstract readonly message: string

  inPiece(_subject: PieceUnderReview): boolean {
    return false
  }

  inAction(_subject: PieceUnderReview, _action: AnyAction): boolean {
    return false
  }

  protected finding(): Finding {
    return { capability: this.id, supported: this.supported, message: this.message }
  }

  checkPiece(subject: PieceUnderReview): Finding | undefined {
    return this.inPiece(subject) ? this.finding() : undefined
  }

  checkAction(subject: PieceUnderReview, action: AnyAction): Finding | undefined {
    return this.inAction(subject, action) ? this.finding() : undefined
  }
}

export abstract class SourcePatternCapability extends Capability {
  protected abstract readonly pattern: RegExp

  inAction(_subject: PieceUnderReview, action: AnyAction): boolean {
    return this.pattern.test(action.run.toString())
  }
}

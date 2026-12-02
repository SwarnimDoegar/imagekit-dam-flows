import {
  AlignLeft,
  Bell,
  CalendarClock,
  CalendarSearch,
  Copy,
  FileMinus,
  FilePen,
  FileUp,
  FileX,
  FolderCog,
  FolderInput,
  FolderPen,
  FolderPlus,
  FolderSymlink,
  FolderX,
  GitBranch,
  Globe,
  Group,
  History,
  ListMinus,
  ListPlus,
  Lock,
  MousePointerClick,
  PenLine,
  PlugZap,
  Puzzle,
  Repeat,
  Route,
  Sparkles,
  Tag,
  Timer,
  Ungroup,
  Upload,
  Webhook,
  Workflow,
  type LucideIcon,
} from 'lucide-react'
import type { StepKind, TriggerType } from '@dsl'
import type { CatalogPiece, Step } from './types'

export const TRIGGER_ICONS: Partial<Record<TriggerType, LucideIcon>> = {
  manual: MousePointerClick,
  webhook: Webhook,
  'flow.called': Workflow,
  'file.uploaded': Upload,
  'file.moved': FolderInput,
  'tags.changed': Tag,
  'metadata.changed': FilePen,
  'imagekit.event': Bell,
  schedule: CalendarClock,
  'search.scheduled': CalendarSearch,
  'file.version.uploaded': FileUp,
  'file.copied': Copy,
  'file.renamed': PenLine,
  'file.deleted': FileX,
  'aitags.changed': Sparkles,
  'description.changed': AlignLeft,
  'publish.changed': Globe,
  'version.restored': History,
  'version.deleted': FileMinus,
  'extension.completed': PlugZap,
  'access.changed': Lock,
  'collection.assets.added': ListPlus,
  'collection.assets.removed': ListMinus,
  'folder.created': FolderPlus,
  'folder.renamed': FolderPen,
  'folder.moved': FolderSymlink,
  'folder.deleted': FolderX,
  'folder.metadata.changed': FolderCog,
}

export const STEP_ICONS: Record<StepKind, LucideIcon> = {
  piece: Puzzle,
  branch: GitBranch,
  switch: Route,
  splitOut: Ungroup,
  aggregate: Group,
  loop: Repeat,
  wait: Timer,
  callFlow: Workflow,
}

export type Tone = 'imagekit' | 'app' | 'ai' | 'flow'

export const pieceTone = (piece: CatalogPiece | undefined): Tone => (piece?.section === 'ImageKit' ? 'imagekit' : piece?.section === 'AI' ? 'ai' : 'app')

export function Glyph({ icon: Icon, logo, tone, size = 'md' }: { icon?: LucideIcon; logo?: string; tone: Tone; size?: 'sm' | 'md' | 'lg' }) {
  return (
    <span className={`glyph glyph-${size} tone-${tone} ${logo ? 'has-logo' : ''}`} aria-hidden="true">
      {logo ? <img src={logo} alt="" /> : Icon ? <Icon /> : null}
    </span>
  )
}

export function TriggerGlyph({ type, size }: { type: TriggerType; size?: 'sm' | 'md' | 'lg' }) {
  return <Glyph icon={TRIGGER_ICONS[type] ?? Bell} tone="imagekit" size={size} />
}

export function StepGlyph({ step, catalog, size }: { step: Step; catalog: CatalogPiece[]; size?: 'sm' | 'md' | 'lg' }) {
  if (step.kind === 'piece') {
    const piece = catalog.find((candidate) => candidate.name === step.piece)
    return <Glyph icon={Puzzle} logo={piece?.logoUrl} tone={pieceTone(piece)} size={size} />
  }
  return <Glyph icon={STEP_ICONS[step.kind]} tone="flow" size={size} />
}

/*
 * Host-private Reicon compiler. This is the only production module allowed to
 * import Reicon or inspect its raw iconData/path strings. Neither source data
 * nor IconFunction crosses the normalized descriptor boundary.
 */
import type { IconFunction, IconWeight } from 'reicon/createIcon'
import createIcon from 'reicon/createIcon'
import Activity from 'reicon/icons/Activity'
import Add from 'reicon/icons/Add'
import ArrangeSquare2 from 'reicon/icons/ArrangeSquare2'
import ArrowDownSquare from 'reicon/icons/ArrowDownSquare'
import ArrowLeft from 'reicon/icons/ArrowLeft'
import ArrowRight from 'reicon/icons/ArrowRight'
import ArrowUpRightSquare from 'reicon/icons/ArrowUpRightSquare'
import AlertTriangle from 'reicon/icons/AlertTriangle'
import ArchiveBox from 'reicon/icons/ArchiveBox'
import ArchiveUp from 'reicon/icons/ArchiveUp'
import Bell from 'reicon/icons/Bell'
import Bolt from 'reicon/icons/Bolt'
import Calendar from 'reicon/icons/Calendar'
import Chat from 'reicon/icons/Chat'
import Chart from 'reicon/icons/Chart'
import Check from 'reicon/icons/Check'
import CheckCircle from 'reicon/icons/CheckCircle'
import ChevronDown from 'reicon/icons/ChevronDown'
import ChevronRight from 'reicon/icons/ChevronRight'
import ChevronUp from 'reicon/icons/ChevronUp'
import Clock2 from 'reicon/icons/Clock2'
import Component from 'reicon/icons/Component'
import Copy from 'reicon/icons/Copy'
import Crown from 'reicon/icons/Crown'
import DiagramTree from 'reicon/icons/DiagramTree'
import DocumentText from 'reicon/icons/DocumentText'
import Download2 from 'reicon/icons/Download2'
import Edit from 'reicon/icons/Edit'
import Export from 'reicon/icons/Export'
import Eye from 'reicon/icons/Eye'
import EyeOff from 'reicon/icons/EyeOff'
import File from 'reicon/icons/File'
import Filter from 'reicon/icons/Filter'
import Floppy from 'reicon/icons/Floppy'
import Folder from 'reicon/icons/Folder'
import FolderOpen from 'reicon/icons/FolderOpen'
import Frame from 'reicon/icons/Frame'
import Globe from 'reicon/icons/Globe'
import History from 'reicon/icons/History'
import Home from 'reicon/icons/Home'
import HandHeart from 'reicon/icons/HandHeart'
import InfoCircle from 'reicon/icons/InfoCircle'
import Import from 'reicon/icons/Import'
import Key from 'reicon/icons/Key'
import Layers from 'reicon/icons/Layers'
import Layout from 'reicon/icons/Layout'
import Link from 'reicon/icons/Link'
import Logout4 from 'reicon/icons/Logout4'
import Loader from 'reicon/icons/Loader'
import Login from 'reicon/icons/Login'
import Maximize from 'reicon/icons/Maximize'
import MinusCircle from 'reicon/icons/MinusCircle'
import Monitor from 'reicon/icons/Monitor'
import Moon from 'reicon/icons/Moon'
import MoreH from 'reicon/icons/MoreH'
import Nodes from 'reicon/icons/Nodes'
import Palette from 'reicon/icons/Palette'
import Pause from 'reicon/icons/Pause'
import People from 'reicon/icons/People'
import PinTack from 'reicon/icons/PinTack'
import Play from 'reicon/icons/Play'
import Plug from 'reicon/icons/Plug'
import Power from 'reicon/icons/Power'
import PowerOff from 'reicon/icons/PowerOff'
import Puzzle from 'reicon/icons/Puzzle'
import Refresh from 'reicon/icons/Refresh'
import Rocket from 'reicon/icons/Rocket'
import Route from 'reicon/icons/Route'
import Search from 'reicon/icons/Search'
import Send from 'reicon/icons/Send'
import Server2 from 'reicon/icons/Server2'
import ServerCloud from 'reicon/icons/ServerCloud'
import Settings from 'reicon/icons/Settings'
import Share from 'reicon/icons/Share'
import ShieldCheck from 'reicon/icons/ShieldCheck'
import Shop from 'reicon/icons/Shop'
import SidebarLeft from 'reicon/icons/SidebarLeft'
import SidebarRight from 'reicon/icons/SidebarRight'
import Sparkles from 'reicon/icons/Sparkles'
import Star from 'reicon/icons/Star'
import Sun from 'reicon/icons/Sun'
import Tag from 'reicon/icons/Tag'
import Trash2 from 'reicon/icons/Trash2'
import User from 'reicon/icons/User'
import UserSearch from 'reicon/icons/UserSearch'
import Undo from 'reicon/icons/Undo'
import Verified from 'reicon/icons/Verified'
import XCircle from 'reicon/icons/XCircle'
import X from 'reicon/icons/X'
import {
  type IconState,
  type IconVariant,
  isNormalizedVectorDescriptor,
  type NormalizedVectorCommand,
  type NormalizedVectorDescriptor,
  type NormalizedVectorPath,
  type SemanticIconKey,
} from '../icon-theme-contracts.js'

const REICON_GLYPHS = Object.freeze(
  {
    'action.add': Add,
    'action.back': ArrowLeft,
    'action.close': X,
    'action.copy': Copy,
    'action.delete': Trash2,
    'action.disable': PowerOff,
    'action.edit': Edit,
    'action.enable': Power,
    'action.export': Export,
    'action.external-link': ArrowUpRightSquare,
    'action.favorite': Star,
    'action.follow': ArrowDownSquare,
    'action.import': Import,
    'action.more': MoreH,
    'action.move': ArrangeSquare2,
    'action.open': Folder,
    'action.pause': Pause,
    'action.refresh': Refresh,
    'action.reset': Undo,
    'action.resume': Play,
    'action.save': Floppy,
    'action.search': Search,
    'action.settings': Settings,
    'action.share': Share,
    'action.submit': Send,
    'agent.reasoning': Sparkles,
    'agent.turn-control': ShieldCheck,
    'content.acknowledgements': HandHeart,
    'content.calendar': Calendar,
    'content.clock': Clock2,
    'content.contributions': Plug,
    'content.files': File,
    'content.folder': Folder,
    'content.key': Key,
    'content.layers': Layers,
    'content.palette': Palette,
    'content.panel': Component,
    'content.tags': Tag,
    'control.check': Check,
    'control.chevron-down': ChevronDown,
    'control.chevron-left': ArrowLeft,
    'control.chevron-right': ArrowRight,
    'control.chevron-up': ChevronUp,
    'control.minus': MinusCircle,
    'control.plus': Add,
    'navigation.about': InfoCircle,
    'navigation.channels': Component,
    'navigation.dashboard': Chart,
    'navigation.extensions': Component,
    'navigation.history': History,
    'navigation.launcher': Rocket,
    'navigation.marketplace': Shop,
    'navigation.overview': Chart,
    'navigation.plugins': Puzzle,
    'navigation.routes': Route,
    'navigation.runtime': Activity,
    'navigation.store': Shop,
    'status.error': XCircle,
    'status.info': InfoCircle,
    'status.pending': Clock2,
    'status.success': CheckCircle,
    'status.warning': AlertTriangle,
    'trust.certified': Verified,
    'trust.official': Crown,
  } as const satisfies Readonly<Record<SemanticIconKey, IconFunction>>,
)

export const BUILTIN_HOST_SURFACE_ICON_KEYS = [
  'host:archive',
  'host:bell',
  'host:bolt',
  'host:chat',
  'host:chevron-right',
  'host:cluster',
  'host:delete',
  'host:dice',
  'host:download',
  'host:edit',
  'host:eye',
  'host:eye-off',
  'host:file',
  'host:filter',
  'host:fit',
  'host:folder-open',
  'host:fullscreen',
  'host:globe',
  'host:hierarchy',
  'host:home',
  'host:layout',
  'host:link',
  'host:log-out',
  'host:loader',
  'host:log-in',
  'host:marketplace',
  'host:model-services',
  'host:monitor',
  'host:moon',
  'host:nodes',
  'host:panel-bottom',
  'host:panel-left',
  'host:panel-top',
  'host:people',
  'host:pin',
  'host:pinned',
  'host:people-search',
  'host:restore',
  'host:search',
  'host:shield-check',
  'host:sidebar-collapse',
  'host:sidebar-expand',
  'host:sun',
  'host:table',
  'host:user',
  'host:video-record',
] as const

export type BuiltinHostSurfaceIconKey = typeof BUILTIN_HOST_SURFACE_ICON_KEYS[number]

const Dice = createIcon('Dice', {
  O: `<path d="M7 3H17C19.2091 3 21 4.79086 21 7V17C21 19.2091 19.2091 21 17 21H7C4.79086 21 3 19.2091 3 17V7C3 4.79086 4.79086 3 7 3Z" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/><path d="M8 8H8.01" stroke="currentColor" stroke-width="2" stroke-linecap="round"/><path d="M16 8H16.01" stroke="currentColor" stroke-width="2" stroke-linecap="round"/><path d="M12 12H12.01" stroke="currentColor" stroke-width="2" stroke-linecap="round"/><path d="M8 16H8.01" stroke="currentColor" stroke-width="2" stroke-linecap="round"/><path d="M16 16H16.01" stroke="currentColor" stroke-width="2" stroke-linecap="round"/>`,
  F: `<path d="M7 3H17C19.2091 3 21 4.79086 21 7V17C21 19.2091 19.2091 21 17 21H7C4.79086 21 3 19.2091 3 17V7C3 4.79086 4.79086 3 7 3Z" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/><path d="M8 8H8.01" stroke="currentColor" stroke-width="2" stroke-linecap="round"/><path d="M16 8H16.01" stroke="currentColor" stroke-width="2" stroke-linecap="round"/><path d="M12 12H12.01" stroke="currentColor" stroke-width="2" stroke-linecap="round"/><path d="M8 16H8.01" stroke="currentColor" stroke-width="2" stroke-linecap="round"/><path d="M16 16H16.01" stroke="currentColor" stroke-width="2" stroke-linecap="round"/>`,
})

const VideoRecord = createIcon('VideoRecord', {
  O: `<path d="M5 7H14C15.1046 7 16 7.89543 16 9V15C16 16.1046 15.1046 17 14 17H5C3.89543 17 3 16.1046 3 15V9C3 7.89543 3.89543 7 5 7Z" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round"/><path d="M16 10.5L21 8V16L16 13.5V10.5Z" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round"/>`,
  F: `<path d="M5 7H14C15.1046 7 16 7.89543 16 9V15C16 16.1046 15.1046 17 14 17H5C3.89543 17 3 16.1046 3 15V9C3 7.89543 3.89543 7 5 7Z" fill="currentColor"/><path d="M16 10.5L21 8V16L16 13.5V10.5Z" fill="currentColor"/>`,
})

const PanelLeft = createIcon('PanelLeft', {
  O: `<path d="M6 3H18C19.6569 3 21 4.34315 21 6V18C21 19.6569 19.6569 21 18 21H6C4.34315 21 3 19.6569 3 18V6C3 4.34315 4.34315 3 6 3Z" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/><path d="M9 3V21" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/>`,
  F: `<path d="M6 3H18C19.6569 3 21 4.34315 21 6V18C21 19.6569 19.6569 21 18 21H6C4.34315 21 3 19.6569 3 18V6C3 4.34315 4.34315 3 6 3Z" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/><path d="M6 3H9V21H6C4.34315 21 3 19.6569 3 18V6C3 4.34315 4.34315 3 6 3Z" fill="currentColor"/>`,
})

const PanelTop = createIcon('PanelTop', {
  O: `<path d="M6 3H18C19.6569 3 21 4.34315 21 6V18C21 19.6569 19.6569 21 18 21H6C4.34315 21 3 19.6569 3 18V6C3 4.34315 4.34315 3 6 3Z" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/><path d="M3 9H21" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/>`,
  F: `<path d="M6 3H18C19.6569 3 21 4.34315 21 6V18C21 19.6569 19.6569 21 18 21H6C4.34315 21 3 19.6569 3 18V6C3 4.34315 4.34315 3 6 3Z" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/><path d="M6 3H18C19.6569 3 21 4.34315 21 6V9H3V6C3 4.34315 4.34315 3 6 3Z" fill="currentColor"/>`,
})

const PanelBottom = createIcon('PanelBottom', {
  O: `<path d="M6 3H18C19.6569 3 21 4.34315 21 6V18C21 19.6569 19.6569 21 18 21H6C4.34315 21 3 19.6569 3 18V6C3 4.34315 4.34315 3 6 3Z" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/><path d="M3 15H21" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/>`,
  F: `<path d="M6 3H18C19.6569 3 21 4.34315 21 6V18C21 19.6569 19.6569 21 18 21H6C4.34315 21 3 19.6569 3 18V6C3 4.34315 4.34315 3 6 3Z" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/><path d="M3 15H21V18C21 19.6569 19.6569 21 18 21H6C4.34315 21 3 19.6569 3 18V15Z" fill="currentColor"/>`,
})

const Table = createIcon('Table', {
  O: `<path d="M6 3H18C19.6569 3 21 4.34315 21 6V18C21 19.6569 19.6569 21 18 21H6C4.34315 21 3 19.6569 3 18V6C3 4.34315 4.34315 3 6 3Z" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/><path d="M3 9H21" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/><path d="M3 15H21" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/><path d="M9 9V21" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/>`,
  F: `<path d="M6 3H18C19.6569 3 21 4.34315 21 6V9H3V6C3 4.34315 4.34315 3 6 3Z" fill="currentColor"/><path d="M6 3H18C19.6569 3 21 4.34315 21 6V18C21 19.6569 19.6569 21 18 21H6C4.34315 21 3 19.6569 3 18V6C3 4.34315 4.34315 3 6 3Z" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/><path d="M3 15H21" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/><path d="M9 9V21" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/>`,
})

const HOST_SURFACE_GLYPHS = Object.freeze(
  {
    'host:archive': ArchiveBox,
    'host:bell': Bell,
    'host:bolt': Bolt,
    'host:chat': Chat,
    'host:chevron-right': ChevronRight,
    'host:cluster': Server2,
    'host:delete': Trash2,
    'host:dice': Dice,
    'host:download': Download2,
    'host:edit': Edit,
    'host:eye': Eye,
    'host:eye-off': EyeOff,
    'host:file': File,
    'host:filter': Filter,
    'host:fit': Frame,
    'host:folder-open': FolderOpen,
    'host:fullscreen': Maximize,
    'host:globe': Globe,
    'host:hierarchy': DiagramTree,
    'host:home': Home,
    'host:layout': Layout,
    'host:link': Link,
    'host:log-out': Logout4,
    'host:loader': Loader,
    'host:log-in': Login,
    'host:marketplace': Shop,
    'host:model-services': ServerCloud,
    'host:monitor': Monitor,
    'host:moon': Moon,
    'host:nodes': Nodes,
    'host:panel-bottom': PanelBottom,
    'host:panel-left': PanelLeft,
    'host:panel-top': PanelTop,
    'host:people': People,
    'host:pin': PinTack,
    'host:pinned': PinTack,
    'host:people-search': UserSearch,
    'host:restore': ArchiveUp,
    'host:search': Search,
    'host:shield-check': ShieldCheck,
    'host:sidebar-collapse': SidebarLeft,
    'host:sidebar-expand': SidebarRight,
    'host:sun': Sun,
    'host:table': Table,
    'host:user': User,
    'host:video-record': VideoRecord,
  } as const satisfies Readonly<Record<BuiltinHostSurfaceIconKey, IconFunction>>,
)

const numberPattern = '[-+]?(?:\\d*\\.\\d+|\\d+\\.?)(?:[eE][-+]?\\d+)?'
const tokenPattern = new RegExp(`[A-Za-z]|${numberPattern}`, 'g')

function pathCommands(source: string): readonly NormalizedVectorCommand[] {
  const tokens = source.match(tokenPattern) ?? []
  const commands: NormalizedVectorCommand[] = []
  let index = 0
  let operation = ''
  let x = 0
  let y = 0
  let startX = 0
  let startY = 0
  let lastCubicX = 0
  let lastCubicY = 0
  let lastQuadraticX = 0
  let lastQuadraticY = 0
  let previous = ''
  const number = (): number => {
    const token = tokens[index++]
    if (token === undefined || /^[A-Za-z]$/.test(token)) throw new Error('invalid Reicon path operand')
    const value = Number(token)
    if (!Number.isFinite(value)) throw new Error('invalid Reicon path number')
    return value
  }
  const point = (relative: boolean): readonly [number, number] => {
    const nextX = number()
    const nextY = number()
    return relative ? [x + nextX, y + nextY] : [nextX, nextY]
  }
  while (index < tokens.length) {
    if (/^[A-Za-z]$/.test(tokens[index]!)) operation = tokens[index++]!
    if (operation === '') throw new Error('Reicon path lacks an operation')
    const relative = operation === operation.toLowerCase()
    const upper = operation.toUpperCase()
    if (upper === 'Z') {
      commands.push({ op: 'close' })
      x = startX
      y = startY
      previous = upper
      operation = ''
      continue
    }
    if (upper === 'M' || upper === 'L') {
      const [nextX, nextY] = point(relative)
      x = nextX
      y = nextY
      const move = upper === 'M' && (commands.length === 0 || previous === 'Z')
      commands.push({ op: move ? 'move' : 'line', x, y })
      if (move) {
        startX = x
        startY = y
        operation = relative ? 'l' : 'L'
      }
    } else if (upper === 'H') {
      const next = number()
      x = relative ? x + next : next
      commands.push({ op: 'line', x, y })
    } else if (upper === 'V') {
      const next = number()
      y = relative ? y + next : next
      commands.push({ op: 'line', x, y })
    } else if (upper === 'C') {
      const [x1, y1] = point(relative)
      const [x2, y2] = point(relative)
      const [nextX, nextY] = point(relative)
      commands.push({ op: 'cubic', x1, y1, x2, y2, x: nextX, y: nextY })
      lastCubicX = x2
      lastCubicY = y2
      x = nextX
      y = nextY
    } else if (upper === 'S') {
      const x1 = previous === 'C' || previous === 'S' ? (2 * x) - lastCubicX : x
      const y1 = previous === 'C' || previous === 'S' ? (2 * y) - lastCubicY : y
      const [x2, y2] = point(relative)
      const [nextX, nextY] = point(relative)
      commands.push({ op: 'cubic', x1, y1, x2, y2, x: nextX, y: nextY })
      lastCubicX = x2
      lastCubicY = y2
      x = nextX
      y = nextY
    } else if (upper === 'Q') {
      const [x1, y1] = point(relative)
      const [nextX, nextY] = point(relative)
      commands.push({ op: 'quadratic', x1, y1, x: nextX, y: nextY })
      lastQuadraticX = x1
      lastQuadraticY = y1
      x = nextX
      y = nextY
    } else if (upper === 'T') {
      const x1 = previous === 'Q' || previous === 'T' ? (2 * x) - lastQuadraticX : x
      const y1 = previous === 'Q' || previous === 'T' ? (2 * y) - lastQuadraticY : y
      const [nextX, nextY] = point(relative)
      commands.push({ op: 'quadratic', x1, y1, x: nextX, y: nextY })
      lastQuadraticX = x1
      lastQuadraticY = y1
      x = nextX
      y = nextY
    } else {
      throw new Error(`unsupported private Reicon path operation: ${operation}`)
    }
    previous = upper
  }
  return commands
}

function attributes(source: string): Readonly<Record<string, string>> {
  const result: Record<string, string> = {}
  for (const match of source.matchAll(/([A-Za-z][\w:-]*)="([^"]*)"/g)) result[match[1]!] = match[2]!
  return result
}

function splitSubpaths(commands: readonly NormalizedVectorCommand[]): readonly (readonly NormalizedVectorCommand[])[] {
  const groups: NormalizedVectorCommand[][] = []
  let current: NormalizedVectorCommand[] = []
  for (const command of commands) {
    if (command.op === 'move' && current.length > 0) {
      groups.push(current)
      current = []
    }
    current.push(command)
    if (command.op === 'close') {
      groups.push(current)
      current = []
    }
  }
  if (current.length > 0) groups.push(current)
  return groups
}

/*
 * Protocol v1 deliberately permits only a final close command. Reicon outline
 * glyphs commonly encode their visible stroke as one evenodd compound fill:
 * an outer contour followed by one or more inner contours. Splitting those
 * contours into independent filled paths destroys the holes and makes the
 * regular glyph look solid. Filled contours are implicitly closed by SVG, so
 * removing only intermediate close commands preserves both the compound path
 * and the Protocol invariant without exposing source SVG/path data.
 */
function compoundFillCommands(commands: readonly NormalizedVectorCommand[]): readonly NormalizedVectorCommand[] {
  return commands.filter((command, index) => command.op !== 'close' || index === commands.length - 1)
}

function compileFragment(fragment: string): NormalizedVectorDescriptor {
  const paths: NormalizedVectorPath[] = []
  for (const match of fragment.matchAll(/<path\b([^>]*)\/?>(?:<\/path>)?/g)) {
    const attrs = attributes(match[1] ?? '')
    if (attrs.d === undefined) throw new Error('Reicon path lacks geometry')
    const commands = pathCommands(attrs.d)
    if (attrs.fill !== undefined && attrs.fill !== 'none') {
      paths.push({
        paint: 'fill',
        ...(attrs['fill-rule'] === undefined ? {} : { fillRule: attrs['fill-rule'] as 'nonzero' | 'evenodd' }),
        ...(attrs.opacity === undefined ? {} : { opacity: Number(attrs.opacity) }),
        commands: compoundFillCommands(commands),
      })
    } else {
      for (const subpath of splitSubpaths(commands)) {
        paths.push({
          paint: 'stroke',
          strokeWidth: Number(attrs['stroke-width'] ?? 1.5),
          lineCap: (attrs['stroke-linecap'] ?? 'butt') as 'butt' | 'round' | 'square',
          lineJoin: (attrs['stroke-linejoin'] ?? 'miter') as 'miter' | 'round' | 'bevel',
          ...(attrs.opacity === undefined ? {} : { opacity: Number(attrs.opacity) }),
          commands: subpath,
        })
      }
    }
  }
  for (const match of fragment.matchAll(/<polyline\b([^>]*)\/?>(?:<\/polyline>)?/g)) {
    const attrs = attributes(match[1] ?? '')
    const values = (attrs.points ?? '').trim().split(/[\s,]+/).filter(Boolean).map(Number)
    if (values.length < 4 || values.length % 2 !== 0 || values.some(value => !Number.isFinite(value))) {
      throw new Error('Reicon polyline lacks valid geometry')
    }
    const commands: NormalizedVectorCommand[] = []
    for (let index = 0; index < values.length; index += 2) {
      commands.push({
        op: index === 0 ? 'move' : 'line',
        x: values[index]!,
        y: values[index + 1]!,
      })
    }
    paths.push({
      paint: 'stroke',
      strokeWidth: Number(attrs['stroke-width'] ?? 1.5),
      lineCap: (attrs['stroke-linecap'] ?? 'butt') as 'butt' | 'round' | 'square',
      lineJoin: (attrs['stroke-linejoin'] ?? 'miter') as 'miter' | 'round' | 'bevel',
      ...(attrs.opacity === undefined ? {} : { opacity: Number(attrs.opacity) }),
      commands,
    })
  }
  for (const match of fragment.matchAll(/<circle\b([^>]*)\/?>(?:<\/circle>)?/g)) {
    const attrs = attributes(match[1] ?? '')
    const cx = Number(attrs.cx ?? 0)
    const cy = Number(attrs.cy ?? 0)
    const r = Number(attrs.r)
    if (!Number.isFinite(cx) || !Number.isFinite(cy) || !Number.isFinite(r) || r <= 0) {
      throw new Error('Reicon circle lacks valid geometry')
    }
    const k = r * 0.5522847498307936
    const commands: NormalizedVectorCommand[] = [
      { op: 'move', x: cx, y: cy - r },
      { op: 'cubic', x1: cx + k, y1: cy - r, x2: cx + r, y2: cy - k, x: cx + r, y: cy },
      { op: 'cubic', x1: cx + r, y1: cy + k, x2: cx + k, y2: cy + r, x: cx, y: cy + r },
      { op: 'cubic', x1: cx - k, y1: cy + r, x2: cx - r, y2: cy + k, x: cx - r, y: cy },
      { op: 'cubic', x1: cx - r, y1: cy - k, x2: cx - k, y2: cy - r, x: cx, y: cy - r },
      { op: 'close' },
    ]
    if (attrs.fill !== undefined && attrs.fill !== 'none') {
      paths.push({
        paint: 'fill',
        ...(attrs.opacity === undefined ? {} : { opacity: Number(attrs.opacity) }),
        commands,
      })
    } else {
      paths.push({
        paint: 'stroke',
        strokeWidth: Number(attrs['stroke-width'] ?? 1.5),
        lineCap: (attrs['stroke-linecap'] ?? 'butt') as 'butt' | 'round' | 'square',
        lineJoin: (attrs['stroke-linejoin'] ?? 'miter') as 'miter' | 'round' | 'bevel',
        ...(attrs.opacity === undefined ? {} : { opacity: Number(attrs.opacity) }),
        commands,
      })
    }
  }
  for (const match of fragment.matchAll(/<line\b([^>]*)\/?>(?:<\/line>)?/g)) {
    const attrs = attributes(match[1] ?? '')
    const x1 = Number(attrs.x1)
    const y1 = Number(attrs.y1)
    const x2 = Number(attrs.x2)
    const y2 = Number(attrs.y2)
    if (!Number.isFinite(x1) || !Number.isFinite(y1) || !Number.isFinite(x2) || !Number.isFinite(y2)) {
      throw new Error('Reicon line lacks valid geometry')
    }
    paths.push({
      paint: 'stroke',
      strokeWidth: Number(attrs['stroke-width'] ?? 1.5),
      lineCap: (attrs['stroke-linecap'] ?? 'butt') as 'butt' | 'round' | 'square',
      lineJoin: (attrs['stroke-linejoin'] ?? 'miter') as 'miter' | 'round' | 'bevel',
      ...(attrs.opacity === undefined ? {} : { opacity: Number(attrs.opacity) }),
      commands: [
        { op: 'move', x: x1, y: y1 },
        { op: 'line', x: x2, y: y2 },
      ],
    })
  }
  for (const match of fragment.matchAll(/<ellipse\b([^>]*)\/?>(?:<\/ellipse>)?/g)) {
    const attrs = attributes(match[1] ?? '')
    const cx = Number(attrs.cx ?? 0)
    const cy = Number(attrs.cy ?? 0)
    const rx = Number(attrs.rx)
    const ry = Number(attrs.ry)
    if (
      !Number.isFinite(cx) || !Number.isFinite(cy) || !Number.isFinite(rx) || !Number.isFinite(ry) || rx <= 0 || ry <= 0
    ) {
      throw new Error('Reicon ellipse lacks valid geometry')
    }
    const kx = rx * 0.5522847498307936
    const ky = ry * 0.5522847498307936
    const commands: NormalizedVectorCommand[] = [
      { op: 'move', x: cx, y: cy - ry },
      { op: 'cubic', x1: cx + kx, y1: cy - ry, x2: cx + rx, y2: cy - ky, x: cx + rx, y: cy },
      { op: 'cubic', x1: cx + rx, y1: cy + ky, x2: cx + kx, y2: cy + ry, x: cx, y: cy + ry },
      { op: 'cubic', x1: cx - kx, y1: cy + ry, x2: cx - rx, y2: cy + ky, x: cx - rx, y: cy },
      { op: 'cubic', x1: cx - rx, y1: cy - ky, x2: cx - kx, y2: cy - ry, x: cx, y: cy - ry },
      { op: 'close' },
    ]
    if (attrs.fill !== undefined && attrs.fill !== 'none') {
      paths.push({
        paint: 'fill',
        ...(attrs.opacity === undefined ? {} : { opacity: Number(attrs.opacity) }),
        commands,
      })
    } else {
      paths.push({
        paint: 'stroke',
        strokeWidth: Number(attrs['stroke-width'] ?? 1.5),
        lineCap: (attrs['stroke-linecap'] ?? 'butt') as 'butt' | 'round' | 'square',
        lineJoin: (attrs['stroke-linejoin'] ?? 'miter') as 'miter' | 'round' | 'bevel',
        ...(attrs.opacity === undefined ? {} : { opacity: Number(attrs.opacity) }),
        commands,
      })
    }
  }
  for (const match of fragment.matchAll(/<rect\b([^>]*)\/?>(?:<\/rect>)?/g)) {
    const attrs = attributes(match[1] ?? '')
    const x = Number(attrs.x ?? 0)
    const y = Number(attrs.y ?? 0)
    const width = Number(attrs.width)
    const height = Number(attrs.height)
    if (
      !Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(width) || !Number.isFinite(height) || width <= 0
      || height <= 0
    ) {
      throw new Error('Reicon rect lacks valid geometry')
    }
    const rawRx = attrs.rx !== undefined ? Number(attrs.rx) : attrs.ry !== undefined ? Number(attrs.ry) : 0
    const rawRy = attrs.ry !== undefined ? Number(attrs.ry) : rawRx
    const rx = Math.max(0, Math.min(Number.isFinite(rawRx) ? rawRx : 0, width / 2))
    const ry = Math.max(0, Math.min(Number.isFinite(rawRy) ? rawRy : 0, height / 2))
    const commands: NormalizedVectorCommand[] = rx === 0 && ry === 0
      ? [
        { op: 'move', x, y },
        { op: 'line', x: x + width, y },
        { op: 'line', x: x + width, y: y + height },
        { op: 'line', x, y: y + height },
        { op: 'close' },
      ]
      : (() => {
        const kx = rx * 0.5522847498307936
        const ky = ry * 0.5522847498307936
        return [
          { op: 'move', x: x + rx, y },
          { op: 'line', x: x + width - rx, y },
          { op: 'cubic', x1: x + width - rx + kx, y1: y, x2: x + width, y2: y + ry - ky, x: x + width, y: y + ry },
          { op: 'line', x: x + width, y: y + height - ry },
          {
            op: 'cubic',
            x1: x + width,
            y1: y + height - ry + ky,
            x2: x + width - rx + kx,
            y2: y + height,
            x: x + width - rx,
            y: y + height,
          },
          { op: 'line', x: x + rx, y: y + height },
          { op: 'cubic', x1: x + rx - kx, y1: y + height, x2: x, y2: y + height - ry + ky, x, y: y + height - ry },
          { op: 'line', x, y: y + ry },
          { op: 'cubic', x1: x, y1: y + ry - ky, x2: x + rx - kx, y2: y, x: x + rx, y },
          { op: 'close' },
        ]
      })()
    if (attrs.fill !== undefined && attrs.fill !== 'none') {
      paths.push({
        paint: 'fill',
        ...(attrs.opacity === undefined ? {} : { opacity: Number(attrs.opacity) }),
        commands,
      })
    } else {
      paths.push({
        paint: 'stroke',
        strokeWidth: Number(attrs['stroke-width'] ?? 1.5),
        lineCap: (attrs['stroke-linecap'] ?? 'butt') as 'butt' | 'round' | 'square',
        lineJoin: (attrs['stroke-linejoin'] ?? 'miter') as 'miter' | 'round' | 'bevel',
        ...(attrs.opacity === undefined ? {} : { opacity: Number(attrs.opacity) }),
        commands,
      })
    }
  }
  for (const match of fragment.matchAll(/<polygon\b([^>]*)\/?>(?:<\/polygon>)?/g)) {
    const attrs = attributes(match[1] ?? '')
    const values = (attrs.points ?? '').trim().split(/[\s,]+/).filter(Boolean).map(Number)
    if (values.length < 6 || values.length % 2 !== 0 || values.some(value => !Number.isFinite(value))) {
      throw new Error('Reicon polygon lacks valid geometry')
    }
    const commands: NormalizedVectorCommand[] = []
    for (let index = 0; index < values.length; index += 2) {
      commands.push({
        op: index === 0 ? 'move' : 'line',
        x: values[index]!,
        y: values[index + 1]!,
      })
    }
    commands.push({ op: 'close' })
    if (attrs.fill !== undefined && attrs.fill !== 'none') {
      paths.push({
        paint: 'fill',
        ...(attrs['fill-rule'] === undefined ? {} : { fillRule: attrs['fill-rule'] as 'nonzero' | 'evenodd' }),
        ...(attrs.opacity === undefined ? {} : { opacity: Number(attrs.opacity) }),
        commands,
      })
    } else {
      paths.push({
        paint: 'stroke',
        strokeWidth: Number(attrs['stroke-width'] ?? 1.5),
        lineCap: (attrs['stroke-linecap'] ?? 'butt') as 'butt' | 'round' | 'square',
        lineJoin: (attrs['stroke-linejoin'] ?? 'miter') as 'miter' | 'round' | 'bevel',
        ...(attrs.opacity === undefined ? {} : { opacity: Number(attrs.opacity) }),
        commands,
      })
    }
  }
  const descriptor: NormalizedVectorDescriptor = {
    format: 'cordisx.normalized-vector',
    formatVersion: 1,
    viewBox: { minX: 0, minY: 0, width: 24, height: 24 },
    paths,
  }
  if (!isNormalizedVectorDescriptor(descriptor)) {
    const shape = paths.map(path =>
      `${path.paint}:${path.commands.length}:${path.commands.map(command => command.op).join(',')}`
    ).join('|')
    throw new Error(`Reicon produced a non-conforming normalized descriptor (${shape})`)
  }
  return Object.freeze(descriptor)
}

const cache = new Map<string, NormalizedVectorDescriptor>()

function resolveReiconGlyphDescriptor(
  cacheKey: string,
  glyph: IconFunction,
  variant: IconVariant,
): NormalizedVectorDescriptor {
  const weight: IconWeight = variant === 'filled' ? 'Filled' : 'Outline'
  const weightedCacheKey = `${cacheKey}\0${weight}`
  const cached = cache.get(weightedCacheKey)
  if (cached !== undefined) return cached
  const sourceKey = weight === 'Filled' ? 'F' : 'O'
  const source = glyph.iconData[sourceKey] ?? glyph.iconData[Object.keys(glyph.iconData)[0]!]
  if (source === undefined) throw new Error(`Reicon has no ${weight} source for ${cacheKey}`)
  const descriptor = compileFragment(source)
  cache.set(weightedCacheKey, descriptor)
  return descriptor
}

/** Compile one exact Protocol tuple without exporting Reicon source geometry. */
export function resolveBuiltinReiconDescriptor(
  key: SemanticIconKey,
  variant: IconVariant,
  _state: IconState,
): NormalizedVectorDescriptor {
  return resolveReiconGlyphDescriptor(key, REICON_GLYPHS[key], variant)
}

/** Compile one Host surface token through the same normalized Reicon provider boundary. */
export function resolveBuiltinHostSurfaceIconDescriptor(
  key: BuiltinHostSurfaceIconKey,
  variant: IconVariant,
  _state: IconState,
): NormalizedVectorDescriptor {
  const effectiveVariant = key === 'host:loader' || key === 'host:pinned' ? 'filled' : variant
  return resolveReiconGlyphDescriptor(key, HOST_SURFACE_GLYPHS[key], effectiveVariant)
}

export function clearBuiltinReiconDescriptorCacheForTests(): void {
  cache.clear()
}

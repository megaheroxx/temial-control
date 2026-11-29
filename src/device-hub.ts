import { EventEmitter } from 'node:events'
import type { IncomingMessage } from 'node:http'
import type { Duplex } from 'node:stream'
import { WebSocketServer, type WebSocket } from 'ws'
import {
  bindStatusMessage, brewTeaMessage, parseDeviceMessage, remoteTeaMessage,
  DEFAULT_START_DELAY, MANUAL_TEA, type BindContent, type TeaDisplay, type BrewAction, type InfusionStep, type BrewRecipe, type BrewStatus, type DeviceStatus, type VersionInfo,
} from './protocol.ts'

export type DeviceState = {
  serialNumber: string
  connected: boolean
  connectedAt: number | null
  lastSeen: number
  deviceStatus: DeviceStatus | null
  brewStatus: BrewStatus | null
  brewStatusAt: number | null
  versions: VersionInfo | null
  lastBrew: (BrewRecipe & { sentAt: number }) | null
  /** Paused brew: from the device's phase, or from our own pause/resume until the device reports it. */
  paused: boolean
  /** Running multi-infusion brew: index of the current infusion (0-based) and total count. */
  session: (InfusionStep & { name: string }) | null
  /** A brew planned for later (timer); cleared once the device starts brewing or it is cancelled. */
  scheduled: { name: string, startsAt: number } | null
}

/** A brew that started; used for the history. */
export type BrewStart = {
  serialNumber: string
  name: string
  temperature: number | null
  duration: number | null
  volume: number | null
  infusion?: string
  source: 'app' | 'device'
  /** When brewing actually starts (later than now for a timer). */
  startsAt: number
}

export type LogEntry = {
  time: number
  serialNumber: string
  type: string
  detail?: unknown
}

const HEARTBEAT_MS = 30_000
/** A brew status older than this means the brew is over. */
const BREW_STALE_MS = 60_000
/** A brew status this soon after our own command belongs to that command. */
const COMMAND_MATCH_MS = 90_000
/**
 * A real Temial ignores remoteTea "cancel" while it is brewing; it only cancels from its pause screen.
 * Like the original app, a running brew is paused first and cancelled once the device reports
 * PHASE_PAUSED, or after this long if that report does not come.
 */
const CANCEL_AFTER_PAUSE_MS = 5_000
/**
 * Brew status phases as the original app names them:
 * 0 starting, 1 pre-wash, 2 heating, 3 steeping, 4 ready to dispense, 5 paused, 6 cancelled, 8 completed.
 */
const PHASE_PAUSED = 5
const PHASE_CANCELLED = 6
const PHASE_COMPLETED = 8
/** Device states as the original app names them: 0 ready, 1 brewing, 2 to 5 maintenance, 6 cancelling. */
const DEVICE_STATE_READY = 0
const DEVICE_STATE_CANCELLING = 6
/** After our own pause, resume or cancel, the device's phase may lag behind for this long. */
const PAUSE_SETTLE_MS = 5_000
const LOG_SIZE = 100

/**
 * Accepts WebSocket connections from Temial devices and keeps their latest state.
 * Emits 'device' (DeviceState) on every state change, 'log' (LogEntry) for every event,
 * 'brewStarted' (BrewStart) and 'brewEnded' (serialNumber, 'done' | 'cancelled') for the history.
 */
export class DeviceHub extends EventEmitter {
  readonly #wss = new WebSocketServer({ noServer: true })
  readonly #devices = new Map<string, DeviceState>()
  readonly #sockets = new Map<string, WebSocket>()
  readonly #log: LogEntry[] = []
  /** Full recipes (and how the device labels them) of running multi-infusion brews, keyed by serial number. */
  readonly #sessions = new Map<string, { recipe: BrewRecipe, display: TeaDisplay }>()
  /** Cancel commands waiting for the device to show its pause screen, keyed by serial number. */
  readonly #pendingCancels = new Map<string, { ws: WebSocket, timer: NodeJS.Timeout }>()
  /** When we last sent pause, resume or cancel, keyed by serial number. */
  readonly #pauseControlAt = new Map<string, number>()
  /** How long a cancel waits at most for the pause report; shorter in tests. */
  cancelAfterPauseMs = CANCEL_AFTER_PAUSE_MS
  /** How long the device's phase is ignored after our own pause, resume or cancel; shorter in tests. */
  pauseSettleMs = PAUSE_SETTLE_MS

  constructor() {
    super()
    this.#wss.on('connection', (ws, req) => this.#onConnection(ws, req))
  }

  handleUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer) {
    this.#wss.handleUpgrade(req, socket, head, (ws) => this.#wss.emit('connection', ws, req))
  }

  list(): DeviceState[] {
    return [...this.#devices.values()]
  }

  get(serialNumber: string): DeviceState | undefined {
    return this.#devices.get(serialNumber)
  }

  recentLog(): LogEntry[] {
    return [...this.#log]
  }

  /** Sends a brew command (first infusion of the recipe). Returns false if the device is not connected. */
  brew(serialNumber: string, recipe: BrewRecipe, startInSeconds = DEFAULT_START_DELAY, display = MANUAL_TEA): boolean {
    const total = 1 + (recipe.infusions?.length ?? 0)
    if (!this.#sendBrew(serialNumber, recipe, { index: 0, total }, startInSeconds, display)) return false
    if (total > 1) this.#sessions.set(serialNumber, { recipe, display })
    else this.#sessions.delete(serialNumber)
    return true
  }

  /** Starts the next infusion of a multi-infusion brew. */
  nextInfusion(serialNumber: string): 'sent' | 'no-session' | 'not-connected' {
    const { recipe, display } = this.#sessions.get(serialNumber) ?? {}
    const session = this.#devices.get(serialNumber)?.session
    if (!recipe || !session || session.index + 1 >= session.total) return 'no-session'
    const index = session.index + 1
    const step = recipe.infusions![index - 1]
    const infusion = { ...recipe, temperature: step.temperature, duration: step.duration, preWashTime: 0 }
    return this.#sendBrew(serialNumber, infusion, { index, total: session.total }, DEFAULT_START_DELAY, display) ? 'sent' : 'not-connected'
  }

  /** Ends a multi-infusion brew; the original app sent remoteTea "done" here. */
  finishInfusions(serialNumber: string): boolean {
    const ws = this.#sockets.get(serialNumber)
    const state = this.#devices.get(serialNumber)
    if (!ws || !state?.connected) return false
    ws.send(JSON.stringify(remoteTeaMessage(serialNumber, 'done')))
    this.#endSession(state)
    this.record(serialNumber, 'infusionsDone')
    this.emit('device', state)
    return true
  }

  #sendBrew(
    serialNumber: string,
    recipe: BrewRecipe,
    step: InfusionStep,
    startInSeconds = DEFAULT_START_DELAY,
    display = MANUAL_TEA,
  ): boolean {
    const ws = this.#sockets.get(serialNumber)
    const state = this.#devices.get(serialNumber)
    if (!ws || !state?.connected) return false

    this.#clearPendingCancel(serialNumber)
    ws.send(JSON.stringify(brewTeaMessage(serialNumber, recipe, step, startInSeconds, display)))
    const startsAt = Date.now() + startInSeconds * 1000
    state.scheduled = startInSeconds > DEFAULT_START_DELAY ? { name: recipe.name, startsAt } : null
    const { infusions: _infusions, ...single } = recipe
    state.lastBrew = { ...single, sentAt: Date.now() }
    state.paused = false
    state.session = step.total > 1 ? { ...step, name: recipe.name } : null
    const infusion = step.total > 1 ? `${step.index + 1}/${step.total}` : undefined
    this.record(serialNumber, 'brewCommand', infusion ? { ...single, infusion } : single)
    this.emit('brewStarted', {
      serialNumber, name: single.name, temperature: single.temperature, duration: single.duration,
      volume: single.volume, infusion, source: 'app', startsAt,
    } satisfies BrewStart)
    this.emit('device', state)
    return true
  }

  #endSession(state: DeviceState) {
    state.session = null
    this.#sessions.delete(state.serialNumber)
  }

  /** Cancels, pauses or resumes the running brew. Returns false if the device is not connected. */
  control(serialNumber: string, action: BrewAction): boolean {
    const ws = this.#sockets.get(serialNumber)
    const state = this.#devices.get(serialNumber)
    if (!ws || !state?.connected) return false

    this.#clearPendingCancel(serialNumber)
    if (action === 'cancel' && isBrewing(state) && !state.paused) {
      ws.send(JSON.stringify(remoteTeaMessage(serialNumber, 'pause')))
      this.record(serialNumber, 'brewControl', 'pause')
      const timer = setTimeout(() => this.#sendPendingCancel(serialNumber), this.cancelAfterPauseMs)
      this.#pendingCancels.set(serialNumber, { ws, timer })
    } else {
      ws.send(JSON.stringify(remoteTeaMessage(serialNumber, action)))
      this.record(serialNumber, 'brewControl', action)
    }
    state.paused = action === 'pause'
    this.#pauseControlAt.set(serialNumber, Date.now())
    if (action === 'cancel') {
      this.#endSession(state)
      state.scheduled = null
      this.emit('brewEnded', serialNumber, 'cancelled')
    }
    this.emit('device', state)
    return true
  }

  /** Sends the cancel that waited for the pause screen, if the device is still on the same connection. */
  #sendPendingCancel(serialNumber: string) {
    const pending = this.#pendingCancels.get(serialNumber)
    if (!pending) return
    this.#clearPendingCancel(serialNumber)
    if (this.#sockets.get(serialNumber) !== pending.ws) return
    pending.ws.send(JSON.stringify(remoteTeaMessage(serialNumber, 'cancel')))
    this.record(serialNumber, 'brewControl', 'cancel')
  }

  /** Marks the running brew as over; a cancelled brew also ends a multi-infusion session. */
  #endBrew(state: DeviceState, status: 'done' | 'cancelled', wasBrewing: boolean) {
    if (state.brewStatus) state.brewStatus = { ...state.brewStatus, remainingTotalTime: 0 }
    state.paused = false
    this.#clearPendingCancel(state.serialNumber)
    if (status === 'cancelled') this.#endSession(state)
    if (wasBrewing) this.emit('brewEnded', state.serialNumber, status)
  }

  #clearPendingCancel(serialNumber: string) {
    clearTimeout(this.#pendingCancels.get(serialNumber)?.timer)
    this.#pendingCancels.delete(serialNumber)
  }

  close() {
    for (const { timer } of this.#pendingCancels.values()) clearTimeout(timer)
    this.#pendingCancels.clear()
    for (const ws of this.#wss.clients) ws.terminate()
    this.#wss.close()
  }

  #onConnection(ws: WebSocket, req: IncomingMessage) {
    const url = new URL(req.url ?? '/', 'http://device')
    let serialNumber = url.searchParams.get('deviceId') || null
    if (serialNumber) this.#attach(serialNumber, ws)

    let alive = true
    ws.on('pong', () => { alive = true })
    const heartbeat = setInterval(() => {
      if (!alive) return ws.terminate()
      alive = false
      ws.ping()
    }, HEARTBEAT_MS)

    ws.on('error', (err) => console.error('device socket error', serialNumber, err.message))

    ws.on('message', (data) => {
      const message = parseDeviceMessage(data.toString())
      if (!message) {
        this.record(serialNumber ?? '?', 'invalid', data.toString().slice(0, 200))
        return
      }
      if (serialNumber !== message.serialNumber) {
        serialNumber = message.serialNumber
        this.#attach(serialNumber, ws)
      }
      this.#handleMessage(ws, message.serialNumber, message.op, message.content)
    })

    ws.on('close', () => {
      clearInterval(heartbeat)
      if (!serialNumber || this.#sockets.get(serialNumber) !== ws) return
      this.#sockets.delete(serialNumber)
      const state = this.#devices.get(serialNumber)
      if (state) {
        state.connected = false
        state.connectedAt = null
        this.record(serialNumber, 'disconnected')
        this.emit('device', state)
      }
    })
  }

  #attach(serialNumber: string, ws: WebSocket) {
    const previous = this.#sockets.get(serialNumber)
    if (previous && previous !== ws) previous.terminate()
    this.#sockets.set(serialNumber, ws)

    const state = this.#state(serialNumber)
    state.connected = true
    state.connectedAt = Date.now()
    this.record(serialNumber, 'connected')
    this.emit('device', state)
  }

  #handleMessage(ws: WebSocket, serialNumber: string, op: string, content: unknown) {
    const state = this.#state(serialNumber)

    switch (op) {
      case 'bind': {
        const { code } = (content ?? {}) as Partial<BindContent>
        if (typeof code === 'string') {
          ws.send(JSON.stringify(bindStatusMessage(serialNumber, code, 'BOUND')))
        }
        this.record(serialNumber, 'bind')
        break
      }
      case 'checkUpdate':
        state.versions = content as VersionInfo
        this.record(serialNumber, 'checkUpdate', content)
        break
      case 'deviceStatus': {
        const status = content as DeviceStatus
        state.deviceStatus = status
        // The device left its brewing state: cancelled at the Temial, or over without a final report.
        if (isBrewing(state)) {
          if (status?.deviceState === DEVICE_STATE_CANCELLING) this.#endBrew(state, 'cancelled', true)
          else if (status?.deviceState === DEVICE_STATE_READY) this.#endBrew(state, 'done', true)
        }
        this.record(serialNumber, 'deviceStatus')
        break
      }
      case 'brewStatus': {
        const brew = content as BrewStatus
        const wasBrewing = isBrewing(state)
        const ended = brew?.phase === PHASE_CANCELLED || brew?.phase === PHASE_COMPLETED
        // A timer brew starts long after the command, so it counts as ours while it is scheduled.
        const fromCommand = state.scheduled !== null
          || (state.lastBrew !== null && Date.now() - state.lastBrew.sentAt < COMMAND_MATCH_MS)
        if (brew?.remainingTotalTime > 0 && !ended) state.scheduled = null
        // A brew we did not start: someone pressed start at the Temial itself.
        if (!wasBrewing && !fromCommand && !ended && brew?.remainingTotalTime > 0) {
          this.emit('brewStarted', {
            serialNumber,
            // No name: clients show their own label for brews started at the device.
            name: '',
            temperature: typeof brew.temperature === 'number' ? Math.round(brew.temperature) : null,
            duration: brew.estimatedTimeBrewing ?? null,
            volume: null,
            source: 'device',
            startsAt: Date.now(),
          } satisfies BrewStart)
        }
        state.brewStatus = brew
        state.brewStatusAt = Date.now()
        // Cancelled or completed at the Temial itself: the brew is over even if time was left.
        if (ended) {
          // The device also reports "completed" at the end of a cancel; then it is still in its cancelling state.
          const cancelled = brew.phase === PHASE_CANCELLED || state.deviceStatus?.deviceState === DEVICE_STATE_CANCELLING
          this.#endBrew(state, cancelled ? 'cancelled' : 'done', wasBrewing)
          this.record(serialNumber, 'brewStatus')
          break
        }
        if (brew?.phase === PHASE_PAUSED) this.#sendPendingCancel(serialNumber)
        // Follow the device, also when it was paused or resumed at the Temial itself.
        if (typeof brew?.phase === 'number' && Date.now() - (this.#pauseControlAt.get(serialNumber) ?? 0) > this.pauseSettleMs) {
          state.paused = brew.phase === PHASE_PAUSED
        }
        this.record(serialNumber, 'brewStatus')
        break
      }
      case 'brewingComplete':
        // Sent by the device when a brew ends; mark it finished right away instead of waiting for staleness.
        if (state.brewStatus) state.brewStatus = { ...state.brewStatus, remainingTotalTime: 0 }
        state.paused = false
        this.record(serialNumber, 'brewingComplete', content)
        this.emit('brewEnded', serialNumber, 'done')
        break
      case 'messageCountRequest':
        break
      default:
        this.record(serialNumber, 'unhandled:' + op, content)
    }

    this.emit('device', state)
  }

  #state(serialNumber: string): DeviceState {
    let state = this.#devices.get(serialNumber)
    if (!state) {
      state = {
        serialNumber,
        connected: false,
        connectedAt: null,
        lastSeen: Date.now(),
        deviceStatus: null,
        brewStatus: null,
        brewStatusAt: null,
        versions: null,
        lastBrew: null,
        paused: false,
        session: null,
        scheduled: null,
      }
      this.#devices.set(serialNumber, state)
    }
    state.lastSeen = Date.now()
    return state
  }

  /** Adds an entry to the event log (also used for setup progress). */
  record(serialNumber: string, type: string, detail?: unknown) {
    const entry: LogEntry = { time: Date.now(), serialNumber, type, detail }
    this.#log.push(entry)
    if (this.#log.length > LOG_SIZE) this.#log.shift()
    console.log(new Date(entry.time).toISOString(), serialNumber, type)
    this.emit('log', entry)
  }
}

/** True while the device reports a running brew that is not stale. */
function isBrewing(state: DeviceState): boolean {
  return Boolean(state.brewStatus && state.brewStatus.remainingTotalTime > 0
    && Date.now() - (state.brewStatusAt ?? 0) < BREW_STALE_MS)
}

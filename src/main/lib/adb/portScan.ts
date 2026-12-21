import net from 'node:net'
import childProcess from 'node:child_process'
import isWindows from 'licia/isWindows'
import isMac from 'licia/isMac'

export interface IPortScanOptions {
  priorityPorts?: number[]
  excludePorts?: number[]
  concurrency?: number
  timeoutMs?: number
  maxOpen?: number
  maxDurationMs?: number
  onOpenPort?: (port: number) => Promise<boolean> | boolean
}

export function isIpv4(host: string): boolean {
  return /^\d{1,3}(?:\.\d{1,3}){3}$/.test(host)
}

export function isHostAlive(host: string): Promise<boolean> {
  if (!isIpv4(host)) {
    return Promise.resolve(false)
  }
  const args = isWindows
    ? ['-n', '1', '-w', '800', host]
    : isMac
      ? ['-c', '1', '-W', '1000', host]
      : ['-c', '1', '-W', '1', host]

  return new Promise((resolve) => {
    let settled = false
    let timer: ReturnType<typeof setTimeout> | undefined
    const finish = (value: boolean) => {
      if (!settled) {
        settled = true
        if (timer) {
          clearTimeout(timer)
        }
        resolve(value)
      }
    }
    try {
      const cp = childProcess.spawn('ping', args, {
        shell: false,
        windowsHide: true,
        stdio: 'ignore',
      })
      timer = setTimeout(() => {
        try {
          cp.kill()
        } catch {
          // ignore kill errors
        }
        finish(true)
      }, 2500)
      cp.on('error', () => finish(true))
      cp.on('close', (code) => finish(code === 0))
    } catch {
      finish(true)
    }
  })
}

export function probeTcpPort(
  host: string,
  port: number,
  timeoutMs = 180
): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = new net.Socket()
    let settled = false
    const done = (ok: boolean) => {
      if (!settled) {
        settled = true
        socket.removeAllListeners()
        socket.destroy()
        resolve(ok)
      }
    }
    socket.setTimeout(timeoutMs)
    socket.once('connect', () => done(true))
    socket.once('timeout', () => done(false))
    socket.once('error', () => done(false))
    socket.connect({ host, port })
  })
}

function buildPortList(
  priorityPorts: number[],
  excludePorts: number[]
): number[] {
  const excluded = new Set(excludePorts)
  const seen = new Set<number>()
  const ports: number[] = []

  const push = (port: number) => {
    if (
      !Number.isInteger(port) ||
      port < 1 ||
      port > 65535 ||
      excluded.has(port) ||
      seen.has(port)
    ) {
      return
    }
    seen.add(port)
    ports.push(port)
  }

  for (const p of priorityPorts) {
    push(p)
  }
  push(5555)

  for (let p = 32768; p <= 45999; p++) {
    push(p)
  }
  for (let p = 46000; p <= 60999; p++) {
    push(p)
  }
  for (let p = 30000; p <= 32767; p++) {
    push(p)
  }

  return ports
}

export async function scanAdbPortsOnHost(
  host: string,
  options: IPortScanOptions = {}
): Promise<number[]> {
  if (!isIpv4(host)) {
    return []
  }
  const {
    priorityPorts = [],
    excludePorts = [],
    concurrency = 250,
    timeoutMs = 180,
    maxOpen = 3,
    maxDurationMs = 12_000,
    onOpenPort,
  } = options

  const ports = buildPortList(priorityPorts, excludePorts)
  const openPorts: number[] = []
  const deadline = Date.now() + maxDurationMs
  let nextIndex = 0
  let aborted = false

  async function worker() {
    while (
      !aborted &&
      openPorts.length < maxOpen &&
      Date.now() < deadline &&
      nextIndex < ports.length
    ) {
      const port = ports[nextIndex++]
      const ok = await probeTcpPort(host, port, timeoutMs)
      if (!ok || aborted) {
        continue
      }
      openPorts.push(port)
      if (onOpenPort) {
        try {
          const stop = await onOpenPort(port)
          if (stop) {
            aborted = true
            return
          }
        } catch {
          // continue scanning other open ports
        }
      }
    }
  }

  const workerCount = Math.max(1, Math.min(concurrency, ports.length))
  const workers: Promise<void>[] = []
  for (let i = 0; i < workerCount; i++) {
    workers.push(worker())
  }
  await Promise.all(workers)
  return openPorts
}

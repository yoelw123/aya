import os from 'node:os'
import multicastDns from 'multicast-dns'
import trim from 'licia/trim'
import toNum from 'licia/toNum'
import sleep from 'licia/sleep'
import log from 'share/common/log'
import { spawnAdb } from './base'

const logger = log('mdns')

export interface IMdnsService {
  name: string
  type: string
  host: string
  port: number
  source: 'mdns' | 'adb' | 'both'
}

export interface MdnsBrowser {
  queryNow: () => void
  getServices: () => IMdnsService[]
  stop: () => void
}

interface SrvEntry {
  name: string
  type: string
  targetLower: string
  port: number
  fallbackIp?: string
  updatedAt: number
}

interface HostIpEntry {
  ipv4?: string
  ipv6?: string
}

interface DnsRecordLike {
  name?: string
  type?: string
  data?: unknown
}

interface SrvDataLike {
  target?: string
  port?: number
}

export function normalizeMdnsHost(host: string): string {
  const cleaned = trim(host)
  if (cleaned.startsWith('[') && cleaned.endsWith(']')) {
    return cleaned.slice(1, -1)
  }
  return cleaned
}

export function formatAdbTarget(host: string, port: number): string {
  const normalized = normalizeMdnsHost(host)
  if (normalized.includes(':')) {
    return `[${normalized}]:${port}`
  }
  return `${normalized}:${port}`
}

export function extractSerialFromMdnsName(name: string): string {
  const match = trim(name).match(/^adb-(.+)-[A-Za-z0-9]{4,8}$/)
  return match ? match[1] : ''
}

function normalizeServiceType(type: string): string {
  return trim(type)
    .toLowerCase()
    .replace(/\.$/, '')
    .replace(/\.local$/i, '')
}

function stripTrailingDot(value: string): string {
  return trim(value).replace(/\.$/, '')
}

function isLinkLocalIpv6(ip: string): boolean {
  return /^fe80:/i.test(normalizeMdnsHost(ip))
}

function isUsableIpv4(ip: string): boolean {
  return (
    /^\d{1,3}(?:\.\d{1,3}){3}$/.test(ip) &&
    !ip.startsWith('127.') &&
    !ip.startsWith('169.254.')
  )
}

export function parseAdbMdnsOutput(stdout: string): IMdnsService[] {
  const services: IMdnsService[] = []
  const re =
    /^(\S+)\s+(_adb(?:-tls-(?:pairing|connect))?\._tcp)(?:\.local)?\.?\s+(\[[^\]]+\]|\S+):(\d+)/i

  for (const rawLine of stdout.split(/\r?\n/)) {
    const line = trim(rawLine)
    if (!line || /^list of discovered/i.test(line)) {
      continue
    }
    const match = line.match(re)
    if (!match) {
      continue
    }
    const serviceType = normalizeServiceType(match[2])
    let instanceName = stripTrailingDot(match[1])
    if (instanceName.toLowerCase().endsWith(`.${serviceType}.local`)) {
      instanceName = instanceName.slice(0, -(serviceType.length + 7))
    } else if (instanceName.toLowerCase().endsWith(`.${serviceType}`)) {
      instanceName = instanceName.slice(0, -(serviceType.length + 1))
    }
    const host = normalizeMdnsHost(match[3])
    const port = toNum(match[4])
    if (instanceName && host && port > 0) {
      services.push({
        name: instanceName,
        type: serviceType,
        host,
        port,
        source: 'adb',
      })
    }
  }
  return services
}

export async function getAdbMdnsServices(): Promise<IMdnsService[]> {
  try {
    const { stdout, stderr, code } = await spawnAdb(['mdns', 'services'])
    if (code !== 0) {
      logger.warn(
        'adb mdns services failed',
        `exit=${code}`,
        trim(stderr || stdout)
      )
      return []
    }
    return parseAdbMdnsOutput(stdout)
  } catch (err) {
    logger.warn('adb mdns services error', err)
    return []
  }
}

function getLocalIpv4Interfaces(): { active: string[]; allIps: Set<string> } {
  const active: string[] = []
  const allIps = new Set<string>()
  const interfaces = os.networkInterfaces()

  for (const addrs of Object.values(interfaces)) {
    if (!addrs) {
      continue
    }
    for (const addr of addrs) {
      allIps.add(normalizeMdnsHost(addr.address))
      const isIpv4 = addr.family === 'IPv4' || String(addr.family) === '4'
      if (isIpv4 && !addr.internal && isUsableIpv4(addr.address)) {
        active.push(addr.address)
      }
    }
  }

  return { active, allIps }
}

export function startMdnsBrowser(serviceTypes: string[]): MdnsBrowser {
  const trackedTypes = new Set(serviceTypes.map(normalizeServiceType))
  const { active: ipv4Interfaces, allIps: localIps } = getLocalIpv4Interfaces()
  const srvMap = new Map<string, SrvEntry>()
  const hostIps = new Map<string, HostIpEntry>()
  const instances = new Set<ReturnType<typeof multicastDns>>()
  let stopped = false

  function sendQuery(
    instance: ReturnType<typeof multicastDns>,
    questions: Array<{ name: string; type: 'PTR' | 'SRV' | 'TXT' | 'A' | 'AAAA' }>
  ) {
    if (stopped || questions.length === 0) {
      return
    }
    try {
      instance.query({ questions })
    } catch (err) {
      logger.warn('mDNS query failed', err)
    }
  }

  function handleResponse(
    instance: ReturnType<typeof multicastDns>,
    packet: { answers?: DnsRecordLike[]; additionals?: DnsRecordLike[] },
    rinfo?: { address?: string }
  ) {
    if (stopped) {
      return
    }
    const records: DnsRecordLike[] = [
      ...(packet.answers || []),
      ...(packet.additionals || []),
    ]

    for (const rec of records) {
      if (!rec.name || !rec.type || rec.data === undefined) {
        continue
      }
      const nameClean = stripTrailingDot(rec.name)
      const nameLower = nameClean.toLowerCase()
      const recType = rec.type.toUpperCase()

      if (recType === 'A' && typeof rec.data === 'string') {
        const ip = normalizeMdnsHost(rec.data)
        if (isUsableIpv4(ip)) {
          const entry = hostIps.get(nameLower) || {}
          entry.ipv4 = ip
          hostIps.set(nameLower, entry)
        }
      } else if (recType === 'AAAA' && typeof rec.data === 'string') {
        const ip = normalizeMdnsHost(rec.data)
        const entry = hostIps.get(nameLower) || {}
        if (!entry.ipv6 || (!isLinkLocalIpv6(ip) && isLinkLocalIpv6(entry.ipv6))) {
          entry.ipv6 = ip
          hostIps.set(nameLower, entry)
        }
      } else if (recType === 'PTR' && typeof rec.data === 'string') {
        const baseType = normalizeServiceType(nameLower)
        if (trackedTypes.has(baseType)) {
          const ptrTarget = stripTrailingDot(rec.data)
          const ptrTargetLower = ptrTarget.toLowerCase()
          if (!srvMap.has(ptrTargetLower)) {
            sendQuery(instance, [
              { name: ptrTarget, type: 'SRV' },
              { name: ptrTarget, type: 'TXT' },
            ])
          }
        }
      } else if (recType === 'SRV' && rec.data && typeof rec.data === 'object') {
        const srv = rec.data as SrvDataLike
        if (!srv.target || !srv.port || srv.port <= 0) {
          continue
        }
        let matchedType = ''
        let instanceName = ''
        for (const t of trackedTypes) {
          const suffix = `.${t}.local`
          if (nameLower.endsWith(suffix)) {
            matchedType = t
            instanceName = nameClean.slice(0, -suffix.length)
            break
          }
        }
        if (!matchedType || !instanceName) {
          continue
        }
        const targetClean = stripTrailingDot(srv.target)
        const targetLower = targetClean.toLowerCase()
        const senderIp = rinfo?.address ? normalizeMdnsHost(rinfo.address) : ''
        const fallbackIp =
          senderIp && isUsableIpv4(senderIp) && !localIps.has(senderIp)
            ? senderIp
            : undefined

        const existing = srvMap.get(nameLower)
        srvMap.set(nameLower, {
          name: instanceName,
          type: matchedType,
          targetLower,
          port: srv.port,
          fallbackIp: fallbackIp || existing?.fallbackIp,
          updatedAt: Date.now(),
        })

        const ipEntry = hostIps.get(targetLower)
        if (!ipEntry?.ipv4) {
          sendQuery(instance, [{ name: targetClean, type: 'A' }])
        }
      }
    }
  }

  function createInstance(iface: string | undefined, port?: number) {
    if (stopped) {
      return
    }
    const opts: Record<string, unknown> = {
      loopback: true,
      reuseAddr: true,
    }
    if (iface) {
      opts.interface = iface
    }
    if (port !== undefined) {
      opts.port = port
    }

    let retriedEphemeral = false
    let instance: ReturnType<typeof multicastDns>
    try {
      instance = multicastDns(opts)
    } catch (err) {
      logger.warn('mDNS create failed', iface || 'default', err)
      if (port !== 0) {
        createInstance(iface, 0)
      }
      return
    }

    instances.add(instance)
    instance.on('response', (packet, rinfo) => {
      handleResponse(
        instance,
        packet as { answers?: DnsRecordLike[]; additionals?: DnsRecordLike[] },
        rinfo as { address?: string }
      )
    })
    instance.on('error', (err: NodeJS.ErrnoException) => {
      logger.warn('mDNS socket error', iface || 'default', err.code || err.message)
      if (
        !stopped &&
        !retriedEphemeral &&
        port !== 0 &&
        (err.code === 'EACCES' || err.code === 'EADDRINUSE')
      ) {
        retriedEphemeral = true
        instances.delete(instance)
        try {
          instance.destroy()
        } catch {
          // ignore destroy errors
        }
        createInstance(iface, 0)
      }
    })
  }

  if (ipv4Interfaces.length > 0) {
    for (const iface of ipv4Interfaces) {
      createInstance(iface)
    }
  } else {
    createInstance(undefined)
  }

  function queryNow() {
    if (stopped) {
      return
    }
    const questions = Array.from(trackedTypes).map((t) => ({
      name: `${t}.local`,
      type: 'PTR' as const,
    }))
    for (const instance of instances) {
      sendQuery(instance, questions)
    }
  }

  queryNow()
  const interval = setInterval(queryNow, 1500)

  function getServices(): IMdnsService[] {
    const result: IMdnsService[] = []
    for (const entry of srvMap.values()) {
      const ipEntry = hostIps.get(entry.targetLower)
      const host = ipEntry?.ipv4 || entry.fallbackIp || ipEntry?.ipv6
      if (host && entry.port > 0) {
        result.push({
          name: entry.name,
          type: entry.type,
          host,
          port: entry.port,
          source: 'mdns',
        })
      }
    }
    return result
  }

  function stop() {
    if (stopped) {
      return
    }
    stopped = true
    clearInterval(interval)
    for (const instance of instances) {
      try {
        instance.destroy()
      } catch {
        // ignore destroy errors
      }
    }
    instances.clear()
  }

  return { queryNow, getServices, stop }
}

export function mergeMdnsServices(
  mdnsList: IMdnsService[],
  adbList: IMdnsService[]
): IMdnsService[] {
  const map = new Map<string, IMdnsService>()

  const upsert = (svc: IMdnsService) => {
    const host = normalizeMdnsHost(svc.host)
    const key = `${svc.type.toLowerCase()}|${host.toLowerCase()}|${svc.port}`
    const existing = map.get(key)
    if (!existing) {
      map.set(key, { ...svc, host })
      return
    }
    const mergedSource: IMdnsService['source'] =
      existing.source === svc.source ? existing.source : 'both'
    map.set(key, {
      ...existing,
      name: svc.name.length > existing.name.length ? svc.name : existing.name,
      source: mergedSource,
    })
  }

  for (const svc of mdnsList) {
    upsert(svc)
  }
  for (const svc of adbList) {
    upsert(svc)
  }

  return Array.from(map.values())
}

export async function discoverMdnsServices(
  durationMs = 2500,
  serviceTypes = ['_adb-tls-connect._tcp', '_adb._tcp']
): Promise<IMdnsService[]> {
  const browser = startMdnsBrowser(serviceTypes)
  try {
    const firstWait = Math.min(1000, durationMs)
    await sleep(firstWait)
    browser.queryNow()
    const remaining = Math.max(0, durationMs - firstWait)
    const [, adbServices] = await Promise.all([
      sleep(remaining),
      getAdbMdnsServices(),
    ])
    const mdnsServices = browser.getServices()
    const merged = mergeMdnsServices(mdnsServices, adbServices)
    const allowed = new Set(serviceTypes.map(normalizeServiceType))
    return merged.filter((s) => allowed.has(s.type.toLowerCase()))
  } finally {
    browser.stop()
  }
}

import dgram from 'node:dgram'
import os from 'node:os'
import childProcess from 'node:child_process'
import dnsPacket from 'dns-packet'
import trim from 'licia/trim'
import toNum from 'licia/toNum'
import sleep from 'licia/sleep'
import log from 'share/common/log'
import { spawnAdb } from './base'

const logger = log('mdns')

const MDNS_ADDR = '224.0.0.251'
const DEFAULT_MDNS_PORT = 5353

export interface IMdnsService {
  name: string
  type: string
  host: string
  port: number
  source: 'mdns' | 'adb' | 'both'
}

export interface IMdnsDiagnostics {
  interfaces: string[]
  listenerReady: boolean
  querierCount: number
  unicastPeerCount: number
  packetsReceived: number
  servicesSeen: number
  adbMdnsStatus?: string
}

export interface MdnsBrowser {
  queryNow: () => void
  getServices: () => IMdnsService[]
  getDiagnostics: () => IMdnsDiagnostics
  stop: () => void
}

export interface IMdnsBrowserOptions {
  unicastPeers?: string[]
  queryPort?: number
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

interface QuerierSocket {
  iface: string
  subnetPrefix: string | null
  socket: dgram.Socket
  ready: boolean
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
  if (!/^\d{1,3}(?:\.\d{1,3}){3}$/.test(ip)) {
    return false
  }
  const parts = ip.split('.').map((p) => parseInt(p, 10))
  if (parts.some((n) => Number.isNaN(n) || n < 0 || n > 255)) {
    return false
  }
  if (parts[0] === 0 || parts[0] === 127 || parts[0] >= 224) {
    return false
  }
  if (parts[0] === 169 && parts[1] === 254) {
    return false
  }
  return true
}

function isValidIpv4(ip: string): boolean {
  if (!/^\d{1,3}(?:\.\d{1,3}){3}$/.test(ip)) {
    return false
  }
  const parts = ip.split('.').map((p) => parseInt(p, 10))
  return parts.every((n) => !Number.isNaN(n) && n >= 0 && n <= 255)
}

function getSubnetPrefix24(ip: string): string | null {
  if (!isUsableIpv4(ip)) {
    return null
  }
  const parts = ip.split('.')
  return `${parts[0]}.${parts[1]}.${parts[2]}.`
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

let adbMdnsRestartAttempted = false

export async function getAdbMdnsCheck(): Promise<string> {
  try {
    const { stdout, stderr } = await spawnAdb(['mdns', 'check'], 5000)
    const text = trim(stdout || stderr)
    return text || 'unavailable'
  } catch {
    return 'unavailable'
  }
}

export async function ensureAdbMdnsRunning(): Promise<string> {
  let status = await getAdbMdnsCheck()
  if (
    /mdns daemon version/i.test(status) ||
    process.env.ADB_MDNS === '0' ||
    adbMdnsRestartAttempted
  ) {
    return status
  }
  adbMdnsRestartAttempted = true
  logger.info('ADB mDNS not running, restarting ADB server once', status)
  try {
    await spawnAdb(['kill-server'], 5000)
    await sleep(300)
    await spawnAdb(['start-server'], 10_000)
    status = await getAdbMdnsCheck()
  } catch (err) {
    logger.warn('Failed to restart ADB server for mDNS', err)
  }
  return status
}

export async function getAdbMdnsServices(): Promise<IMdnsService[]> {
  try {
    const { stdout, stderr, code } = await spawnAdb(['mdns', 'services'], 5000)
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

export function parseArpOutput(stdout: string, localIpv4s: string[]): string[] {
  const localSet = new Set(localIpv4s.map(normalizeMdnsHost))
  const prefixes = new Set<string>()
  for (const ip of localSet) {
    const prefix = getSubnetPrefix24(ip)
    if (prefix) {
      prefixes.add(prefix)
    }
  }
  if (prefixes.size === 0) {
    return []
  }

  const found = new Set<string>()
  const ipRegex = /\b(\d{1,3}(?:\.\d{1,3}){3})\b/g
  let match: RegExpExecArray | null
  while ((match = ipRegex.exec(stdout)) !== null) {
    const ip = match[1]
    if (!isUsableIpv4(ip) || localSet.has(ip)) {
      continue
    }
    const lastOctet = parseInt(ip.split('.')[3], 10)
    if (lastOctet === 0 || lastOctet === 1 || lastOctet === 255) {
      continue
    }
    const prefix = getSubnetPrefix24(ip)
    if (prefix && prefixes.has(prefix)) {
      found.add(ip)
      if (found.size >= 32) {
        break
      }
    }
  }
  return Array.from(found)
}

export function getLanArpPeers(localIpv4s: string[]): Promise<string[]> {
  return new Promise((resolve) => {
    let stdout = ''
    let settled = false
    const finish = () => {
      if (!settled) {
        settled = true
        resolve(parseArpOutput(stdout, localIpv4s))
      }
    }
    try {
      const cp = childProcess.spawn('arp', ['-a'], {
        shell: false,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'ignore'],
      })
      const timer = setTimeout(() => {
        try {
          cp.kill()
        } catch {
          // ignore
        }
        finish()
      }, 2000)
      cp.stdout?.on('data', (chunk) => {
        stdout += chunk.toString()
      })
      cp.on('error', () => {
        clearTimeout(timer)
        finish()
      })
      cp.on('close', () => {
        clearTimeout(timer)
        finish()
      })
    } catch {
      finish()
    }
  })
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
        if (!active.includes(addr.address)) {
          active.push(addr.address)
        }
      }
    }
  }

  return { active, allIps }
}

function encodePtrQuery(serviceTypes: string[]): Buffer {
  return dnsPacket.encode({
    type: 'query',
    id: 0,
    flags: 0,
    questions: serviceTypes.map((t) => ({
      name: `${t}.local`,
      type: 'PTR' as const,
      class: 'IN' as const,
    })),
  })
}

function encodeQuestions(
  questions: Array<{ name: string; type: 'PTR' | 'SRV' | 'TXT' | 'A' | 'AAAA' }>
): Buffer {
  return dnsPacket.encode({
    type: 'query',
    id: 0,
    flags: 0,
    questions: questions.map((q) => ({
      name: q.name,
      type: q.type,
      class: 'IN' as const,
    })),
  })
}

export function startMdnsBrowser(
  serviceTypes: string[],
  options: IMdnsBrowserOptions = {}
): MdnsBrowser {
  const trackedTypes = new Set(serviceTypes.map(normalizeServiceType))
  const trackedTypesList = Array.from(trackedTypes)
  const queryPort = options.queryPort ?? DEFAULT_MDNS_PORT
  const { active: ipv4Interfaces, allIps: localIps } = getLocalIpv4Interfaces()
  const explicitPeers = new Set<string>()
  const unicastPeers = new Set<string>()

  for (const rawPeer of options.unicastPeers || []) {
    const peer = normalizeMdnsHost(rawPeer)
    if (isValidIpv4(peer) && (!localIps.has(peer) || peer === '127.0.0.1')) {
      explicitPeers.add(peer)
      unicastPeers.add(peer)
    }
  }

  const srvMap = new Map<string, SrvEntry>()
  const hostIps = new Map<string, HostIpEntry>()
  const queriers: QuerierSocket[] = []
  let listenerSocket: dgram.Socket | null = null
  let listenerReady = false
  let packetsReceived = 0
  let stopped = false

  function sendBuffer(
    socket: dgram.Socket,
    buf: Buffer,
    port: number,
    address: string
  ) {
    if (stopped) {
      return
    }
    try {
      socket.send(buf, port, address, (err) => {
        if (err && !stopped) {
          logger.debug('mDNS send error', `${address}:${port}`, err.message)
        }
      })
    } catch (err) {
      logger.debug('mDNS send threw', `${address}:${port}`, err)
    }
  }

  function sendFollowUp(
    questions: Array<{
      name: string
      type: 'PTR' | 'SRV' | 'TXT' | 'A' | 'AAAA'
    }>,
    replyToIp?: string,
    preferQuerier?: QuerierSocket
  ) {
    if (stopped || questions.length === 0) {
      return
    }
    const buf = encodeQuestions(questions)
    const targets = preferQuerier ? [preferQuerier] : queriers
    for (const q of targets) {
      if (!q.ready) {
        continue
      }
      sendBuffer(q.socket, buf, queryPort, MDNS_ADDR)
      if (
        replyToIp &&
        isValidIpv4(replyToIp) &&
        (!localIps.has(replyToIp) || explicitPeers.has(replyToIp))
      ) {
        sendBuffer(q.socket, buf, queryPort, replyToIp)
      }
    }
  }

  function handlePacket(
    msg: Buffer,
    rinfo: dgram.RemoteInfo,
    sourceQuerier?: QuerierSocket
  ) {
    if (stopped) {
      return
    }
    let packet: dnsPacket.DecodedPacket
    try {
      packet = dnsPacket.decode(msg)
    } catch {
      return
    }

    const answers = (packet.answers || []) as DnsRecordLike[]
    const additionals = (packet.additionals || []) as DnsRecordLike[]
    const authorities = (packet.authorities || []) as DnsRecordLike[]
    const records: DnsRecordLike[] = [...answers, ...additionals, ...authorities]

    const senderIp = rinfo?.address ? normalizeMdnsHost(rinfo.address) : ''
    const isLocalQuery =
      packet.type === 'query' && Boolean(senderIp) && localIps.has(senderIp)
    if (isLocalQuery) {
      return
    }

    if (packet.type === 'response' || records.length > 0) {
      packetsReceived += 1
    } else {
      return
    }

    const followUpQuestions: Array<{
      name: string
      type: 'PTR' | 'SRV' | 'TXT' | 'A' | 'AAAA'
    }> = []

    // Pass 1: A and AAAA records so hostIps is populated before SRV processing
    for (const rec of records) {
      if (!rec.name || !rec.type || rec.data === undefined) {
        continue
      }
      const nameLower = stripTrailingDot(rec.name).toLowerCase()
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
      }
    }

    // Pass 2: SRV records so srvMap is populated before PTR processing
    for (const rec of records) {
      if (!rec.name || !rec.type || !rec.data || typeof rec.data !== 'object') {
        continue
      }
      if (rec.type.toUpperCase() !== 'SRV') {
        continue
      }
      const nameClean = stripTrailingDot(rec.name)
      const nameLower = nameClean.toLowerCase()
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
        followUpQuestions.push({ name: targetClean, type: 'A' })
      }
    }

    // Pass 3: PTR records (only query SRV/TXT if not already resolved)
    for (const rec of records) {
      if (!rec.name || !rec.type || typeof rec.data !== 'string') {
        continue
      }
      if (rec.type.toUpperCase() !== 'PTR') {
        continue
      }
      const baseType = normalizeServiceType(stripTrailingDot(rec.name).toLowerCase())
      if (trackedTypes.has(baseType)) {
        const ptrTarget = stripTrailingDot(rec.data)
        const ptrTargetLower = ptrTarget.toLowerCase()
        if (!srvMap.has(ptrTargetLower)) {
          followUpQuestions.push(
            { name: ptrTarget, type: 'SRV' },
            { name: ptrTarget, type: 'TXT' }
          )
        }
      }
    }

    if (followUpQuestions.length > 0) {
      sendFollowUp(followUpQuestions, senderIp, sourceQuerier)
    }
  }

  function queryListener() {
    if (
      stopped ||
      !listenerSocket ||
      !listenerReady ||
      trackedTypesList.length === 0
    ) {
      return
    }
    const buf = encodePtrQuery(trackedTypesList)
    sendBuffer(listenerSocket, buf, queryPort, MDNS_ADDR)
  }

  function queryQuerier(q: QuerierSocket) {
    if (stopped || !q.ready || trackedTypesList.length === 0) {
      return
    }
    const buf = encodePtrQuery(trackedTypesList)
    sendBuffer(q.socket, buf, queryPort, MDNS_ADDR)

    for (const peer of unicastPeers) {
      if (peer === '127.0.0.1') {
        if (q.iface === '0.0.0.0') {
          sendBuffer(q.socket, buf, queryPort, peer)
        }
        continue
      }
      if (
        q.iface === '0.0.0.0' ||
        explicitPeers.has(peer) ||
        (q.subnetPrefix && peer.startsWith(q.subnetPrefix))
      ) {
        sendBuffer(q.socket, buf, queryPort, peer)
      }
    }
  }

  function queryNow() {
    if (stopped) {
      return
    }
    queryListener()
    for (const q of queriers) {
      queryQuerier(q)
    }
  }

  // Socket A: Shared multicast listener explicitly bound to 0.0.0.0:MDNS_PORT
  try {
    const listener = dgram.createSocket({ type: 'udp4', reuseAddr: true })
    listenerSocket = listener
    listener.on('message', (msg, rinfo) => handlePacket(msg, rinfo))
    listener.on('error', (err: NodeJS.ErrnoException) => {
      logger.warn('mDNS listener error', err.code || err.message)
    })
    listener.on('listening', () => {
      if (stopped) {
        return
      }
      listenerReady = true
      const membershipIfaces =
        ipv4Interfaces.length > 0 ? ipv4Interfaces : ['0.0.0.0']
      for (const iface of membershipIfaces) {
        try {
          listener.addMembership(MDNS_ADDR, iface)
        } catch (err) {
          logger.debug('mDNS addMembership failed', iface, err)
        }
      }
      try {
        listener.setMulticastLoopback(true)
        listener.setMulticastTTL(255)
      } catch (err) {
        logger.debug('mDNS listener multicast options failed', err)
      }
      queryListener()
    })
    listener.bind({ port: queryPort, address: '0.0.0.0', exclusive: false })
  } catch (err) {
    logger.warn('mDNS listener create failed', err)
  }

  // Socket B: RFC 6762 §6.7 ephemeral-port querier per active IPv4 interface
  const querierIfaces =
    ipv4Interfaces.length > 0 ? [...ipv4Interfaces] : ['0.0.0.0']
  if (explicitPeers.has('127.0.0.1') && !querierIfaces.includes('0.0.0.0')) {
    querierIfaces.push('0.0.0.0')
  }

  for (const iface of querierIfaces) {
    try {
      const socket = dgram.createSocket({ type: 'udp4', reuseAddr: false })
      const q: QuerierSocket = {
        iface,
        subnetPrefix: getSubnetPrefix24(iface),
        socket,
        ready: false,
      }
      queriers.push(q)
      socket.on('message', (msg, rinfo) => handlePacket(msg, rinfo, q))
      socket.on('error', (err: NodeJS.ErrnoException) => {
        logger.warn('mDNS querier error', iface, err.code || err.message)
      })
      socket.on('listening', () => {
        if (stopped) {
          return
        }
        q.ready = true
        if (iface !== '0.0.0.0') {
          try {
            socket.setMulticastInterface(iface)
          } catch (err) {
            logger.debug('mDNS setMulticastInterface failed', iface, err)
          }
        }
        try {
          socket.setMulticastTTL(255)
        } catch (err) {
          logger.debug('mDNS setMulticastTTL failed', iface, err)
        }
        queryQuerier(q)
      })
      socket.bind({ port: 0, address: iface })
    } catch (err) {
      logger.warn('mDNS querier create failed', iface, err)
    }
  }

  // Load LAN ARP peers asynchronously for unicast port-5353 probing
  if (ipv4Interfaces.length > 0) {
    getLanArpPeers(ipv4Interfaces)
      .then((peers) => {
        if (stopped || peers.length === 0) {
          return
        }
        for (const p of peers) {
          unicastPeers.add(p)
        }
        queryNow()
      })
      .catch(() => undefined)
  }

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

  function getDiagnostics(): IMdnsDiagnostics {
    return {
      interfaces: ipv4Interfaces,
      listenerReady,
      querierCount: queriers.filter((q) => q.ready).length,
      unicastPeerCount: unicastPeers.size,
      packetsReceived,
      servicesSeen: srvMap.size,
    }
  }

  function stop() {
    if (stopped) {
      return
    }
    stopped = true
    clearInterval(interval)
    if (listenerSocket) {
      try {
        listenerSocket.close()
      } catch {
        // ignore close errors
      }
      listenerSocket = null
    }
    for (const q of queriers) {
      try {
        q.socket.close()
      } catch {
        // ignore close errors
      }
    }
    queriers.length = 0
  }

  return { queryNow, getServices, getDiagnostics, stop }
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
  serviceTypes = ['_adb-tls-connect._tcp', '_adb._tcp'],
  unicastPeers?: string[]
): Promise<IMdnsService[]> {
  const browser = startMdnsBrowser(serviceTypes, { unicastPeers })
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

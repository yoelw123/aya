import { app } from 'electron'
import Adb, { Client, Device } from '@devicefarmer/adbkit'
import androidDeviceList from 'android-device-list'
import {
  resolveResources,
  handleEvent,
  getUserDataPath,
} from 'share/main/lib/util'
import map from 'licia/map'
import types from 'licia/types'
import filter from 'licia/filter'
import isStrBlank from 'licia/isStrBlank'
import trim from 'licia/trim'
import startWith from 'licia/startWith'
import toNum from 'licia/toNum'
import contain from 'licia/contain'
import * as window from 'share/main/lib/window'
import fs from 'fs-extra'
import { getSettingsStore } from './store'
import isWindows from 'licia/isWindows'
import isEmpty from 'licia/isEmpty'
import * as base from './adb/base'
import { shell, getAdbPath, spawnAdb, isRooted } from './adb/base'
import * as logcat from './adb/logcat'
import * as shellAdb from './adb/shell'
import * as server from './adb/server'
import * as scrcpy from './adb/scrcpy'
import * as packageAdb from './adb/package'
import * as file from './adb/file'
import * as fps from './adb/fps'
import * as webview from './adb/webview'
import * as port from './adb/port'
import { getCpuLoads, getCpus, getCpuTemperature } from './adb/cpu'
import {
  IMdnsService,
  MdnsBrowser,
  discoverMdnsServices,
  extractSerialFromMdnsName,
  formatAdbTarget,
  ensureAdbMdnsRunning,
  getAdbMdnsServices,
  mergeMdnsServices,
  normalizeMdnsHost,
  startMdnsBrowser,
} from './adb/mdns'
import { isHostAlive, isIpv4, scanAdbPortsOnHost } from './adb/portScan'
import log from 'share/common/log'
import {
  IConnectWifiResult,
  IDiscoveredWifiDevice,
  IKnownWifiHost,
  IQrPairResult,
  IQrPairStatusEvent,
  IpcCancelQrPairSession,
  IpcConnectDevice,
  IpcConnectWifiDevice,
  IpcCreateQrPairSession,
  IpcDisconnectDevice,
  IpcDiscoverWifiDevices,
  IpcDumpWindowHierarchy,
  IpcGetDevices,
  IpcInputKey,
  IpcPairDevice,
  IpcScreencap,
  IpcWaitQrPairSession,
} from 'common/types'
import crypto from 'node:crypto'
import path from 'node:path'
import childProcess from 'node:child_process'
import isMac from 'licia/isMac'
import sleep from 'licia/sleep'

const logger = log('adb')

const settingsStore = getSettingsStore()

let client: Client

const getDevices: IpcGetDevices = async function () {
  let devices = await client.listDevices()
  devices = filter(
    devices,
    (device: Device) => device.type === 'emulator' || device.type === 'device'
  )

  return Promise.all(
    map(devices, async (device: Device) => {
      const properties = await client.getDevice(device.id).getProperties()

      let name = `${properties['ro.product.manufacturer']} ${properties['ro.product.model']}`
      const marketName = getMarketName(properties)
      if (marketName) {
        name = marketName
      }

      return {
        id: device.id,
        type: device.type,
        serialno: properties['ro.serialno'] || '',
        name,
        androidVersion: properties['ro.build.version.release'],
        sdkVersion: properties['ro.build.version.sdk'],
      }
    })
  ).catch(() => [])
}

async function getOverview(deviceId: string) {
  const device = await client.getDevice(deviceId)
  const properties = await device.getProperties()
  const cpus = await getCpus(deviceId, false)
  const [kernelVersion, fontScale, wifi] = await shell(deviceId, [
    'uname -r',
    'settings get system font_scale',
    'dumpsys wifi',
  ])

  let ssidMatch = wifi.match(/mWifiInfo\s+SSID: "?(.+?)"?,/)
  if (ssidMatch && ssidMatch[1] === '<unknown ssid>') {
    ssidMatch = null
  }

  return {
    name: getMarketName(properties) || properties['ro.product.name'],
    processor: properties['ro.product.board'] || '',
    abi: properties['ro.product.cpu.abi'],
    brand: properties['ro.product.brand'],
    model: properties['ro.product.model'],
    serialno: properties['ro.serialno'] || '',
    cpuNum: cpus.length,
    kernelVersion,
    fontScale: fontScale === 'null' ? 0 : toNum(fontScale),
    wifi: ssidMatch ? ssidMatch[1] : '',
    root: await isRooted(deviceId),
    ...(await getIpAndMac(deviceId)),
    ...(await getStorage(deviceId)),
    ...(await getMemory(deviceId)),
    ...(await getScreen(deviceId)),
  }
}

async function getIpAndMac(deviceId: string) {
  let ip = ''
  let mac = ''
  const wlan0 = await shell(deviceId, 'ip addr show wlan0')
  const ipMatch = wlan0.match(/inet (\d+\.\d+\.\d+\.\d+)/)
  if (ipMatch) {
    ip = ipMatch[1]
  }
  const macMatch = wlan0.match(
    /link\/ether (([0-9A-Fa-f]{2}[:-]){5}([0-9A-Fa-f]{2}))/
  )
  if (macMatch) {
    mac = macMatch[1]
  }

  return {
    ip,
    mac,
  }
}

async function setFontScale(deviceId: string, scale: number) {
  await shell(deviceId, `settings put system font_scale ${scale}`)
}

function getMarketName(properties: types.PlainObj<string>) {
  const keys = [
    // Oppo
    'ro.oppo.market.name',
    // Huawei, Honor
    'ro.config.marketing_name',
    // OnePlus, Realme
    'ro.vendor.oplus.market.enname',
    // Vivo
    'ro.vivo.market.name',
    // Xiaomi, Redmi
    'ro.product.marketname',
    // Asus
    'ro.asus.product.mkt_name',
  ]
  for (let i = 0, len = keys.length; i < len; i++) {
    const key = keys[i]
    if (properties[key]) {
      return properties[key]
    }
  }

  const device = properties['ro.product.device']
  const model = properties['ro.product.model']

  let marketName = ''

  const devices: any[] = androidDeviceList.getDevicesByDeviceId(device)
  if (!isEmpty(devices)) {
    const deviceFilter = filter(devices, (device) => device.model === model)
    if (!isEmpty(deviceFilter)) {
      marketName = deviceFilter[0].name
    } else {
      marketName = devices[0].name
    }
  }

  return marketName
}

async function getPerformance(deviceId: string) {
  const cpus = await getCpus(deviceId)

  return {
    cpus,
    cpuLoads: await getCpuLoads(deviceId, cpus),
    cpuTemperature: await getCpuTemperature(deviceId),
    ...(await getMemory(deviceId)),
    ...(await getBattery(deviceId)),
  }
}

async function getUptime(deviceId: string) {
  const result = await shell(deviceId, 'cat /proc/uptime')
  const [uptime] = result.split(' ')
  return Math.round(toNum(uptime) * 1000)
}

async function getBattery(deviceId: string) {
  const result = await shell(deviceId, 'dumpsys battery')

  return {
    batteryLevel: toNum(getPropValue('level', result)),
    batteryTemperature: toNum(getPropValue('temperature', result)),
    batteryVoltage: toNum(getPropValue('voltage', result)),
  }
}

const screencap: IpcScreencap = async function (deviceId) {
  const device = await client.getDevice(deviceId)
  const data = await device.screencap()
  const buf = await Adb.util.readAll(data)

  return buf.toString('base64')
}

const dumpWindowHierarchy: IpcDumpWindowHierarchy = async function (deviceId) {
  const path = '/data/local/tmp/aya_uidump.xml'
  await shell(deviceId, `uiautomator dump ${path}`)
  const data = await file.pullFileData(deviceId, path)
  return data.toString('utf8')
}

async function getScreen(deviceId: string) {
  const [wmSize, wmDensity] = await shell(deviceId, ['wm size', 'wm density'])

  const physicalResolution = getPropValue('Physical size', wmSize)
  const physicalDensity = getPropValue('Physical density', wmDensity)

  const hasOverrideResolution = contain(wmSize, 'Override')
  const hasOverrideDensity = contain(wmDensity, 'Override')
  const resolution = hasOverrideResolution
    ? getPropValue('Override size', wmSize)
    : physicalResolution
  const density = hasOverrideDensity
    ? getPropValue('Override density', wmDensity)
    : physicalDensity

  return {
    resolution,
    physicalResolution,
    density,
    physicalDensity,
  }
}

async function getMemory(deviceId: string) {
  const memInfo = await shell(deviceId, 'cat /proc/meminfo')
  let memTotal = 0
  let memFree = 0

  const totalMatch = getPropValue('MemTotal', memInfo)
  let freeMatch = getPropValue('MemAvailable', memInfo)
  if (!freeMatch) {
    freeMatch = getPropValue('MemFree', memInfo)
  }
  if (totalMatch && freeMatch) {
    memTotal = parseInt(totalMatch, 10) * 1024
    memFree = parseInt(freeMatch, 10) * 1024
  }

  return {
    memTotal,
    memUsed: memTotal - memFree,
  }
}

async function getStorage(deviceId: string) {
  const storageInfo = await shell(deviceId, 'dumpsys diskstats')
  let storageTotal = 0
  let storageFree = 0

  const match = storageInfo.match(new RegExp('Data-Free: (\\d+)K / (\\d+)K'))
  if (match) {
    storageFree = parseInt(match[1], 10) * 1024
    storageTotal = parseInt(match[2], 10) * 1024
  }

  return {
    storageTotal,
    storageUsed: storageTotal - storageFree,
  }
}

function getPropValue(key: string, str: string) {
  const lines = str.split('\n')
  for (let i = 0, len = lines.length; i < len; i++) {
    const line = trim(lines[i])
    if (startWith(line, key)) {
      return trim(line.replace(/.*:/, ''))
    }
  }

  return ''
}

const connectDevice: IpcConnectDevice = async function (host, port) {
  return await connectHostWithPortFallback(host, port)
}

const disconnectDevice: IpcDisconnectDevice = async function (host, port) {
  await client.disconnect(host, port)
}

function parseHostPortInput(
  rawHost: string,
  preferredPort?: number
): { host: string; port?: number } {
  const cleaned = trim(rawHost)
  const validPreferred =
    preferredPort && preferredPort > 0 ? preferredPort : undefined
  const ipv6Match = cleaned.match(/^\[([^\]]+)\]:(\d+)$/)
  if (ipv6Match) {
    return {
      host: ipv6Match[1],
      port: validPreferred ?? parseInt(ipv6Match[2], 10),
    }
  }
  const hostPortMatch = cleaned.match(/^([^:\s]+):(\d+)$/)
  if (hostPortMatch) {
    return {
      host: hostPortMatch[1],
      port: validPreferred ?? parseInt(hostPortMatch[2], 10),
    }
  }
  return {
    host: normalizeMdnsHost(cleaned),
    port: validPreferred,
  }
}

const pairDevice: IpcPairDevice = async function (host, port, password) {
  const normalizedHost = normalizeMdnsHost(host)
  const cleanPassword = trim(password)
  if (!normalizedHost) {
    throw new Error('Invalid host address')
  }
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error('Invalid pairing port')
  }
  const target = formatAdbTarget(normalizedHost, port)
  const { stdout, stderr, code } = await spawnAdb(
    ['pair', target, cleanPassword],
    20_000
  )
  const output = trim(`${stdout}\n${stderr}`)
  const safeOutput = cleanPassword
    ? output.replaceAll(cleanPassword, '[redacted]')
    : output
  if (code !== 0 || !/Successfully paired/i.test(output)) {
    throw new Error(
      `Pair device failed: ${safeOutput || `ADB exited with ${code ?? 'unknown'}`}`
    )
  }
}

interface QrPairSessionState {
  id: string
  serviceName: string
  password: string
  expiresAt: number
  cancelled: boolean
  waiting: boolean
  browser?: MdnsBrowser
}

const qrPairSessions = new Map<string, QrPairSessionState>()
const qrPairTimeout = 2 * 60 * 1000

function emitQrPairStatus(
  sessionId: string,
  stage: IQrPairStatusEvent['stage'],
  detail?: string,
  diag?: string
) {
  const payload: IQrPairStatusEvent = { sessionId, stage, detail, diag }
  window.sendAll('qrPairStatus', payload)
}

function randomQrValue(length: number) {
  const alphabet =
    'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789'
  const bytes = crypto.randomBytes(length)
  let result = ''
  for (let i = 0; i < length; i++) {
    result += alphabet[bytes[i] % alphabet.length]
  }
  return result
}

async function connectWifiEndpoint(
  host: string,
  port: number,
  timeoutMs = 10_000
): Promise<void> {
  const target = formatAdbTarget(host, port)
  const { stdout, stderr, code } = await spawnAdb(
    ['connect', target],
    timeoutMs
  )
  const output = trim(`${stdout}\n${stderr}`)
  logger.info('connect wifi endpoint', target, `exit=${code}`, output)
  if (code !== 0 || !/connected to|already connected to/i.test(output)) {
    throw new Error(
      `Failed to connect to ${target}: ${output || `ADB exited with ${code ?? 'unknown'}`}`
    )
  }
  window.sendAll('changeDevice')
}

async function connectHostWithPortFallback(
  rawHost: string,
  preferredPort?: number,
  serial?: string
): Promise<IConnectWifiResult> {
  const parsed = parseHostPortInput(rawHost, preferredPort)
  const host = parsed.host
  const initialPort = parsed.port && parsed.port > 0 ? parsed.port : 5555
  const triedPorts = new Set<number>([initialPort])

  let initialErr: unknown
  try {
    await connectWifiEndpoint(host, initialPort)
    return { host, port: initialPort, portChanged: false }
  } catch (err) {
    initialErr = err
    logger.info(
      'direct wifi connect failed, checking alternate ports',
      formatAdbTarget(host, initialPort),
      err
    )
  }

  // Step 2: mDNS fallback for the same host or serial
  try {
    const services = await discoverMdnsServices(
      1800,
      ['_adb-tls-connect._tcp', '_adb._tcp'],
      isIpv4(host) ? [host] : undefined
    )
    const candidates = services.filter((s) => {
      const sHost = normalizeMdnsHost(s.host)
      const sSerial = extractSerialFromMdnsName(s.name)
      return sHost === host || (Boolean(serial) && sSerial === serial)
    })
    for (const svc of candidates) {
      const svcHost = normalizeMdnsHost(svc.host)
      if (svcHost === host && triedPorts.has(svc.port)) {
        continue
      }
      if (svcHost === host) {
        triedPorts.add(svc.port)
      }
      try {
        await connectWifiEndpoint(svcHost, svc.port)
        logger.info(
          'connected via mDNS fallback port',
          formatAdbTarget(svcHost, svc.port)
        )
        return { host: svcHost, port: svc.port, portChanged: true }
      } catch {
        // try next candidate
      }
    }
  } catch (err) {
    logger.warn('mDNS fallback during connect failed', err)
  }

  // Step 3: Fast TCP port scan on the same IPv4 host
  if (isIpv4(host) && (await isHostAlive(host))) {
    let connectedPort = 0
    await scanAdbPortsOnHost(host, {
      priorityPorts: initialPort === 5555 ? [] : [5555],
      excludePorts: Array.from(triedPorts),
      concurrency: 250,
      timeoutMs: 180,
      maxOpen: 5,
      maxDurationMs: 12_000,
      onOpenPort: async (port) => {
        try {
          await connectWifiEndpoint(host, port, 6_000)
          connectedPort = port
          logger.info(
            'connected via TCP port scan fallback',
            formatAdbTarget(host, port)
          )
          return true
        } catch {
          return false
        }
      },
    })
    if (connectedPort > 0) {
      return { host, port: connectedPort, portChanged: true }
    }
  }

  throw initialErr instanceof Error
    ? initialErr
    : new Error(String(initialErr))
}

const connectWifiDevice: IpcConnectWifiDevice = async function (
  host,
  port,
  serial
) {
  return await connectHostWithPortFallback(host, port, serial)
}

const discoverWifiDevices: IpcDiscoverWifiDevices = async function (
  knownHosts?: IKnownWifiHost[]
) {
  const unicastPeers = (knownHosts || []).map((k) => k.host).filter(Boolean)
  const [services, devices] = await Promise.all([
    discoverMdnsServices(
      2500,
      ['_adb-tls-connect._tcp', '_adb._tcp'],
      unicastPeers
    ),
    client.listDevices().catch((err) => {
      logger.warn('listDevices failed during wifi discovery', err)
      return [] as Device[]
    }),
  ])

  const activeDevices = filter(
    devices,
    (d: Device) => d.type === 'device' || d.type === 'emulator'
  )

  const itemMap = new Map<string, IDiscoveredWifiDevice>()
  const mdnsHosts = new Set<string>()

  for (const service of services) {
    const normalizedHost = normalizeMdnsHost(service.host)
    mdnsHosts.add(normalizedHost.toLowerCase())
    const targetId = formatAdbTarget(normalizedHost, service.port)
    const plainId = `${normalizedHost}:${service.port}`
    const serial = extractSerialFromMdnsName(service.name)
    const connected = activeDevices.some(
      (d) =>
        d.id === targetId ||
        d.id === plainId ||
        d.id.includes(service.name) ||
        (serial && d.id.includes(serial) && d.id.includes('_adb-tls-connect'))
    )
    itemMap.set(`${normalizedHost.toLowerCase()}|${service.port}`, {
      id: `${service.type}|${normalizedHost}|${service.port}`,
      name: service.name,
      serial,
      type: service.type,
      host: normalizedHost,
      port: service.port,
      connected,
      source: service.source,
    })
  }

  // Fallback TCP port scan for previously known IPv4 hosts not seen via mDNS
  const seenKnownIps = new Set<string>()
  const hostsToCheck: IKnownWifiHost[] = []
  for (const kh of knownHosts || []) {
    const host = normalizeMdnsHost(kh.host || '')
    if (!isIpv4(host)) {
      continue
    }
    const key = host.toLowerCase()
    if (seenKnownIps.has(key) || mdnsHosts.has(key)) {
      continue
    }
    const alreadyConnectedOnHost = activeDevices.some(
      (d) => d.id.startsWith(`${host}:`) || d.id.startsWith(`[${host}]:`)
    )
    if (alreadyConnectedOnHost) {
      continue
    }
    seenKnownIps.add(key)
    hostsToCheck.push({ ...kh, host })
  }

  if (hostsToCheck.length > 0) {
    const aliveChecks = await Promise.all(
      hostsToCheck.map(async (kh) => ({
        kh,
        alive: await isHostAlive(kh.host),
      }))
    )
    const aliveHosts = aliveChecks.filter((x) => x.alive).map((x) => x.kh)
    let nextIdx = 0
    const scanWorker = async () => {
      while (nextIdx < aliveHosts.length) {
        const kh = aliveHosts[nextIdx++]
        const priorityPorts = kh.port ? [kh.port, 5555] : [5555]
        const openPorts = await scanAdbPortsOnHost(kh.host, {
          priorityPorts,
          concurrency: 200,
          timeoutMs: 160,
          maxOpen: 2,
          maxDurationMs: 8000,
        })
        for (const port of openPorts) {
          const mapKey = `${kh.host.toLowerCase()}|${port}`
          if (itemMap.has(mapKey)) {
            continue
          }
          const targetId = formatAdbTarget(kh.host, port)
          const plainId = `${kh.host}:${port}`
          const connected = activeDevices.some(
            (d) => d.id === targetId || d.id === plainId
          )
          itemMap.set(mapKey, {
            id: `scan|${kh.host}|${port}`,
            name: kh.name || kh.serial || kh.host,
            serial: kh.serial || '',
            type: port === 5555 ? '_adb._tcp' : '_adb-tls-connect._tcp',
            host: kh.host,
            port,
            connected,
            source: 'scan',
          })
        }
      }
    }
    const scanWorkers = Math.min(2, aliveHosts.length)
    await Promise.all(Array.from({ length: scanWorkers }, () => scanWorker()))
  }

  const items = Array.from(itemMap.values())
  items.sort((a, b) => {
    if (a.connected !== b.connected) {
      return a.connected ? 1 : -1
    }
    if (a.host !== b.host) {
      return a.host.localeCompare(b.host)
    }
    return a.port - b.port
  })

  return items
}

const createQrPairSession: IpcCreateQrPairSession = async function () {
  for (const [sessionId, session] of qrPairSessions) {
    if (session.cancelled || session.expiresAt <= Date.now()) {
      session.browser?.stop()
      qrPairSessions.delete(sessionId)
    }
  }
  const id = crypto.randomUUID()
  const serviceName = `studio-${randomQrValue(10)}`
  const password = randomQrValue(10)
  const expiresAt = Date.now() + qrPairTimeout
  qrPairSessions.set(id, {
    id,
    serviceName,
    password,
    expiresAt,
    cancelled: false,
    waiting: false,
  })

  return {
    id,
    qrContent: `WIFI:T:ADB;S:${serviceName};P:${password};;`,
    expiresAt,
  }
}

const cancelQrPairSession: IpcCancelQrPairSession = async function (sessionId) {
  const session = qrPairSessions.get(sessionId)
  if (session) {
    session.cancelled = true
    session.browser?.stop()
    qrPairSessions.delete(sessionId)
  }
}

async function waitForQrPairingService(
  session: QrPairSessionState,
  browser: MdnsBrowser,
  adbMdnsStatus: string
): Promise<IMdnsService | null> {
  const seenOtherPairing = new Set<string>()
  const adbShort = adbMdnsStatus.split(/\r?\n/)[0].slice(0, 60)
  let tick = 0
  while (Date.now() < session.expiresAt) {
    if (session.cancelled) {
      return null
    }
    const mdnsServices = browser.getServices()
    const adbServices = tick % 2 === 0 ? await getAdbMdnsServices() : []
    const allServices = mergeMdnsServices(mdnsServices, adbServices)
    const targetNameLower = session.serviceName.toLowerCase()

    for (const svc of allServices) {
      if (svc.type !== '_adb-tls-pairing._tcp') {
        continue
      }
      if (svc.name.toLowerCase() === targetNameLower) {
        logger.info(
          'QR pairing service found',
          svc.name,
          formatAdbTarget(svc.host, svc.port),
          `source=${svc.source}`
        )
        return svc
      }
      const key = `${svc.name}@${svc.host}:${svc.port}`
      if (!seenOtherPairing.has(key)) {
        seenOtherPairing.add(key)
        logger.info('Observed other pairing service', key, `source=${svc.source}`)
      }
    }

    if (tick % 6 === 0) {
      const d = browser.getDiagnostics()
      const seenPart =
        seenOtherPairing.size > 0
          ? ` | seen: ${Array.from(seenOtherPairing).slice(0, 2).join(', ')}`
          : ''
      const diag = `mDNS: ${d.interfaces.length} iface, ${d.packetsReceived} pkts, ${d.unicastPeerCount} peers | ADB: ${adbShort}${seenPart}`
      emitQrPairStatus(session.id, 'waiting', undefined, diag)
    }

    tick += 1
    await sleep(500)
  }
  throw new Error('QR pairing timed out')
}

async function connectQrPairedDevice(
  host: string,
  guid: string,
  session: QrPairSessionState,
  browser: MdnsBrowser
): Promise<boolean> {
  const targetHost = normalizeMdnsHost(host)
  const guidLower = guid.toLowerCase()
  const deadline = Math.min(session.expiresAt, Date.now() + 15_000)
  browser.queryNow()
  let tick = 0

  while (Date.now() < deadline && !session.cancelled) {
    const devices = await client.listDevices().catch(() => [] as Device[])
    const matchedDevice = devices.find(
      (device) =>
        device.type === 'device' &&
        (device.id.startsWith(`${targetHost}:`) ||
          device.id.startsWith(`[${targetHost}]:`) ||
          (Boolean(guidLower) && device.id.toLowerCase().includes(guidLower)))
    )
    if (matchedDevice) {
      window.sendAll('changeDevice')
      return true
    }

    const mdnsServices = browser.getServices()
    const adbServices = tick % 2 === 0 ? await getAdbMdnsServices() : []
    tick += 1
    const allServices = mergeMdnsServices(mdnsServices, adbServices)

    const service = allServices.find(
      (item) =>
        item.type === '_adb-tls-connect._tcp' &&
        (normalizeMdnsHost(item.host) === targetHost ||
          (guidLower && item.name.toLowerCase() === guidLower))
    )
    if (service) {
      const connectHost = normalizeMdnsHost(service.host)
      const targetId = formatAdbTarget(connectHost, service.port)
      const plainId = `${connectHost}:${service.port}`
      const alreadyConnected = devices.some(
        (device) =>
          (device.id === targetId ||
            device.id === plainId ||
            device.id.includes(service.name)) &&
          device.type === 'device'
      )
      if (!alreadyConnected) {
        try {
          await connectWifiEndpoint(connectHost, service.port, 8_000)
          return true
        } catch (err) {
          logger.warn(
            'post-QR connect attempt failed, retrying',
            targetId,
            err
          )
        }
      } else {
        return true
      }
    }
    await sleep(500)
  }
  return false
}

const waitQrPairSession: IpcWaitQrPairSession = async function (
  sessionId,
  knownHosts?: string[]
): Promise<IQrPairResult> {
  const session = qrPairSessions.get(sessionId)
  if (!session) {
    throw new Error('QR pairing session not found')
  }
  if (session.waiting) {
    throw new Error('QR pairing session is already waiting')
  }
  session.waiting = true

  const adbMdnsStatus = await ensureAdbMdnsRunning()
  const browser = startMdnsBrowser(
    ['_adb-tls-pairing._tcp', '_adb-tls-connect._tcp'],
    { unicastPeers: knownHosts }
  )
  session.browser = browser
  const d0 = browser.getDiagnostics()
  emitQrPairStatus(
    sessionId,
    'waiting',
    undefined,
    `mDNS: ${d0.interfaces.length} iface, ${d0.packetsReceived} pkts, ${d0.unicastPeerCount} peers | ADB: ${adbMdnsStatus.split(/\r?\n/)[0].slice(0, 60)}`
  )

  try {
    const service = await waitForQrPairingService(
      session,
      browser,
      adbMdnsStatus
    )
    if (!service) {
      return { host: '', port: 0, connected: false, cancelled: true }
    }
    const target = formatAdbTarget(service.host, service.port)
    emitQrPairStatus(sessionId, 'pairing', target)
    const { stdout, stderr, code } = await spawnAdb(
      ['pair', target, session.password],
      20_000
    )
    const output = trim(`${stdout}\n${stderr}`)
    const safeOutput = output.replaceAll(session.password, '[redacted]')
    logger.info(
      'QR pairing command finished',
      target,
      `exit=${code}`,
      safeOutput || '(no output)'
    )
    if (code !== 0 || !/Successfully paired/i.test(output)) {
      throw new Error(
        `ADB pairing failed (exit ${code ?? 'unknown'}): ${
          safeOutput || 'No error details returned by ADB'
        }`
      )
    }
    if (session.cancelled) {
      return {
        host: service.host,
        port: service.port,
        connected: false,
        cancelled: true,
      }
    }
    const guidMatch = output.match(/\[guid=([^\]]+)\]/i)
    const guid = guidMatch ? guidMatch[1] : ''
    emitQrPairStatus(sessionId, 'connecting', service.host)
    const connected = await connectQrPairedDevice(
      service.host,
      guid,
      session,
      browser
    )
    emitQrPairStatus(sessionId, connected ? 'connected' : 'paired', target)
    return { host: service.host, port: service.port, connected }
  } finally {
    browser.stop()
    qrPairSessions.delete(sessionId)
  }
}

const inputKey: IpcInputKey = async function (deviceId, keyCode) {
  await base.shell(deviceId, `input keyevent ${keyCode}`)
}

async function openAdbCli() {
  let cwd = resolveResources('adb')
  const adbPath = settingsStore.get('adbPath')
  if (!isStrBlank(adbPath) && fs.existsSync(adbPath)) {
    cwd = path.dirname(adbPath)
  } else if (isWindows) {
    // Microsoft store app permission issue workaround
    const newCwd = getUserDataPath('adb')
    if (!(await fs.existsSync(newCwd))) {
      await fs.copy(cwd, newCwd)
    }
    cwd = newCwd
  }

  if (isMac) {
    const child = childProcess.spawn('open', ['-a', 'Terminal', cwd], {
      stdio: 'ignore',
    })
    child.unref()
  } else if (isWindows) {
    const child = childProcess.exec('start cmd', {
      cwd,
    })
    child.unref()
  } else {
    const child = childProcess.spawn('x-terminal-emulator', ['-w', cwd], {
      stdio: 'ignore',
    })
    child.unref()
  }
}

async function root(deviceId: string) {
  const id = await shell(deviceId, 'id')
  if (contain(id, 'uid=0')) {
    return
  }
  const device = await client.getDevice(deviceId)
  await device.root()
}

async function startWireless(deviceId: string) {
  const device = await client.getDevice(deviceId)
  const { ip } = await getIpAndMac(deviceId)
  const port = await device.tcpip(5555)
  await sleep(500)
  await connectDevice(ip, port)
}

async function restartAdbServer() {
  await client.kill()
  await client.version()
}

export async function init() {
  logger.info('init')

  app.on('will-quit', async () => {
    if (settingsStore.get('killAdbWhenExit')) {
      logger.info('kill adb')
      await client.kill()
    }
  })

  process.env.ADB_MDNS_OPENSCREEN = process.env.ADB_MDNS_OPENSCREEN || '1'
  client = Adb.createClient({
    bin: getAdbPath(),
  })
  async function track() {
    logger.info('track devices')
    let reconnectScheduled = false
    const reconnect = async () => {
      if (reconnectScheduled) {
        return
      }
      reconnectScheduled = true
      await sleep(2000)
      track()
    }
    try {
      const tracker = await client.trackDevices()
      tracker.on('add', onDeviceChange)
      tracker.on('remove', onDeviceChange)
      tracker.on('error', (err) => {
        logger.error('tracker error', err)
        reconnect()
      })
      tracker.on('end', () => {
        logger.info('tracker end')
        reconnect()
      })
    } catch (e) {
      logger.error('track error', e)
      reconnect()
    }
  }
  function onDeviceChange() {
    logger.info('device change')
    setTimeout(() => window.sendAll('changeDevice'), 2000)
  }
  track()

  base.init(client)
  logcat.init(client)
  shellAdb.init(client)
  server.init(client)
  scrcpy.init(client)
  packageAdb.init(client)
  file.init(client)
  fps.init()
  webview.init()
  port.init(client)

  handleEvent('getDevices', getDevices)
  handleEvent('getOverview', getOverview)
  handleEvent('setFontScale', setFontScale)
  handleEvent('screencap', screencap)
  handleEvent('getMemory', getMemory)
  handleEvent('getPerformance', getPerformance)
  handleEvent('getUptime', getUptime)
  handleEvent('connectDevice', connectDevice)
  handleEvent('disconnectDevice', disconnectDevice)
  handleEvent('inputKey', inputKey)
  handleEvent('openAdbCli', openAdbCli)
  handleEvent('dumpWindowHierarchy', dumpWindowHierarchy)
  handleEvent('root', root)
  handleEvent('startWireless', startWireless)
  handleEvent('restartAdbServer', restartAdbServer)
  handleEvent('pairDevice', pairDevice)
  handleEvent('createQrPairSession', createQrPairSession)
  handleEvent('waitQrPairSession', waitQrPairSession)
  handleEvent('cancelQrPairSession', cancelQrPairSession)
  handleEvent('discoverWifiDevices', discoverWifiDevices)
  handleEvent('connectWifiDevice', connectWifiDevice)
}

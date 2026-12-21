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
import log from 'share/common/log'
import {
  IQrPairResult,
  IpcCancelQrPairSession,
  IpcConnectDevice,
  IpcCreateQrPairSession,
  IpcDisconnectDevice,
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
  await client.connect(host, port)
}

const disconnectDevice: IpcDisconnectDevice = async function (host, port) {
  await client.disconnect(host, port)
}

const pairDevice: IpcPairDevice = async function (host, port, password) {
  const { stdout, stderr, code } = await spawnAdb([
    'pair',
    `${host}:${port}`,
    password,
  ])
  const output = trim(`${stdout}\n${stderr}`)
  const safeOutput = password
    ? output.replaceAll(password, '[redacted]')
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
}

interface MdnsService {
  name: string
  type: string
  host: string
  port: number
}

const qrPairSessions = new Map<string, QrPairSessionState>()
const qrPairTimeout = 2 * 60 * 1000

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

const createQrPairSession: IpcCreateQrPairSession = async function () {
  for (const [sessionId, session] of qrPairSessions) {
    if (session.cancelled || session.expiresAt <= Date.now()) {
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
    qrPairSessions.delete(sessionId)
  }
}

async function getMdnsServices(): Promise<MdnsService[]> {
  const { stdout, stderr, code } = await spawnAdb(['mdns', 'services'])
  if (code !== 0) {
    throw new Error(trim(stderr || stdout) || 'Unable to query ADB mDNS')
  }

  const services: MdnsService[] = []
  for (const rawLine of stdout.split(/\r?\n/)) {
    const line = trim(rawLine)
    const match = line.match(
      /^(\S+)\s+(_adb(?:-tls-(?:pairing|connect))?\._tcp)\.?\s+(\[[^\]]+\]|\d{1,3}(?:\.\d{1,3}){3}):(\d+)$/
    )
    if (match) {
      services.push({
        name: match[1],
        type: match[2],
        host: match[3],
        port: toNum(match[4]),
      })
    }
  }
  return services
}

async function waitForQrPairingService(session: QrPairSessionState) {
  while (Date.now() < session.expiresAt) {
    if (session.cancelled) {
      return null
    }
    const service = (await getMdnsServices()).find(
      (service) =>
        service.name === session.serviceName &&
        service.type === '_adb-tls-pairing._tcp'
    )
    if (service) {
      logger.info(
        'QR pairing service found',
        service.name,
        `${service.host}:${service.port}`
      )
      return service
    }
    await sleep(1000)
  }
  throw new Error('QR pairing timed out')
}

function stripIpv6Brackets(host: string) {
  return host.startsWith('[') && host.endsWith(']') ? host.slice(1, -1) : host
}

async function connectQrPairedDevice(
  host: string,
  session: QrPairSessionState
): Promise<boolean> {
  const targetHost = stripIpv6Brackets(host)
  const deadline = Math.min(session.expiresAt, Date.now() + 15_000)
  while (Date.now() < deadline && !session.cancelled) {
    const services = await getMdnsServices()
    const service = services.find(
      (item) =>
        stripIpv6Brackets(item.host) === targetHost &&
        item.type === '_adb-tls-connect._tcp'
    )
    if (service) {
      const connectHost = stripIpv6Brackets(service.host)
      const devices = await client.listDevices()
      const targetId = `${service.host}:${service.port}`
      const plainId = `${connectHost}:${service.port}`
      const alreadyConnected = devices.some(
        (device) =>
          (device.id === targetId ||
            device.id === plainId ||
            device.id.includes(service.name)) &&
          device.type === 'device'
      )
      if (!alreadyConnected) {
        await connectDevice(connectHost, service.port)
      }
      return true
    }
    await sleep(1000)
  }
  return false
}

const waitQrPairSession: IpcWaitQrPairSession = async function (
  sessionId
): Promise<IQrPairResult> {
  const session = qrPairSessions.get(sessionId)
  if (!session) {
    throw new Error('QR pairing session not found')
  }
  if (session.waiting) {
    throw new Error('QR pairing session is already waiting')
  }
  session.waiting = true

  try {
    const service = await waitForQrPairingService(session)
    if (!service) {
      return { host: '', port: 0, connected: false, cancelled: true }
    }
    const { stdout, stderr, code } = await spawnAdb([
      'pair',
      `${service.host}:${service.port}`,
      session.password,
    ])
    const output = trim(`${stdout}\n${stderr}`)
    const safeOutput = output.replaceAll(session.password, '[redacted]')
    logger.info(
      'QR pairing command finished',
      `${service.host}:${service.port}`,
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
    const connected = await connectQrPairedDevice(service.host, session)
    return { host: service.host, port: service.port, connected }
  } finally {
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
}

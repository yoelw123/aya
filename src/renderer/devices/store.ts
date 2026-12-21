import { action, makeObservable, observable, runInAction, toJS } from 'mobx'
import BaseStore from 'share/renderer/store/BaseStore'
import { IDevice } from 'common/types'
import each from 'licia/each'
import filter from 'licia/filter'
import concat from 'licia/concat'
import unique from 'licia/unique'
import { isRemoteDevice } from './lib/util'
import dataUrl from 'licia/dataUrl'
import isStr from 'licia/isStr'
import find from 'licia/find'

class Store extends BaseStore {
  filter = ''
  ip = ''
  port = ''
  devices: IDevice[] = []
  remoteDevices: IDevice[] = []
  screenshotWeight = 40
  device: IDevice | null = null
  screenshot: string | null = null
  constructor() {
    super()
    makeObservable(this, {
      ip: observable,
      port: observable,
      devices: observable,
      device: observable,
      remoteDevices: observable,
      filter: observable,
      screenshotWeight: observable,
      screenshot: observable,
      setIp: action,
      setPort: action,
      setFilter: action,
      selectDevice: action,
      updateDevices: action,
      removeRemoteDevice: action,
      setScreenshotWeight: action,
    })

    this.init()
    this.bindEvent()
  }
  async init() {
    const remoteDevices: IDevice[] = await main.getDevicesStore('remoteDevices')
    const screenshotWeight: number = await main.getDevicesStore(
      'screenshotWeight'
    )
    runInAction(() => {
      if (remoteDevices) {
        this.remoteDevices = remoteDevices
      }
      if (screenshotWeight) {
        this.screenshotWeight = screenshotWeight
      }
    })

    const devices: IDevice[] = await main.getMemStore('devices')
    this.updateDevices(devices)
  }
  setIp(ip: string) {
    this.ip = ip
  }
  setPort(port: string) {
    this.port = port
  }
  setFilter(filter: string) {
    this.filter = filter
  }
  selectDevice(device: IDevice | string | null) {
    if (isStr(device)) {
      const devices: IDevice[] = concat(this.devices, this.remoteDevices)
      device = find(devices, (d) => d.id === device) || null
    }
    if (device && isRemoteDevice(device.id) && device.type === 'offline') {
      const [ip, port] = device.id.split(':')
      this.ip = ip
      this.port = port
    }
    this.device = device

    this.screenshot = null
    if (device && device.type !== 'offline') {
      main.screencap(device.id).then((data) => {
        const url = dataUrl.stringify(data, 'image/png')
        runInAction(() => {
          this.screenshot = url
        })
      })
    }
  }
  updateDevices(devices: IDevice[]) {
    const onlineRemote = filter(devices, (device) => isRemoteDevice(device.id))
    const onlineIds = new Set(onlineRemote.map((d) => d.id))
    const onlineWireless = filter(
      devices,
      (d) =>
        isRemoteDevice(d.id) ||
        d.id.includes('_adb-tls-connect') ||
        d.id.includes('_adb._tcp')
    )
    const onlineSerials = new Set(
      onlineWireless.map((d) => d.serialno).filter((s) => Boolean(s))
    )

    let offlineRemote: IDevice[] = toJS(this.remoteDevices)
    each(offlineRemote, (device) => {
      device.type = 'offline'
    })
    offlineRemote = filter(offlineRemote, (device) => {
      if (onlineIds.has(device.id)) {
        return false
      }
      if (device.serialno && onlineSerials.has(device.serialno)) {
        return false
      }
      return true
    })

    const combined = concat(onlineRemote, offlineRemote)
    let remoteDevices = unique(combined, (a, b) => a.id === b.id)
    remoteDevices = unique(
      remoteDevices,
      (a, b) => Boolean(a.serialno) && a.serialno === b.serialno
    )
    this.devices = filter(devices, (device) => !isRemoteDevice(device.id))

    this.remoteDevices = remoteDevices
    main.setDevicesStore('remoteDevices', remoteDevices)

    if (this.device) {
      const prevId = this.device.id
      const prevSerial = this.device.serialno
      const allDevices: IDevice[] = concat(remoteDevices, this.devices)
      let matched = find(allDevices, (device) => device.id === prevId)
      if (!matched && prevSerial) {
        matched = find(
          allDevices,
          (device) => device.type !== 'offline' && device.serialno === prevSerial
        )
      }
      if (matched) {
        this.selectDevice(matched)
      }
    }
  }
  removeRemoteDevice(id: string) {
    this.remoteDevices = filter(this.remoteDevices, (device) => {
      return device.id !== id
    })
    main.setDevicesStore('remoteDevices', toJS(this.remoteDevices))
  }
  setScreenshotWeight(weight: number) {
    this.screenshotWeight = weight
    main.setDevicesStore('screenshotWeight', weight)
  }
  private bindEvent() {
    main.on('changeMemStore', (name, val) => {
      switch (name) {
        case 'devices':
          this.updateDevices(val)
          break
      }
    })
  }
}

export default new Store()

import { observer } from 'mobx-react-lite'
import LunaModal from 'luna-modal/react'
import { createPortal } from 'react-dom'
import { useCallback, useEffect, useRef, useState } from 'react'
import className from 'licia/className'
import { t } from 'common/util'
import { IDiscoveredWifiDevice, IKnownWifiHost } from 'common/types'
import { IModalProps } from 'share/common/types'
import { notify } from 'share/renderer/lib/util'
import { LoadingCircle } from 'share/renderer/components/loading'
import store from '../store'
import Style from './WifiConnectModal.module.scss'

interface IWifiConnectModalProps extends IModalProps {
  onOpenPair?: () => void
}

function formatHostPort(host: string, port: number): string {
  return host.includes(':') ? `[${host}]:${port}` : `${host}:${port}`
}

function parseHostAndPort(id: string): { host: string; port?: number } | null {
  const ipv6Match = id.match(/^\[([^\]]+)\](?::(\d+))?$/)
  if (ipv6Match) {
    return {
      host: ipv6Match[1],
      port: ipv6Match[2] ? parseInt(ipv6Match[2], 10) : undefined,
    }
  }
  const ipv4Match = id.match(/^(\d{1,3}(?:\.\d{1,3}){3})(?::(\d+))?$/)
  if (ipv4Match) {
    return {
      host: ipv4Match[1],
      port: ipv4Match[2] ? parseInt(ipv4Match[2], 10) : undefined,
    }
  }
  return null
}

function getFriendlyName(
  item: IDiscoveredWifiDevice,
  knownDevices: Array<{ id: string; serialno?: string; model?: string; name?: string }>
): string {
  const match = knownDevices.find(
    (d) =>
      (item.serial && d.serialno === item.serial) ||
      d.id.startsWith(`${item.host}:`) ||
      d.id.startsWith(`[${item.host}]:`)
  )
  if (match?.name) {
    return match.name
  }
  if (match?.model) {
    return match.model
  }
  return item.serial || item.name
}

export default observer(function WifiConnectModal(
  props: IWifiConnectModalProps
) {
  const [devices, setDevices] = useState<IDiscoveredWifiDevice[]>([])
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set())
  const [isScanning, setIsScanning] = useState(false)
  const [isConnecting, setIsConnecting] = useState(false)
  const [connectingIds, setConnectingIds] = useState<Set<string>>(new Set())
  const [errors, setErrors] = useState<Record<string, string>>({})
  const scanSeqRef = useRef(0)

  const scan = useCallback(async () => {
    const seq = ++scanSeqRef.current
    setIsScanning(true)
    setErrors({})
    try {
      const knownHosts: IKnownWifiHost[] = []
      for (const d of store.remoteDevices) {
        const parsed = parseHostAndPort(d.id)
        if (!parsed) {
          continue
        }
        knownHosts.push({
          host: parsed.host,
          port: parsed.port,
          serial: d.serialno || undefined,
          name: d.name || undefined,
        })
      }
      const list = await main.discoverWifiDevices(knownHosts)
      if (seq !== scanSeqRef.current) {
        return
      }
      setDevices(list)
      setSelectedIds(
        new Set(list.filter((d) => !d.connected).map((d) => d.id))
      )
    } catch (err) {
      if (seq !== scanSeqRef.current) {
        return
      }
      const reason = err instanceof Error ? err.message : String(err)
      notify(reason, { icon: 'error' })
      setDevices([])
      setSelectedIds(new Set())
    }
    if (seq === scanSeqRef.current) {
      setIsScanning(false)
    }
  }, [])

  useEffect(() => {
    if (props.visible) {
      scan()
    } else {
      scanSeqRef.current += 1
      setIsScanning(false)
    }
  }, [props.visible, scan])

  const knownDevices = [...store.devices, ...store.remoteDevices]
  const connectableDevices = devices.filter((d) => !d.connected)
  const allSelected =
    connectableDevices.length > 0 &&
    connectableDevices.every((d) => selectedIds.has(d.id))

  function toggleDevice(item: IDiscoveredWifiDevice) {
    if (item.connected || isConnecting) {
      return
    }
    setSelectedIds((prev) => {
      const next = new Set(prev)
      if (next.has(item.id)) {
        next.delete(item.id)
      } else {
        next.add(item.id)
      }
      return next
    })
  }

  function toggleSelectAll() {
    if (isConnecting) {
      return
    }
    if (allSelected) {
      setSelectedIds(new Set())
    } else {
      setSelectedIds(new Set(connectableDevices.map((d) => d.id)))
    }
  }

  async function connectList(
    targets: IDiscoveredWifiDevice[],
    closeOnAllSuccess: boolean
  ) {
    if (targets.length === 0) {
      return
    }
    setIsConnecting(true)
    const ids = targets.map((d) => d.id)
    setConnectingIds(new Set(ids))
    setErrors((prev) => {
      const next = { ...prev }
      for (const id of ids) {
        delete next[id]
      }
      return next
    })

    let succeeded = 0
    let failed = 0
    const nextErrors: Record<string, string> = {}
    const connectedMap = new Map<string, { host: string; port: number }>()

    await Promise.all(
      targets.map(async (item) => {
        try {
          const res = await main.connectWifiDevice(
            item.host,
            item.port,
            item.serial || undefined
          )
          succeeded += 1
          connectedMap.set(item.id, {
            host: res?.host || item.host,
            port: res?.port || item.port,
          })
        } catch (err) {
          failed += 1
          nextErrors[item.id] = err instanceof Error ? err.message : String(err)
        }
      })
    )

    setDevices((prev) =>
      prev.map((d) => {
        const updated = connectedMap.get(d.id)
        if (!updated) {
          return d
        }
        return {
          ...d,
          host: updated.host,
          port: updated.port,
          connected: true,
        }
      })
    )
    setSelectedIds((prev) => {
      const next = new Set(prev)
      for (const id of connectedMap.keys()) {
        next.delete(id)
      }
      return next
    })
    setErrors((prev) => ({ ...prev, ...nextErrors }))
    setConnectingIds(new Set())
    setIsConnecting(false)

    if (succeeded > 0) {
      main.sendToWindow('main', 'refreshDevices')
    }

    if (failed === 0 && succeeded > 0) {
      notify(t('wifiConnectSuccess', { count: succeeded }), { icon: 'success' })
      if (
        closeOnAllSuccess ||
        connectableDevices.every((d) => connectedMap.has(d.id))
      ) {
        props.onClose()
      }
    } else if (succeeded > 0 && failed > 0) {
      notify(t('wifiConnectPartial', { succeeded, failed }), {
        icon: 'warning',
      })
    } else if (failed > 0) {
      const firstErr = Object.values(nextErrors)[0] || t('connectErr')
      notify(firstErr, { icon: 'error' })
    }
  }

  return createPortal(
    <LunaModal
      title={t('autoConnectWifi')}
      visible={props.visible}
      onClose={props.onClose}
      width={460}
    >
      <div className={Style.container}>
        {isScanning ? (
          <div className={Style.centerState}>
            <LoadingCircle className={Style.loadingLarge} />
            <div className={Style.hint}>{t('scanningWifiDevices')}</div>
          </div>
        ) : devices.length === 0 ? (
          <div className={Style.centerState}>
            <div className={Style.emptyTitle}>{t('noWifiDevicesFound')}</div>
            <div className={Style.hint}>{t('wifiDevicesHint')}</div>
            <div className={Style.emptyActions}>
              <button
                type="button"
                className={className('button', 'primary')}
                onClick={scan}
              >
                {t('rescan')}
              </button>
              {props.onOpenPair && (
                <button
                  type="button"
                  className={className('button')}
                  onClick={() => {
                    props.onClose()
                    props.onOpenPair?.()
                  }}
                >
                  {t('openPairModal')}
                </button>
              )}
            </div>
          </div>
        ) : (
          <>
            <div className={Style.summaryBar}>
              <span className={Style.count}>{devices.length}</span>
              <div className={Style.summaryActions}>
                {connectableDevices.length > 0 && (
                  <button
                    type="button"
                    className={Style.linkButton}
                    onClick={toggleSelectAll}
                    disabled={isConnecting}
                  >
                    {allSelected ? t('deselectAll') : t('selectAll')}
                  </button>
                )}
                <button
                  type="button"
                  className={Style.linkButton}
                  onClick={scan}
                  disabled={isConnecting}
                >
                  {t('rescan')}
                </button>
              </div>
            </div>
            <div className={Style.list}>
              {devices.map((item) => {
                const friendlyName = getFriendlyName(item, knownDevices)
                const isRowConnecting = connectingIds.has(item.id)
                const rowError = errors[item.id]
                const showSerial =
                  item.serial && friendlyName !== item.serial
                return (
                  <div
                    key={item.id}
                    className={className(Style.item, {
                      [Style.connectedItem]: item.connected,
                    })}
                    onClick={() => toggleDevice(item)}
                  >
                    <input
                      type="checkbox"
                      className={Style.checkbox}
                      checked={item.connected || selectedIds.has(item.id)}
                      disabled={item.connected || isConnecting}
                      onChange={() => toggleDevice(item)}
                      onClick={(e) => e.stopPropagation()}
                    />
                    <div className={Style.info}>
                      <div className={Style.name}>{friendlyName}</div>
                      <div className={Style.meta}>
                        {formatHostPort(item.host, item.port)}
                        {showSerial ? ` · ${item.serial}` : ''}
                        {item.source === 'scan' && (
                          <span className={Style.scanTag}>
                            {t('wifiScanTag')}
                          </span>
                        )}
                      </div>
                      {rowError && (
                        <div className={Style.itemError} title={rowError}>
                          {rowError}
                        </div>
                      )}
                    </div>
                    <div className={Style.itemAction}>
                      {item.connected ? (
                        <span className={Style.connectedBadge}>
                          {t('connected')}
                        </span>
                      ) : (
                        <button
                          type="button"
                          className={Style.connectRowBtn}
                          disabled={isConnecting}
                          onClick={(e) => {
                            e.stopPropagation()
                            connectList([item], false)
                          }}
                        >
                          {isRowConnecting ? t('connecting') : t('connect')}
                        </button>
                      )}
                    </div>
                  </div>
                )
              })}
            </div>
            <div className={Style.footer}>
              <button
                type="button"
                className={className('button')}
                onClick={scan}
                disabled={isConnecting}
              >
                {t('rescan')}
              </button>
              <button
                type="button"
                className={className('button', 'primary')}
                disabled={selectedIds.size === 0 || isConnecting}
                onClick={() =>
                  connectList(
                    devices.filter(
                      (d) => !d.connected && selectedIds.has(d.id)
                    ),
                    true
                  )
                }
              >
                {isConnecting
                  ? t('connecting')
                  : t('connectSelected', { count: selectedIds.size })}
              </button>
            </div>
          </>
        )}
      </div>
    </LunaModal>,
    document.body
  )
})

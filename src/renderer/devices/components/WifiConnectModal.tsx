import { observer } from 'mobx-react-lite'
import LunaModal from 'luna-modal/react'
import { createPortal } from 'react-dom'
import { useCallback, useEffect, useState } from 'react'
import className from 'licia/className'
import { t } from 'common/util'
import { IDiscoveredWifiDevice } from 'common/types'
import { IModalProps } from 'share/common/types'
import { notify } from 'share/renderer/lib/util'
import { LoadingCircle } from 'share/renderer/components/loading'
import store from '../store'
import Style from './WifiConnectModal.module.scss'

interface IWifiConnectModalProps extends IModalProps {
  onOpenPair?: () => void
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

  const scan = useCallback(async () => {
    setIsScanning(true)
    setErrors({})
    try {
      const list = await main.discoverWifiDevices()
      setDevices(list)
      setSelectedIds(
        new Set(list.filter((d) => !d.connected).map((d) => d.id))
      )
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err)
      notify(reason, { icon: 'error' })
      setDevices([])
      setSelectedIds(new Set())
    }
    setIsScanning(false)
  }, [])

  useEffect(() => {
    if (props.visible) {
      scan()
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

  async function connectList(targets: IDiscoveredWifiDevice[]) {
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
    const connectedSet = new Set<string>()

    await Promise.all(
      targets.map(async (item) => {
        try {
          await main.connectWifiDevice(item.host, item.port)
          succeeded += 1
          connectedSet.add(item.id)
        } catch (err) {
          failed += 1
          nextErrors[item.id] = err instanceof Error ? err.message : String(err)
        }
      })
    )

    setDevices((prev) =>
      prev.map((d) =>
        connectedSet.has(d.id) ? { ...d, connected: true } : d
      )
    )
    setSelectedIds((prev) => {
      const next = new Set(prev)
      for (const id of connectedSet) {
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
      if (targets.length === selectedIds.size || targets.length === connectableDevices.length) {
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
                        {item.host}:{item.port}
                        {showSerial ? ` · ${item.serial}` : ''}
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
                            connectList([item])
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
                    )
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

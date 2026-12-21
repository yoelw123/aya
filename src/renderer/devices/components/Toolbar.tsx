import { observer } from 'mobx-react-lite'
import LunaToolbar, {
  LunaToolbarButton,
  LunaToolbarInput,
  LunaToolbarSeparator,
  LunaToolbarSpace,
} from 'luna-toolbar/react'
import Style from './Toolbar.module.scss'
import toNum from 'licia/toNum'
import isStrBlank from 'licia/isStrBlank'
import { t } from 'common/util'
import { notify } from 'share/renderer/lib/util'
import ToolbarIcon from 'share/renderer/components/ToolbarIcon'
import store from '../store'
import { isRemoteDevice } from '../lib/util'
import some from 'licia/some'
import CodePairModal from './CodePairModal'
import WifiConnectModal from './WifiConnectModal'
import { useState } from 'react'

export default observer(function Toolbar() {
  const [codePairModalVisible, setCodePairModalVisible] = useState(false)
  const [wifiConnectModalVisible, setWifiConnectModalVisible] = useState(false)
  const [isConnecting, setIsConnecting] = useState(false)
  const { device, remoteDevices } = store

  const wirelessDisabled =
    !device ||
    isRemoteDevice(device.id) ||
    some(remoteDevices, (d) => {
      return d.serialno === device.serialno && d.type !== 'offline'
    })

  return (
    <>
      <LunaToolbar className={Style.container}>
        <LunaToolbarInput
          keyName="ip"
          className={Style.ip}
          placeholder={t('ipAddress')}
          value={store.ip}
          onChange={(val) => store.setIp(val)}
        />
        <LunaToolbarInput
          keyName="port"
          className={Style.port}
          placeholder={t('port')}
          value={store.port}
          onChange={(val) => store.setPort(val)}
        />
        <LunaToolbarButton
          onClick={async () => {
            if (isConnecting) {
              return
            }
            setIsConnecting(true)
            try {
              const host = store.ip.trim()
              const portText = store.port.trim()
              const res = portText
                ? await main.connectDevice(host, toNum(portText))
                : await main.connectDevice(host)
              if (res) {
                if (res.host) {
                  store.setIp(res.host)
                }
                if (res.port) {
                  store.setPort(String(res.port))
                }
                if (res.portChanged) {
                  notify(
                    t('connectedNewPort', {
                      target: `${res.host}:${res.port}`,
                    }),
                    { icon: 'success' }
                  )
                }
              }
            } catch {
              notify(t('connectErr'), { icon: 'error' })
            }
            setIsConnecting(false)
          }}
          state="hover"
          disabled={isStrBlank(store.ip) || isConnecting}
        >
          {isConnecting ? t('connecting') : t('connect')}
        </LunaToolbarButton>
        <LunaToolbarSeparator />
        <LunaToolbarButton
          onClick={() => setCodePairModalVisible(true)}
          state="hover"
        >
          {t('pair')}
        </LunaToolbarButton>
        <LunaToolbarButton
          onClick={() => setWifiConnectModalVisible(true)}
          state="hover"
        >
          {t('autoConnect')}
        </LunaToolbarButton>
        <LunaToolbarSpace />
        <ToolbarIcon
          icon="wifi"
          title={t('wirelessMode')}
          disabled={wirelessDisabled}
          onClick={async () => {
            if (device) {
              try {
                await main.startWireless(device.id)
              } catch {
                notify(t('commonErr'), { icon: 'error' })
              }
            }
          }}
        />
        <ToolbarIcon
          icon="disconnect"
          title={t('disconnect')}
          disabled={
            !device || !isRemoteDevice(device.id) || device.type === 'offline'
          }
          onClick={async () => {
            if (device) {
              const [ip, port] = device.id.split(':')
              if (port) {
                await main.disconnectDevice(ip, toNum(port))
              } else {
                await main.disconnectDevice(ip)
              }
            }
          }}
        />
        <ToolbarIcon
          icon="delete"
          title={t('delete')}
          disabled={
            !device || !isRemoteDevice(device.id) || device.type !== 'offline'
          }
          onClick={async () => {
            if (device) {
              store.removeRemoteDevice(device.id)
            }
          }}
        />
        <LunaToolbarSeparator />
        <LunaToolbarInput
          keyName="filter"
          value={store.filter}
          placeholder={t('filter')}
          onChange={(val) => store.setFilter(val)}
        />
        <ToolbarIcon
          icon="refresh"
          title={t('refresh')}
          onClick={async () => {
            main.sendToWindow('main', 'refreshDevices')
            notify(t('deviceRefreshed'), { icon: 'success' })
          }}
        />
      </LunaToolbar>
      <CodePairModal
        visible={codePairModalVisible}
        onClose={() => setCodePairModalVisible(false)}
      />
      <WifiConnectModal
        visible={wifiConnectModalVisible}
        onClose={() => setWifiConnectModalVisible(false)}
        onOpenPair={() => setCodePairModalVisible(true)}
      />
    </>
  )
})

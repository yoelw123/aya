import { t } from 'common/util'
import LunaModal from 'luna-modal/react'
import { createPortal } from 'react-dom'
import { IModalProps } from 'share/common/types'
import { Input, Row } from 'share/renderer/components/setting'
import className from 'licia/className'
import { useEffect, useRef, useState } from 'react'
import LunaOtpInput from 'luna-otp-input/react'
import toNum from 'licia/toNum'
import trim from 'licia/trim'
import { notify } from 'share/renderer/lib/util'
import QRCode from 'qrcode'
import store from '../store'
import Style from './CodePairModal.module.scss'
import { LoadingCircle } from 'share/renderer/components/loading'

type PairMode = 'qr' | 'code'

function getSavedIpv4Hosts(): string[] {
  const seen = new Set<string>()
  for (const d of store.remoteDevices) {
    const match = d.id.match(/^(\d{1,3}(?:\.\d{1,3}){3})(?::\d+)?$/)
    if (match) {
      seen.add(match[1])
    }
  }
  return Array.from(seen)
}

export default function CodePairModal(props: IModalProps) {
  const [mode, setMode] = useState<PairMode>('qr')
  const [ip, setIp] = useState('')
  const [port, setPort] = useState('')
  const [password, setPassword] = useState('')
  const [isPairing, setIsPairing] = useState(false)
  const [qrImage, setQrImage] = useState('')
  const [qrStatus, setQrStatus] = useState('qrPairPreparing')
  const [qrDetail, setQrDetail] = useState('')
  const [qrDiag, setQrDiag] = useState('')
  const [qrError, setQrError] = useState('')
  const [secondsLeft, setSecondsLeft] = useState(0)
  const [qrAttempt, setQrAttempt] = useState(0)
  const qrSessionId = useRef('')
  const onCloseRef = useRef(props.onClose)
  onCloseRef.current = props.onClose

  useEffect(() => {
    if (!props.visible || mode === 'code') {
      setPassword('')
    }
  }, [props.visible, mode])

  useEffect(() => {
    if (!props.visible || mode !== 'qr') {
      return
    }

    let active = true
    let interval: ReturnType<typeof setInterval> | undefined
    let closeTimer: ReturnType<typeof setTimeout> | undefined
    let sessionId = ''

    setQrImage('')
    setQrDetail('')
    setQrDiag('')
    setQrError('')
    setQrStatus('qrPairPreparing')

    const offStatus = main.on(
      'qrPairStatus',
      (evt: {
        sessionId: string
        stage: string
        detail?: string
        diag?: string
      }) => {
        if (!active || !evt || evt.sessionId !== qrSessionId.current) {
          return
        }
        if (evt.diag !== undefined) {
          setQrDiag(evt.diag)
        }
        if (evt.stage === 'waiting') {
          setQrStatus('qrPairWaiting')
          setQrDetail('')
        } else if (evt.stage === 'pairing') {
          setQrStatus('qrPairPairing')
          setQrDetail(evt.detail || '')
        } else if (evt.stage === 'connecting') {
          setQrStatus('qrPairConnecting')
          setQrDetail(evt.detail || '')
        } else if (evt.stage === 'connected') {
          setQrStatus('qrPairConnected')
          setQrDetail(evt.detail || '')
        } else if (evt.stage === 'paired') {
          setQrStatus('qrPairPaired')
          setQrDetail(evt.detail || '')
        }
      }
    )

    async function startQrPairing() {
      try {
        const session = await main.createQrPairSession()
        sessionId = session.id
        if (!active) {
          await main.cancelQrPairSession(session.id)
          return
        }
        qrSessionId.current = session.id
        const image = await QRCode.toDataURL(session.qrContent, {
          width: 184,
          margin: 2,
          errorCorrectionLevel: 'M',
        })
        if (!active) {
          await main.cancelQrPairSession(session.id)
          return
        }
        setQrImage(image)
        setQrStatus('qrPairWaiting')

        const updateCountdown = () => {
          setSecondsLeft(
            Math.max(0, Math.ceil((session.expiresAt - Date.now()) / 1000))
          )
        }
        updateCountdown()
        interval = setInterval(updateCountdown, 1000)

        const knownHosts = getSavedIpv4Hosts()
        const result = await main.waitQrPairSession(session.id, knownHosts)
        if (!active || result.cancelled) {
          return
        }
        qrSessionId.current = ''
        if (interval) {
          clearInterval(interval)
        }
        setQrStatus(result.connected ? 'qrPairConnected' : 'qrPairPaired')
        notify(t(result.connected ? 'qrPairConnected' : 'qrPairPaired'), {
          icon: 'success',
        })
        main.sendToWindow('main', 'refreshDevices')
        closeTimer = setTimeout(() => onCloseRef.current(), 1200)
      } catch (err) {
        if (!active) {
          return
        }
        if (interval) {
          clearInterval(interval)
        }
        const reason = err instanceof Error ? err.message : String(err)
        setQrStatus('qrPairFailed')
        setQrError(reason)
      }
    }

    startQrPairing()

    return () => {
      active = false
      if (typeof offStatus === 'function') {
        offStatus()
      }
      if (interval) {
        clearInterval(interval)
      }
      if (closeTimer) {
        clearTimeout(closeTimer)
      }
      if (sessionId) {
        main.cancelQrPairSession(sessionId).catch(() => undefined)
      }
      if (qrSessionId.current === sessionId) {
        qrSessionId.current = ''
      }
    }
  }, [mode, props.visible, qrAttempt])

  const cleanIp = trim(ip)
  const portNum = toNum(trim(port))
  const cleanPassword = trim(password)
  const disabled =
    isPairing ||
    !cleanIp ||
    !Number.isInteger(portNum) ||
    portNum < 1 ||
    portNum > 65535 ||
    cleanPassword.length < 6

  async function pair() {
    if (disabled) {
      return
    }
    setIsPairing(true)
    try {
      await main.pairDevice(cleanIp, portNum, cleanPassword)
      notify(t('pairSuccess'), { icon: 'success' })
      main.sendToWindow('main', 'refreshDevices')
      props.onClose()
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err)
      notify(t('pairFailed', { reason }), {
        icon: 'error',
      })
    }
    setIsPairing(false)
  }

  function close() {
    if (qrSessionId.current) {
      main.cancelQrPairSession(qrSessionId.current).catch(() => undefined)
      qrSessionId.current = ''
    }
    props.onClose()
  }

  return createPortal(
    <LunaModal
      title={t('pairDevice')}
      visible={props.visible}
      onClose={close}
      width={420}
    >
      <div className={Style.tabs} role="tablist" aria-label={t('pairDevice')}>
        <button
          type="button"
          role="tab"
          aria-selected={mode === 'qr'}
          className={className(Style.tab, { [Style.active]: mode === 'qr' })}
          onClick={() => setMode('qr')}
        >
          {t('qrPairing')}
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={mode === 'code'}
          className={className(Style.tab, { [Style.active]: mode === 'code' })}
          onClick={() => setMode('code')}
        >
          {t('codePairing')}
        </button>
      </div>
      {mode === 'qr' ? (
        <div className={Style.qrPanel} role="tabpanel">
          <div className={Style.qrHint}>{t('qrPairHint')}</div>
          <div className={Style.qrImage}>
            {qrImage ? (
              <img src={qrImage} alt={t('qrPairing')} />
            ) : (
              <LoadingCircle className={Style.qrLoading} />
            )}
          </div>
          <div
            className={className(Style.qrStatus, {
              [Style.error]: qrStatus === 'qrPairFailed',
              [Style.success]:
                qrStatus === 'qrPairConnected' || qrStatus === 'qrPairPaired',
            })}
          >
            {t(qrStatus, { seconds: secondsLeft, target: qrDetail })}
          </div>
          {qrStatus === 'qrPairWaiting' &&
            secondsLeft > 0 &&
            secondsLeft <= 105 && (
              <div className={Style.qrSlowHint}>{t('qrPairSlowHint')}</div>
            )}
          {qrDiag && <div className={Style.qrDiag}>{qrDiag}</div>}
          {qrError && <div className={Style.qrError}>{qrError}</div>}
          {qrStatus === 'qrPairFailed' && (
            <button
              type="button"
              className={className('modal-button', 'button', 'primary')}
              onClick={() => setQrAttempt((attempt) => attempt + 1)}
            >
              {t('retry')}
            </button>
          )}
        </div>
      ) : (
        <div role="tabpanel">
          <Row className="modal-setting-row">
            <Input
              title={t('ipAddress')}
              value={ip}
              onChange={(ip) => setIp(ip)}
            />
            <Input
              title={t('port')}
              value={port}
              onChange={(port) => setPort(port)}
            />
          </Row>
          <div className={Style.pairingCode}>
            <div className={Style.pairingCodeTitle}>{t('pairingCode')}</div>
            <LunaOtpInput
              onChange={(password) => {
                setPassword(password)
              }}
            />
          </div>
          <div
            className={className('modal-button', 'button', 'primary', {
              disabled,
            })}
            onClick={pair}
          >
            {isPairing ? (
              <LoadingCircle className={Style.loading} />
            ) : (
              t('pair')
            )}
          </div>
        </div>
      )}
    </LunaModal>,
    document.body
  )
}

/**
 * dsh-forma — browser half.
 *
 * Adds a "Sculta live" sidebar tab and a compact session-header button that opens
 * it. The panel polls the hidden `.sculta-live/<session>/state.json` and
 * `preview.png` files that the Host writes after each modeling step, through the
 * workspace-files Remote, and shows the last valid preview beside the step
 * status, bounds, part count, and any rollback error.
 */
window.__ModuleLoader__.load({
  id: 'dsh-forma',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const { useCallback, useEffect, useRef, useState } = React

    const NS = 'sculta'
    const LIVE_KIND = 'sculta-live'
    const LIVE_ID = 'dsh-forma/sculta-live'
    const POLL_MS = 700

    const en = {
      'tab.title': 'Sculta live',
      'guide.title': 'Sculta live preview',
      'guide.description': 'Watch the current 3D scene update after each modeling step.',
      'button': '3D live',
      'open': 'Open the Sculta live preview',
      'status.waiting': 'Waiting for a modeling step',
      'status.pending': 'Rendering preview…',
      'status.live': 'Live',
      'status.error': 'Step failed',
      'status.previewError': 'Preview failed',
      'status.paused': 'Paused',
      'status.unavailable': 'Preview unavailable',
      'waiting.body': 'Run sculta_eval or sculta_mesh; the current scene appears here and refreshes after each step.',
      'image.alt': 'Live Sculta preview',
      'meta.parts': 'Parts',
      'meta.bounds': 'Bounds',
      'meta.mesh': 'Mesh',
      'meta.updated': 'Updated',
      'meta.step': 'Step',
      'action.pause': 'Pause live updates',
      'action.resume': 'Resume live updates',
      'action.refresh': 'Refresh now',
      'error.kept': 'Last valid preview is kept.',
      'error.step': 'The step failed and Sculta rolled it back.',
      'error.preview': 'The preview refresh failed.',
      'mesh.summary': '{verts} v · {faces} f',
      'paused.note': 'Live refresh is paused. Resume to keep following the model.',
      'waiting.image': 'No preview yet',
      'unavailable.body': 'The preview feed could not be read.',
    }

    const zh = {
      'tab.title': 'Sculta 实时预览',
      'guide.title': 'Sculta 实时预览',
      'guide.description': '每一步建模后查看当前三维场景的更新。',
      'button': '3D 实时',
      'open': '打开 Sculta 实时预览',
      'status.waiting': '等待建模步骤',
      'status.pending': '正在渲染预览…',
      'status.live': '实时',
      'status.error': '步骤失败',
      'status.previewError': '预览失败',
      'status.paused': '已暂停',
      'status.unavailable': '预览不可用',
      'waiting.body': '运行 sculta_eval 或 sculta_mesh；当前场景会显示在这里，并在每一步后刷新。',
      'image.alt': 'Sculta 实时预览',
      'meta.parts': '部件',
      'meta.bounds': '尺寸',
      'meta.mesh': '网格',
      'meta.updated': '更新于',
      'meta.step': '步骤',
      'action.pause': '暂停实时刷新',
      'action.resume': '恢复实时刷新',
      'action.refresh': '立即刷新',
      'error.kept': '保留上一次有效预览。',
      'error.step': '该步骤失败，Sculta 已回滚。',
      'error.preview': '预览刷新失败。',
      'mesh.summary': '{verts} 顶点 · {faces} 面',
      'paused.note': '实时刷新已暂停。恢复后会继续跟随模型。',
      'waiting.image': '暂无预览',
      'unavailable.body': '无法读取预览数据。',
    }

    /** One path segment, matching the Host's sanitizer exactly. */
    function liveKey(sessionId) {
      const key = String(sessionId == null ? '' : sessionId).replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 96)
      return key === '' ? 'session' : key
    }

    function statePath(sessionId) {
      return `.sculta-live/${liveKey(sessionId)}/state.json`
    }

    function imagePath(sessionId) {
      return `.sculta-live/${liveKey(sessionId)}/preview.png`
    }

    function statusColor(status, unavailable) {
      if (unavailable) return 'var(--dsw-alias-state-error-primary)'
      if (status === 'error' || status === 'preview-error') return 'var(--dsw-alias-state-error-primary)'
      if (status === 'pending') return 'var(--dsw-alias-state-warn-primary)'
      if (status === 'ok') return 'var(--dsw-alias-state-success-primary)'
      return 'var(--dsw-alias-state-idle-primary)'
    }

    function round(value) {
      const number = Number(value)
      return Number.isFinite(number) ? Number(number.toFixed(1)) : 0
    }

    function formatTime(value) {
      const date = new Date(Number(value))
      if (!Number.isFinite(date.getTime())) return '—'
      return date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' })
    }

    function LiveGlyph() {
      return h('svg', { viewBox: '0 0 24 24', width: 20, height: 20, 'aria-hidden': true, fill: 'none' },
        h('path', { d: 'M12 2.8 21 8v8l-9 5.2L3 16V8l9-5.2Z', stroke: 'currentColor', strokeWidth: 1.5, strokeLinejoin: 'round' }),
        h('path', { d: 'M3 8l9 5.2L21 8M12 13.2V21', stroke: 'currentColor', strokeWidth: 1.5, strokeLinejoin: 'round' }))
    }

    const buttonStyle = {
      display: 'inline-flex',
      alignItems: 'center',
      gap: 6,
      height: 28,
      padding: '0 8px',
      border: '1px solid var(--dsw-alias-border-l1)',
      borderRadius: 8,
      background: 'transparent',
      color: 'var(--dsw-alias-label-secondary)',
      cursor: 'pointer',
      font: 'inherit',
      fontSize: 12,
      lineHeight: 1,
      whiteSpace: 'nowrap',
    }

    const toolButtonStyle = {
      ...buttonStyle,
      height: 26,
      padding: '0 9px',
      color: 'var(--dsw-alias-label-primary)',
    }

    function LiveButton(props) {
      const { t, open } = props
      return h('button', {
        type: 'button',
        style: buttonStyle,
        title: t('open'),
        'aria-label': t('open'),
        onClick: open,
      },
        h('span', {
          'aria-hidden': true,
          style: {
            width: 8,
            height: 8,
            borderRadius: 4,
            background: 'var(--dsw-alias-brand-primary)',
            boxShadow: '0 0 0 2px color-mix(in srgb, var(--dsw-alias-brand-primary) 18%, transparent)',
          },
        }),
        t('button'))
    }

    function MetaRow(props) {
      return h('div', { style: { display: 'contents' } },
        h('dt', { style: { color: 'var(--dsw-alias-label-secondary)' } }, props.label),
        h('dd', { style: { margin: 0, color: 'var(--dsw-alias-label-primary)' } }, props.children))
    }

    function LivePanel(props) {
      const { sessionId, t, readState, readImage } = props
      const [paused, setPaused] = useState(false)
      const [nonce, setNonce] = useState(0)
      const [view, setView] = useState({
        phase: 'waiting',
        data: null,
        imageUrl: null,
        message: null,
      })
      const imageRef = useRef(null)
      const revisionRef = useRef(0)

      const refresh = useCallback(() => setNonce(current => current + 1), [])

      // Keep the last image alive while paused; only a new image or unmount releases it.
      useEffect(() => () => {
        if (imageRef.current !== null) URL.revokeObjectURL(imageRef.current)
        imageRef.current = null
      }, [])

      useEffect(() => {
        revisionRef.current = 0
        setView({ phase: 'waiting', data: null, imageUrl: null, message: null })
        return () => {
          if (imageRef.current !== null) {
            URL.revokeObjectURL(imageRef.current)
            imageRef.current = null
          }
        }
      }, [sessionId])

      useEffect(() => {
        if (paused) return undefined
        let active = true
        let timer
        const controller = new AbortController()

        const revoke = () => {
          if (imageRef.current !== null) {
            URL.revokeObjectURL(imageRef.current)
            imageRef.current = null
          }
        }

        const tick = async () => {
          if (!active) return
          try {
            const state = await readState(controller.signal)
            if (!active) return
            if (!state.ok) {
              const missing = state.error?.code === 'workspace-file/not-found'
              setView(current => ({
                ...current,
                phase: missing ? 'waiting' : 'unavailable',
                message: missing ? null : (state.error?.message ?? ''),
              }))
              return
            }
            let data
            try {
              data = JSON.parse(state.value.text)
            } catch (error) {
              setView(current => ({ ...current, phase: 'unavailable', message: String(error) }))
              return
            }
            setView(current => ({ ...current, data, phase: 'ready', message: null }))
            const revision = Number(data.imageRevision) || 0
            if (revision > revisionRef.current) {
              const image = await readImage(controller.signal)
              if (!active) return
              if (image.ok) {
                const url = URL.createObjectURL(new Blob([image.value.data], { type: 'image/png' }))
                revoke()
                imageRef.current = url
                revisionRef.current = revision
                setView(current => ({ ...current, imageUrl: url }))
              }
            }
          } catch (error) {
            if (!active) return
            if (error && error.name === 'AbortError') return
            setView(current => ({
              ...current,
              phase: 'unavailable',
              message: error instanceof Error ? error.message : String(error),
            }))
          } finally {
            if (active) timer = setTimeout(tick, POLL_MS)
          }
        }

        tick()
        return () => {
          active = false
          clearTimeout(timer)
          controller.abort()
        }
      }, [paused, nonce, readState, readImage])

      const data = view.data
      const status = data ? data.status : null
      const unavailable = view.phase === 'unavailable'
      const pending = status === 'pending'
      const errorText = data && data.error ? String(data.error.message) : ''
      const dot = statusColor(status, unavailable)
      const parts = data && Array.isArray(data.parts) ? data.parts : []
      const verts = parts.reduce((sum, part) => sum + (Number(part.verts) || 0), 0)
      const faces = parts.reduce((sum, part) => sum + (Number(part.faces) || 0), 0)
      const bounds = data && data.bounds && Array.isArray(data.bounds.size) ? data.bounds.size : null
      const size = bounds ? bounds.map(round).join(' × ') : null
      const unit = data && data.unit ? data.unit : ''

      const statusText = paused
        ? t('status.paused')
        : unavailable ? t('status.unavailable')
          : !data ? t('status.waiting')
            : status === 'pending' ? t('status.pending')
              : status === 'error' ? t('status.error')
                : status === 'preview-error' ? t('status.previewError')
                  : t('status.live')

      return h('div', {
        'data-sculta-live': true,
        style: {
          display: 'flex',
          flexDirection: 'column',
          gap: 12,
          height: '100%',
          minHeight: 0,
          padding: 16,
          overflowY: 'auto',
          color: 'var(--dsw-alias-label-primary)',
          fontSize: 13,
        },
      },
      h('div', { style: { display: 'flex', alignItems: 'center', gap: 8 } },
        h('span', { 'aria-hidden': true, style: { width: 9, height: 9, borderRadius: 5, background: dot } }),
        h('strong', { style: { fontWeight: 600 } }, t('tab.title')),
        h('span', { style: { color: 'var(--dsw-alias-label-secondary)', fontSize: 12 } }, statusText),
        h('span', { style: { flex: 1 } }),
        h('button', {
          type: 'button',
          style: toolButtonStyle,
          title: paused ? t('action.resume') : t('action.pause'),
          'aria-pressed': paused,
          onClick: () => setPaused(current => !current),
        }, paused ? t('action.resume') : t('action.pause')),
        h('button', { type: 'button', style: toolButtonStyle, title: t('action.refresh'), onClick: refresh }, t('action.refresh'))),

      h('div', {
        style: {
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
          minHeight: 220,
          padding: 8,
          border: '1px solid var(--dsw-alias-border-l1)',
          borderRadius: 10,
          background: 'var(--dsw-alias-bg-layer-1)',
          overflow: 'hidden',
        },
      },
      view.imageUrl
        ? h('img', {
          src: view.imageUrl,
          alt: t('image.alt'),
          style: {
            display: 'block',
            maxWidth: '100%',
            maxHeight: 'min(52vh, 520px)',
            objectFit: 'contain',
            opacity: paused ? 0.85 : 1,
          },
        })
        : h('span', { style: { color: 'var(--dsw-alias-label-secondary)', fontSize: 12 } },
          unavailable ? t('unavailable.body') : t('waiting.image'))),

      pending
        ? h('div', { style: { color: 'var(--dsw-alias-state-warn-primary)', fontSize: 12 } }, t('status.pending'))
        : null,

      paused
        ? h('div', {
          style: {
            padding: '8px 10px',
            borderRadius: 8,
            background: 'var(--dsw-alias-bg-layer-2)',
            color: 'var(--dsw-alias-label-secondary)',
            fontSize: 12,
          },
        }, t('paused.note'))
        : null,

      data && data.error
        ? h('div', {
          role: 'alert',
          style: {
            padding: '10px 12px',
            border: '1px solid var(--dsw-alias-state-error-primary)',
            borderRadius: 8,
            background: 'color-mix(in srgb, var(--dsw-alias-state-error-primary) 8%, transparent)',
            color: 'var(--dsw-alias-label-primary)',
            fontSize: 12,
            overflowWrap: 'anywhere',
          },
        },
        h('div', { style: { fontWeight: 600, color: 'var(--dsw-alias-state-error-primary)' } },
          data.status === 'preview-error' ? t('error.preview') : t('error.step')),
        h('div', { style: { marginTop: 4 } }, errorText.length > 600 ? `${errorText.slice(0, 600)}…` : errorText),
        h('div', { style: { marginTop: 4, color: 'var(--dsw-alias-label-secondary)' } }, t('error.kept')))
        : null,

      !data && !unavailable
        ? h('p', { style: { margin: 0, color: 'var(--dsw-alias-label-secondary)', lineHeight: 1.5 } }, t('waiting.body'))
        : null,

      data
        ? h('dl', {
          style: {
            display: 'grid',
            gridTemplateColumns: 'auto 1fr',
            gap: '5px 12px',
            margin: 0,
            fontSize: 12,
          },
        },
        h(MetaRow, { label: t('meta.parts') }, String(data.partCount ?? 0)),
        size ? h(MetaRow, { label: t('meta.bounds') }, `${size} ${unit}`) : null,
        h(MetaRow, { label: t('meta.mesh') }, t('mesh.summary', { verts, faces })),
        h(MetaRow, { label: t('meta.step') }, `${data.tool ?? '—'} · ${data.label || '—'}`),
        h(MetaRow, { label: t('meta.updated') }, formatTime(data.updatedAt)))
        : null,

      data && status === 'ok' && Number(data.imageRevision) === 0
        ? h('div', { style: { color: 'var(--dsw-alias-label-secondary)', fontSize: 12 } }, t('waiting.body'))
        : null)
    }

    return {
      inject: ['slots', 'locale', 'sidebarRight', 'sidebarRightTabs', 'remote', 'remote.workspaceFiles'],
      apply(ctx) {
        const t = ctx.locale.bind(NS)
        ctx.effect(() => ctx.locale.register(NS, { en, zh }), 'dsh-forma: live preview copy')

        ctx.effect(() => ctx.sidebarRightTabs.register({
          id: LIVE_ID,
          kind: LIVE_KIND,
          priority: 'extension',
          title: () => t('tab.title'),
          guide: [{
            id: 'live',
            order: 35,
            title: () => t('guide.title'),
            description: () => t('guide.description'),
            icon: LiveGlyph,
          }],
        }), 'dsh-forma: live tab type')

        ctx.slots.inject('sidebar.right.pane.tab', () => ctx.slots.register({
          name: 'sidebar.right.pane.tab',
          key: LIVE_ID,
          locale: NS,
          inject: sessionId => ({
            readState: signal => ctx.remote.workspaceFiles.read(sessionId, statePath(sessionId), {}, signal),
            readImage: signal => ctx.remote.workspaceFiles.readBytes(sessionId, imagePath(sessionId), {}, signal),
          }),
        }, LivePanel))

        ctx.slots.inject('conversation.session.header.actions', () => ctx.slots.register({
          name: 'conversation.session.header.actions',
          id: 'sculta-live',
          order: 30,
          locale: NS,
          inject: () => ({
            open: () => {
              try {
                ctx.sidebarRight.openTab(LIVE_KIND)
              } catch {
                // No dock pane is available yet; the header button stays harmless.
              }
            },
          }),
        }, LiveButton))
      },
    }
  },
})

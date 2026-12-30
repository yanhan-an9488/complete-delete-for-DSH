/**
 * complete-delete — browser half.
 *
 * Adds a destructive "Delete conversation…" row to every Session context menu
 * and owns the confirmation dialog plus local feedback. The actual deletion
 * happens only in the Host through a same-origin POST; this module never
 * touches the filesystem or another plugin's DOM.
 */
window.__ModuleLoader__.load({
  id: 'complete-delete',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const { useEffect, useRef, useSyncExternalStore } = React

    const NS = 'sessionDelete'
    const DELETE_URL = '/session-delete/delete'

    const en = {
      'menu.delete': 'Delete conversation…',
      'dialog.title': 'Delete conversation?',
      'dialog.desc': 'The conversation history will be permanently deleted from this device. This cannot be undone. Any work still running in this conversation will be stopped.',
      'dialog.scope': 'Only this conversation’s DSH record is removed. Hidden subagent records and shared attachment files remain.',
      'dialog.cancel': 'Cancel',
      'dialog.delete': 'Delete conversation',
      'dialog.deleting': 'Deleting…',
      'dialog.close': 'Close',
      'dialog.untitled': 'Untitled conversation',
      'notice.deleted': 'Conversation deleted',
      'notice.deletedWithWarnings': 'Conversation deleted, but some cleanup did not finish. Check the DSH log for details.',
      'error.invalid_request': 'The delete request was invalid. Nothing was deleted.',
      'error.forbidden': 'Only the owner of this device can delete conversations.',
      'error.not_found': 'This conversation no longer exists. It may already have been deleted.',
      'error.conflict': 'This conversation is already being deleted.',
      'error.unsupported_backend': 'This version of the delete plugin supports DSH’s built-in JSONL session storage only.',
      'error.live_session_unsupported': 'The live session could not be stopped safely. Restart DSH and try again.',
      'error.delete_failed': 'The conversation could not be fully deleted. Check the DSH log and try again.',
      'error.network': 'Could not reach DSH. Make sure the app is still running, then try again.',
      'error.timeout': 'The delete request took too long. Check whether the conversation is gone, then try again if needed.',
      'error.unknown': 'Delete failed: {detail}',
    }

    const zh = {
      'menu.delete': '删除对话…',
      'dialog.title': '删除对话？',
      'dialog.desc': '这段对话历史将从这台设备上永久删除，无法恢复。其中仍在运行的任务会被停止。',
      'dialog.scope': '只删除这段对话的 DSH 记录；隐藏的子代理记录和共享附件文件会保留。',
      'dialog.cancel': '取消',
      'dialog.delete': '删除对话',
      'dialog.deleting': '正在删除…',
      'dialog.close': '关闭',
      'dialog.untitled': '未命名对话',
      'notice.deleted': '对话已删除',
      'notice.deletedWithWarnings': '对话已删除，但部分清理未完成。请查看 DSH 日志了解详情。',
      'error.invalid_request': '删除请求无效，未执行任何操作。',
      'error.forbidden': '只有这台设备的所有者可以删除对话。',
      'error.not_found': '找不到这个对话，它可能已经被删除。',
      'error.conflict': '这个对话正在被删除，请稍候。',
      'error.unsupported_backend': '当前 DSH 使用的会话存储不受此插件支持。',
      'error.live_session_unsupported': '无法安全停止这个对话的实时实例。请重启 DSH 后再试。',
      'error.delete_failed': '对话没有完整删除。请查看 DSH 日志后重试。',
      'error.network': '无法连接到 DSH。请确认应用仍在运行，然后重试。',
      'error.timeout': '删除请求超时。请先确认对话是否已被删除；如仍存在，再重试。',
      'error.unknown': '删除失败：{detail}',
    }

    const KNOWN_ERRORS = new Set([
      'invalid_request', 'forbidden', 'not_found', 'conflict', 'unsupported_backend',
      'live_session_unsupported', 'delete_failed', 'network', 'timeout',
    ])

    // Theme-token-only styling; values copied from the shipped Menu, Modal and
    // outline-button styling so the plugin controls sit beside host controls.
    const CSS = `
      .sd-menu-item {
        box-sizing: border-box;
        display: flex;
        align-items: center;
        gap: 6px;
        width: 100%;
        min-height: var(--dsh-menu-row-height, 30px);
        padding: 6px 8px;
        border: none;
        border-radius: var(--dsw-radius-md, 8px);
        background: transparent;
        cursor: pointer;
        font-family: inherit;
        font-size: 13px;
        line-height: 20px;
        color: var(--dsw-alias-state-error-primary);
        text-align: left;
      }
      .sd-menu-item:hover {
        background: var(--dsw-alias-interactive-bg-hover-danger, var(--dsw-alias-interactive-bg-hover, rgba(127, 127, 127, .12)));
      }
      .sd-menu-item:focus-visible {
        background: var(--dsw-alias-interactive-bg-hover-danger, var(--dsw-alias-interactive-bg-hover, rgba(127, 127, 127, .12)));
        outline: none;
      }
      .sd-menu-icon {
        display: inline-flex;
        flex: none;
        align-items: center;
        justify-content: center;
        width: 14px;
        height: 14px;
      }
      .sd-menu-label {
        flex: 1;
        min-width: 0;
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
      }
      .sd-dialog {
        box-sizing: border-box;
        width: min(392px, calc(100vw - 32px));
        max-height: calc(100vh - 48px);
        margin: auto;
        padding: 0;
        overflow: hidden;
        border: 0;
        border-radius: var(--dsw-radius-panel, 16px);
        background: var(--dsw-alias-bg-layer-2);
        color: var(--dsw-alias-label-primary);
        box-shadow: var(--dsw-elevation-prominent, 0 18px 50px rgba(0, 0, 0, .28));
        font-family: inherit;
        font-size: 14px;
      }
      .sd-dialog::backdrop {
        background: var(--dsw-alias-bg-mask-1, rgba(0, 0, 0, .45));
        backdrop-filter: var(--dsw-mask-blur, blur(2px));
      }
      @media (prefers-reduced-motion: no-preference) {
        .sd-dialog[open] { animation: sd-dialog-in var(--ds-transition-duration, 140ms) var(--ds-ease-in-out, ease-out); }
        @keyframes sd-dialog-in { from { opacity: 0; } to { opacity: 1; } }
      }
      .sd-card {
        display: flex;
        flex-direction: column;
        gap: 18px;
        padding: 0 0 24px;
        max-height: calc(100vh - 48px);
        overflow: auto;
      }
      .sd-header {
        display: flex;
        align-items: flex-start;
        justify-content: space-between;
        gap: 8px;
        padding: 22px 24px 0;
      }
      .sd-title {
        display: flex;
        align-items: flex-start;
        gap: 8px;
        margin: 0;
        font-size: 16px;
        line-height: 24px;
        font-weight: 500;
        color: var(--dsw-alias-label-primary);
      }
      .sd-warning {
        flex: none;
        margin-top: 3px;
        color: var(--dsw-alias-state-error-primary);
      }
      .sd-close {
        flex: none;
        display: inline-flex;
        align-items: center;
        justify-content: center;
        width: 28px;
        height: 28px;
        padding: 0;
        border: none;
        border-radius: var(--dsw-radius-sm, 6px);
        background: transparent;
        color: var(--dsw-alias-label-secondary);
        cursor: pointer;
      }
      .sd-close:hover:not(:disabled) {
        background: var(--dsw-alias-interactive-bg-hover, rgba(127, 127, 127, .12));
      }
      .sd-close:disabled { opacity: .4; cursor: not-allowed; }
      .sd-desc {
        margin: 0;
        padding: 0 24px;
        font-size: 14px;
        line-height: 22px;
        color: var(--dsw-alias-label-primary);
      }
      .sd-target {
        margin: -4px 24px 0;
        padding: 8px 10px;
        max-height: 84px;
        overflow: auto;
        border-radius: var(--dsw-radius-sm, 6px);
        background: var(--dsw-alias-bg-layer-1);
        font-size: 13px;
        line-height: 20px;
        color: var(--dsw-alias-label-secondary);
        overflow-wrap: anywhere;
      }
      .sd-note {
        margin: -10px 24px 0;
        font-size: 12px;
        line-height: 18px;
        color: var(--dsw-alias-label-secondary);
      }
      .sd-error {
        margin: 0 24px;
        padding: 8px 10px;
        border-radius: var(--dsw-radius-sm, 6px);
        background: var(--dsw-alias-bg-base);
        border: 0.5px solid var(--dsw-alias-state-error-primary);
        font-size: 12px;
        line-height: 18px;
        color: var(--dsw-alias-state-error-primary);
        overflow-wrap: anywhere;
      }
      .sd-status {
        margin: 0;
        padding: 0 24px;
        font-size: 12px;
        line-height: 18px;
        color: var(--dsw-alias-label-secondary);
      }
      .sd-footer {
        display: flex;
        flex-wrap: wrap;
        align-items: center;
        justify-content: flex-end;
        gap: 8px;
        padding: 2px 24px 0;
      }
      .sd-btn {
        box-sizing: border-box;
        display: inline-flex;
        align-items: center;
        justify-content: center;
        height: 36px;
        padding: 0 14px;
        border: 0.5px solid transparent;
        border-radius: var(--dsw-radius-md, 8px);
        background: transparent;
        color: var(--dsw-alias-label-primary);
        font-family: inherit;
        font-size: 14px;
        line-height: 22px;
        cursor: pointer;
      }
      .sd-btn:disabled { opacity: .4; cursor: not-allowed; }
      .sd-btn-outline {
        box-shadow: inset 0 0 0 var(--dsh-hairline-width, .5px) var(--dsw-alias-border-l3, var(--dsw-alias-border-l2, rgba(127, 127, 127, .35)));
      }
      .sd-btn-outline:hover:not(:disabled) {
        background: var(--dsw-alias-interactive-bg-hover, rgba(127, 127, 127, .12));
      }
      .sd-btn-danger:not(:disabled) { color: var(--dsw-alias-state-error-primary); }
      .sd-notice {
        position: fixed;
        top: 40px;
        left: 50%;
        z-index: 1100;
        transform: translateX(-50%);
        display: flex;
        align-items: center;
        gap: 10px;
        width: max-content;
        max-width: min(640px, calc(100vw - 48px));
        padding: 12px 16px;
        border-radius: var(--dsw-radius-lg, 12px);
        background: var(--dsw-alias-toast-bg);
        color: var(--dsw-alias-toast-label);
        box-shadow: var(--dsw-shadow-lv3);
        font-family: inherit;
        font-size: 14px;
        line-height: 22px;
        pointer-events: none;
      }
      .sd-notice-text { min-width: 0; overflow-wrap: anywhere; }
      .sd-notice-icon {
        flex: none;
        display: inline-flex;
        align-items: center;
        justify-content: center;
      }
      .sd-notice-icon svg { width: 16px; height: 16px; }
      .sd-notice-success .sd-notice-icon { color: var(--dsw-alias-state-success-primary); }
      .sd-notice-warning .sd-notice-icon {
        color: var(--dsw-alias-state-warn-label, var(--dsw-alias-state-warn-primary));
      }
    `

    /**
     * Minimal external store shared by the menu, the dialog and the notice.
     * @param {object} initial - initial state.
     */
    function createStore(initial) {
      let state = initial
      const listeners = new Set()
      return {
        getState: () => state,
        setState: (updater) => {
          const next = typeof updater === 'function' ? updater(state) : { ...state, ...updater }
          if (next === state) return
          state = next
          for (const listener of [...listeners]) listener()
        },
        subscribe: (listener) => {
          listeners.add(listener)
          return () => { listeners.delete(listener) }
        },
      }
    }

    function TrashIcon({ size = 14 }) {
      return h('svg', {
        width: size, height: size, viewBox: '0 0 16 16', fill: 'none', 'aria-hidden': true,
        stroke: 'currentColor', strokeWidth: 1.4, strokeLinecap: 'round', strokeLinejoin: 'round',
      },
      h('path', { d: 'M2.6 4.4h10.8' }),
      h('path', { d: 'M5.7 4.4V3.2c0-.45.36-.8.8-.8h3c.44 0 .8.35.8.8v1.2' }),
      h('path', { d: 'M4.1 4.4l.55 8.1c.04.6.54 1.06 1.14 1.06h4.42c.6 0 1.1-.46 1.14-1.06l.55-8.1' }),
      h('path', { d: 'M6.6 6.9v3.9M9.4 6.9v3.9' }))
    }

    function WarningIcon({ className = 'sd-warning' } = {}) {
      return h('svg', {
        width: 18, height: 18, viewBox: '0 0 18 18', fill: 'none', 'aria-hidden': true,
        className,
      },
      h('path', {
        d: 'M9 2.4 16.1 14.7H1.9L9 2.4Z', stroke: 'currentColor', strokeWidth: 1.4, strokeLinejoin: 'round',
      }),
      h('path', { d: 'M9 6.7v3.6', stroke: 'currentColor', strokeWidth: 1.5, strokeLinecap: 'round' }),
      h('circle', { cx: 9, cy: 12.3, r: 0.85, fill: 'currentColor' }))
    }

    function CloseIcon() {
      return h('svg', {
        width: 14, height: 14, viewBox: '0 0 14 14', fill: 'none', 'aria-hidden': true,
        stroke: 'currentColor', strokeWidth: 1.4, strokeLinecap: 'round',
      },
      h('path', { d: 'M2.8 2.8l8.4 8.4M11.2 2.8l-8.4 8.4' }))
    }

    function CheckIcon() {
      return h('svg', {
        width: 16, height: 16, viewBox: '0 0 16 16', fill: 'none', 'aria-hidden': true,
        stroke: 'currentColor', strokeWidth: 1.6, strokeLinecap: 'round', strokeLinejoin: 'round',
      }, h('path', { d: 'M3 8.5l3.2 3.1L13 4.9' }))
    }

    return {
      inject: ['slots', 'locale', 'sessions', 'uiWorkspace'],

      apply(ctx) {
        const store = createStore({ dialog: null, notice: null })
        let noticeSeq = 0

        /** @param {string} sessionId @param {string} title */
        function openDialog(sessionId, title) {
          store.setState((state) => ({
            ...state,
            dialog: { sessionId, title: title || sessionId, phase: 'confirm', error: null },
          }))
        }

        function dismissDialog() {
          if (store.getState().dialog?.phase === 'deleting') return
          store.setState((state) => (state.dialog === null ? state : { ...state, dialog: null }))
        }

        function showNotice(title, kind = 'success') {
          noticeSeq += 1
          store.setState((state) => ({ ...state, notice: { id: noticeSeq, title, kind } }))
        }

        function clearNotice(id) {
          store.setState((state) => (state.notice?.id === id ? { ...state, notice: null } : state))
        }

        /**
         * The current main view's Session id is private to ui-workspace; read
         * the same fields its navigation owns (falls back gracefully if a
         * future build renames them).
         * @returns {string | undefined} current conversation id.
         */
        function mainSessionId() {
          try {
            const ui = ctx.get('uiWorkspace') ?? ctx.uiWorkspace
            if (typeof ui?.mainReference?.sessionId === 'string') return ui.mainReference.sessionId
            return ui?.selection?.getSnapshot?.()?.sessionId
          } catch {
            return undefined
          }
        }

        /** @param {string} sessionId */
        async function requestDelete(sessionId) {
          let response
          try {
            response = await fetch(DELETE_URL, {
              method: 'POST',
              credentials: 'same-origin',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ sessionId }),
              signal: AbortSignal.timeout(60000),
            })
          } catch (error) {
            if (error?.name === 'TimeoutError') {
              throw { code: 'timeout', message: 'The delete request timed out.' }
            }
            throw { code: 'network', message: error?.message ?? String(error) }
          }
          let payload
          try { payload = await response.json() } catch { payload = null }
          if (response.ok && payload?.ok === true) return payload
          const failure = payload?.error
          throw {
            code: typeof failure?.code === 'string' ? failure.code : 'unknown',
            message: typeof failure?.message === 'string' ? failure.message : `HTTP ${response.status}`,
            status: response.status,
          }
        }

        async function confirmDialog() {
          const current = store.getState().dialog
          if (current === null || current.phase === 'deleting') return
          const { sessionId, title } = current
          store.setState((state) => state.dialog?.sessionId !== sessionId
            ? state
            : { ...state, dialog: { ...state.dialog, phase: 'deleting', error: null } })
          let result
          try {
            result = await requestDelete(sessionId)
          } catch (error) {
            console.warn('session-delete: delete failed', error)
            if (error?.code === 'not_found') {
              // A stale row should not survive the failed request.
              void ctx.sessions.refresh().catch(() => {})
            }
            store.setState((state) => state.dialog?.sessionId !== sessionId
              ? state
              : {
                  ...state,
                  dialog: {
                    ...state.dialog,
                    phase: 'error',
                    error: {
                      code: typeof error?.code === 'string' ? error.code : 'unknown',
                      message: error?.message ?? String(error),
                    },
                  },
                })
            return
          }

          // The Host has removed the log already. If this was the visible
          // conversation, move the main view away before dropping the dialog.
          try {
            if (mainSessionId() === sessionId) {
              const ui = ctx.get('uiWorkspace') ?? ctx.uiWorkspace
              ui?.startSession?.()
            }
          } catch (error) {
            console.warn('session-delete: could not move away from the deleted conversation', error)
          }
          try {
            await ctx.sessions.refresh()
          } catch (error) {
            console.warn('session-delete: list refresh after delete failed', error)
          }
          const warnings = Array.isArray(result?.warnings) ? result.warnings : []
          if (warnings.length > 0) console.warn('session-delete: cleanup warnings', warnings)
          store.setState((state) => (state.dialog?.sessionId === sessionId ? { ...state, dialog: null } : state))
          showNotice(title, warnings.length > 0 ? 'warning' : 'success')
        }

        const api = { openDialog, dismissDialog, confirmDialog, showNotice, clearNotice }

        function MenuItem({ sessionId, displayTitle, useMenuOpenState, t }) {
          const [, setMenuOpen] = useMenuOpenState()
          return h('button', {
            type: 'button',
            role: 'menuitem',
            className: 'sd-menu-item',
            onClick: () => {
              setMenuOpen(false)
              api.openDialog(sessionId, displayTitle || t('dialog.untitled'))
            },
          }, h('span', { className: 'sd-menu-icon' }, h(TrashIcon)), h('span', { className: 'sd-menu-label' }, t('menu.delete')))
        }

        function Overlay({ t }) {
          const state = useSyncExternalStore(store.subscribe, store.getState, store.getState)
          const dialog = state.dialog
          const open = dialog !== null
          const dialogRef = useRef(null)
          const cancelRef = useRef(null)

          useEffect(() => {
            if (!open) return undefined
            const node = dialogRef.current
            if (node === null) return undefined
            try {
              if (!node.open) node.showModal()
            } catch (error) {
              console.warn('session-delete: could not open the confirmation dialog', error)
              return undefined
            }
            cancelRef.current?.focus()
            return () => { if (node.open) node.close() }
          }, [open])

          useEffect(() => {
            if (state.notice === null) return undefined
            const id = state.notice.id
            const timer = setTimeout(() => { api.clearNotice(id) }, 4200)
            return () => clearTimeout(timer)
          }, [state.notice])

          if (!open && state.notice === null) return null
          const deleting = dialog?.phase === 'deleting'
          const error = dialog?.error
          let errorText = ''
          if (error) {
            errorText = KNOWN_ERRORS.has(error.code)
              ? t(`error.${error.code}`)
              : t('error.unknown', { detail: error.message })
          }

          return h(React.Fragment, null,
            open ? h('dialog', {
              ref: dialogRef,
              className: 'sd-dialog',
              role: 'dialog',
              'aria-modal': 'true',
              'aria-labelledby': 'sd-session-delete-title',
              'aria-describedby': 'sd-session-delete-desc sd-session-delete-target',
              'aria-busy': deleting ? 'true' : undefined,
              onCancel: (event) => { event.preventDefault(); api.dismissDialog() },
              onClick: (event) => { if (event.target === event.currentTarget) api.dismissDialog() },
            }, h('div', { className: 'sd-card' },
              h('div', { className: 'sd-header' },
                h('h2', { className: 'sd-title', id: 'sd-session-delete-title' },
                  h(WarningIcon),
                  h('span', null, t('dialog.title'))),
                h('button', {
                  type: 'button', className: 'sd-close', 'aria-label': t('dialog.close'),
                  disabled: deleting, onClick: () => api.dismissDialog(),
              }, h(CloseIcon))),
              h('p', { className: 'sd-desc', id: 'sd-session-delete-desc' }, t('dialog.desc')),
              h('div', { className: 'sd-target', id: 'sd-session-delete-target', title: dialog.title }, dialog.title),
              h('p', { className: 'sd-note' }, t('dialog.scope')),
              error ? h('div', { className: 'sd-error', role: 'alert' }, errorText) : null,
              deleting ? h('p', { className: 'sd-status', role: 'status' }, t('dialog.deleting')) : null,
              h('div', { className: 'sd-footer' },
                h('button', {
                  ref: cancelRef, type: 'button', className: 'sd-btn sd-btn-outline',
                  disabled: deleting, onClick: () => api.dismissDialog(),
                }, t('dialog.cancel')),
                h('button', {
                  type: 'button', className: 'sd-btn sd-btn-outline sd-btn-danger',
                  disabled: deleting, onClick: () => { void api.confirmDialog() },
                }, deleting ? t('dialog.deleting') : t('dialog.delete')))))
            : null,
            state.notice !== null ? h('div', {
              className: `sd-notice sd-notice-${state.notice.kind === 'warning' ? 'warning' : 'success'}`,
              role: 'status',
              'aria-live': 'polite',
            },
              h('span', { className: 'sd-notice-icon' },
                state.notice.kind === 'warning' ? h(WarningIcon, { className: '' }) : h(CheckIcon)),
              h('span', { className: 'sd-notice-text' },
                state.notice.kind === 'warning'
                  ? t('notice.deletedWithWarnings')
                  : state.notice.title ? `${t('notice.deleted')} · ${state.notice.title}` : t('notice.deleted')))
            : null)
        }

        ctx.effect(() => ctx.locale.register(NS, { zh, en }), 'session-delete: locale dictionaries')

        ctx.effect(() => {
          const style = document.createElement('style')
          style.setAttribute('data-dsh-plugin', 'session-delete')
          style.textContent = CSS
          document.head.appendChild(style)
          return () => style.remove()
        }, 'session-delete: styles')

        ctx.slots.inject('sidebar.workspaces.session.menu.item', () => ctx.slots.register({
          name: 'sidebar.workspaces.session.menu.item',
          id: 'session-delete.menu-item',
          order: 700,
          locale: NS,
        }, MenuItem))

        ctx.slots.inject('shell.overlay', () => ctx.slots.register({
          name: 'shell.overlay',
          id: 'session-delete.overlay',
          locale: NS,
        }, Overlay))
      },
    }
  },
})

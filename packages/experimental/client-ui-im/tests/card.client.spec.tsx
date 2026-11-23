// @vitest-environment jsdom
/** The IM card renders bridge state and forwards its actions. */
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createSnapshotStore } from '@deepseek-ai/dsh-client-store'
import { bindSnapshotSelector } from '@deepseek-ai/dsh-client-test-runtime'
import type { ImConnectionView, ImPlatformInfo, ImStatus } from '@deepseek-ai/dsh-im/types'
import { ImCard, type ImCardProps } from '../src/client/ImCard.tsx'
import type { ImCardInjected, ImCardState } from '../src/client/im-card-controller.ts'
import { WORKSPACE_INVALID } from '../src/client/im-card-controller.ts'
import { en, type ImKey } from '../src/client/locales.ts'

afterEach(cleanup)

type Translate = ImCardProps['t']

const t = ((key: ImKey, params?: Readonly<Record<string, string | number>>) => (en[key]
  .replace(/\{(\w+)\}/gu, (_match, name: string) => String(params?.[name] ?? '')))) as Translate

const telegram: ImPlatformInfo = { id: 'telegram', fields: [{ key: 'token', secret: true }], available: true }
const slack: ImPlatformInfo = { id: 'slack', fields: [], available: false }

/** One bridge snapshot the card renders. */
function bridge(patch: Partial<ImStatus> = {}): ImStatus {
  return { platforms: [telegram, slack], connections: [], workspaceDir: '/home/reader/.dsh/im/workspace', ...patch }
}

/** One connection row the card renders. */
function connection(patch: Partial<ImConnectionView> & { platform: ImConnectionView['platform'] }): ImConnectionView {
  return { state: 'ready', pending: [], approved: [], ...patch }
}

type CardAction = 'refresh' | 'openForm' | 'editField' | 'cancelForm' | 'connect'
  | 'disconnect' | 'decide' | 'editWorkspace' | 'saveWorkspace'

/** Render the card over one snapshot and expose the action stubs. */
function view(state: Partial<ImCardState> = {}, actions: Partial<Pick<ImCardInjected, CardAction>> = {}) {
  const base: ImCardState = state.phase === undefined || state.phase === 'ready'
    ? { phase: 'ready', snapshot: bridge(), workspaceSaved: false }
    : { phase: state.phase, workspaceSaved: false }
  const store = createSnapshotStore<ImCardState>({ ...base, ...state })
  const props = {
    view: 'page' as const,
    t,
    useIm: bindSnapshotSelector(store),
    refresh: vi.fn(async () => {}),
    openForm: vi.fn(),
    editField: vi.fn(),
    cancelForm: vi.fn(),
    connect: vi.fn(async () => {}),
    disconnect: vi.fn(async () => {}),
    decide: vi.fn(async () => {}),
    editWorkspace: vi.fn(),
    saveWorkspace: vi.fn(async () => {}),
    ...actions,
  } as ImCardProps
  const rendered = render(<ImCard {...props} />)
  return { props, rendered }
}

describe('ImCard', () => {
  it('shows its heading and hint while the bridge is being read', () => {
    view({ phase: 'loading' })
    expect(screen.getByText(en.title)).toBeDefined()
    expect(screen.getByText(en.hint)).toBeDefined()
    expect(screen.getByRole('status').textContent).toBe(en.loading)
    expect(screen.queryByRole('button')).toBeNull()
  })

  it('offers the unavailable notice with a retry and the read failure', () => {
    const actions = { refresh: vi.fn(async () => {}) }
    view({ phase: 'unavailable', error: 'carrier lost' }, actions)
    expect(screen.getByRole('status').textContent).toBe(en.unavailable)
    expect(screen.getByRole('alert').textContent).toBe('carrier lost')
    fireEvent.click(screen.getByRole('button', { name: en.refresh }))
    expect(actions.refresh).toHaveBeenCalledOnce()
  })

  it('falls back to the generic read failure and shows no alert without one', () => {
    view({ phase: 'unavailable', error: '' })
    expect(screen.getByRole('alert').textContent).toBe(en.requestFailed)
    cleanup()
    view({ phase: 'unavailable' })
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it('lists the platforms with a connect control or a soon tag', () => {
    const actions = { openForm: vi.fn() }
    view({}, actions)
    const connect = screen.getByRole('button', { name: en.formTitle.replace('{name}', 'Telegram') })
    expect(screen.getByText('Telegram')).toBeDefined()
    expect(screen.getByText('Slack')).toBeDefined()
    expect(screen.getByText(en.soon)).toBeDefined()
    fireEvent.click(connect)
    expect(actions.openForm).toHaveBeenCalledWith('telegram')
    expect(screen.queryByRole('button', { name: en.formTitle.replace('{name}', 'Slack') })).toBeNull()
  })

  it('renders the token form and forwards edits, saves, and cancellation', () => {
    const actions = { editField: vi.fn(), connect: vi.fn(async () => {}), cancelForm: vi.fn() }
    view({
      selected: { platform: 'telegram', fields: {}, saving: false },
    }, actions)
    const token = screen.getByLabelText(en.fieldToken)
    expect(token).toMatchObject({ type: 'password', value: '' })
    fireEvent.change(token, { target: { value: '123:abc' } })
    expect(actions.editField).toHaveBeenCalledWith('token', '123:abc')
    const form = document.querySelector('[data-im-form]')
    if (form === null) throw new Error('the card must render the connect form')
    fireEvent.submit(form)
    expect(actions.connect).toHaveBeenCalledOnce()
    fireEvent.click(screen.getByRole('button', { name: en.cancel }))
    expect(actions.cancelForm).toHaveBeenCalledOnce()
  })

  it('shows the value of a field the draft already holds', () => {
    view({ selected: { platform: 'telegram', fields: { token: '123:abc' }, saving: false } })
    expect(screen.getByLabelText(en.fieldToken)).toMatchObject({ value: '123:abc' })
  })

  it('renders a non-secret field with its Host key as the label', () => {
    const discord: ImPlatformInfo = { id: 'discord', fields: [{ key: 'account', secret: false }], available: true }
    view({
      snapshot: bridge({ platforms: [discord] }),
      selected: { platform: 'discord', fields: { account: 'the-account' }, saving: false },
    })
    expect(screen.getByLabelText('account')).toMatchObject({ type: 'text' })
  })

  it('localizes the credential labels of QQ and Slack', () => {
    const qq: ImPlatformInfo = {
      id: 'qq', available: true,
      fields: [{ key: 'appId', secret: false }, { key: 'appSecret', secret: true }],
    }
    view({ snapshot: bridge({ platforms: [qq] }), selected: { platform: 'qq', fields: {}, saving: false } })
    expect(screen.getByLabelText(en.fieldAppId)).toMatchObject({ type: 'text' })
    expect(screen.getByLabelText(en.fieldAppSecret)).toMatchObject({ type: 'password' })
    cleanup()
    const slackPlatform: ImPlatformInfo = {
      id: 'slack', available: true,
      fields: [{ key: 'appToken', secret: true }, { key: 'botToken', secret: true }],
    }
    view({
      snapshot: bridge({ platforms: [slackPlatform] }),
      selected: { platform: 'slack', fields: {}, saving: false },
    })
    expect(screen.getByLabelText(en.fieldAppToken)).toMatchObject({ type: 'password' })
    expect(screen.getByLabelText(en.fieldBotToken)).toMatchObject({ type: 'password' })
  })

  it('localizes the field refusal and the Host failure inside the form', () => {
    view({ selected: { platform: 'telegram', fields: { token: '' }, saving: false, error: 'fieldRequired' } })
    expect(screen.getByRole('alert').textContent).toBe(en.fieldRequired)
    cleanup()
    view({ selected: { platform: 'telegram', fields: { token: '' }, saving: false, error: 'The token was rejected.' } })
    expect(screen.getByRole('alert').textContent).toBe('The token was rejected.')
    cleanup()
    view({ selected: { platform: 'telegram', fields: { token: '' }, saving: false, error: '' } })
    expect(screen.getByRole('alert').textContent).toBe(en.connectFailed)
  })

  it('disables the form while it saves', () => {
    view({ selected: { platform: 'telegram', fields: { token: '123:abc' }, saving: true } })
    expect(screen.getByLabelText(en.fieldToken)).toMatchObject({ disabled: true })
    const save = screen.getByRole('button', { name: en.saving })
    expect(save).toMatchObject({ disabled: true })
    expect(screen.getByRole('button', { name: en.cancel })).toMatchObject({ disabled: true })
  })

  it('skips the form when its platform is no longer listed', () => {
    view({
      snapshot: bridge(),
      selected: { platform: 'discord', fields: { token: '' }, saving: false },
    })
    expect(document.querySelector('[data-im-form]')).toBeNull()
  })

  it('renders every connection state with its account and failure text', () => {
    const states: ImConnectionView['state'][] = ['off', 'connecting', 'ready', 'reconnecting', 'error']
    view({
      snapshot: bridge({
        connections: states.map((state, index) => connection({
          platform: ['telegram', 'discord', 'slack', 'qq', 'dingtalk'][index] as ImConnectionView['platform'],
          state,
        })),
      }),
    })
    expect(screen.getByText(en.off)).toBeDefined()
    expect(screen.getByText(en.connecting)).toBeDefined()
    expect(screen.getByText(en.ready)).toBeDefined()
    expect(screen.getByText(en.reconnecting)).toBeDefined()
    expect(screen.getByText(en.errorState)).toBeDefined()
    expect(screen.getAllByRole('article')).toHaveLength(7)
    expect(document.querySelectorAll('[data-im-connection]')).toHaveLength(5)
    expect(screen.getAllByText(en.noPending)).toHaveLength(5)
    expect(screen.getAllByText(en.noApproved)).toHaveLength(5)
  })

  it('shows the account and the connection failure when the Host reports them', () => {
    view({
      snapshot: bridge({
        connections: [connection({ platform: 'telegram', state: 'error', account: 'the-account', error: 'token expired' })],
      }),
    })
    expect(screen.getByText(en.account)).toBeDefined()
    expect(screen.getByText('the-account')).toBeDefined()
    expect(screen.getByText('token expired')).toBeDefined()
  })

  it('renders a sign-in QR code from an image URL or raw base64', () => {
    view({
      snapshot: bridge({
        connections: [connection({
          platform: 'weixin', state: 'connecting', qr: { image: 'https://example.test/qr.png', expiresAt: 1 },
        })],
      }),
    })
    expect(screen.getByText(en.qrTitle)).toBeDefined()
    expect(screen.getByText(en.qrHint)).toBeDefined()
    expect(screen.getByRole('img', { name: en.qrTitle })).toMatchObject({ src: 'https://example.test/qr.png' })
    cleanup()
    view({
      snapshot: bridge({
        connections: [connection({
          platform: 'weixin', state: 'connecting', qr: { image: 'aGVsbG8=', expiresAt: 1 },
        })],
      }),
    })
    expect(screen.getByRole('img', { name: en.qrTitle })).toMatchObject({ src: 'data:image/png;base64,aGVsbG8=' })
    cleanup()
    view({
      snapshot: bridge({
        connections: [connection({
          platform: 'weixin', state: 'connecting', qr: { image: 'data:image/png;base64,aGVsbG8=', expiresAt: 1 },
        })],
      }),
    })
    expect(screen.getByRole('img', { name: en.qrTitle })).toMatchObject({ src: 'data:image/png;base64,aGVsbG8=' })
  })

  it('approves and rejects a pending sender', () => {    const actions = { decide: vi.fn(async () => {}) }
    view({
      snapshot: bridge({
        connections: [connection({
          platform: 'telegram',
          pending: [{ senderId: 'u-1', name: 'Alice', requestedAt: 1 }],
        })],
      }),
    }, actions)
    expect(screen.getByText('Alice')).toBeDefined()
    expect(screen.getByText(en.requested)).toBeDefined()
    fireEvent.click(screen.getByRole('button', { name: en.approve }))
    expect(actions.decide).toHaveBeenCalledWith('u-1', true, 'telegram')
    fireEvent.click(screen.getByRole('button', { name: en.reject }))
    expect(actions.decide).toHaveBeenCalledWith('u-1', false, 'telegram')
  })

  it('lists the approved senders of a connection', () => {
    view({
      snapshot: bridge({
        connections: [connection({
          platform: 'telegram',
          approved: [{ senderId: 'u-2', name: 'Bob', requestedAt: 2 }],
        })],
      }),
    })
    expect(screen.getByText('Bob')).toBeDefined()
    expect(screen.getByText(en.noPending)).toBeDefined()
    expect(screen.queryByText(en.noApproved)).toBeNull()
  })

  it('disconnects a connection', () => {
    const actions = { disconnect: vi.fn(async () => {}) }
    view({
      snapshot: bridge({ connections: [connection({ platform: 'telegram' })] }),
    }, actions)
    fireEvent.click(screen.getByRole('button', { name: en.disconnect }))
    expect(actions.disconnect).toHaveBeenCalledWith('telegram')
  })

  it('edits and saves the workspace and reports the saved feedback', () => {
    const actions = { editWorkspace: vi.fn(), saveWorkspace: vi.fn(async () => {}) }
    view({ workspaceDraft: '/srv/im-workspace', workspaceSaved: true }, actions)
    const input = screen.getByLabelText(en.workspaceLabel)
    expect(input).toMatchObject({ value: '/srv/im-workspace' })
    fireEvent.change(input, { target: { value: '/srv/other' } })
    expect(actions.editWorkspace).toHaveBeenCalledWith('/srv/other')
    fireEvent.click(screen.getByRole('button', { name: en.workspaceSave }))
    expect(actions.saveWorkspace).toHaveBeenCalledOnce()
    expect(screen.getByRole('status').textContent).toBe(en.workspaceSaved)
  })

  it('falls back to the workspace the bridge reports and hides the saved feedback', () => {
    view()
    expect(screen.getByLabelText(en.workspaceLabel)).toMatchObject({ value: '/home/reader/.dsh/im/workspace' })
    expect(screen.queryByText(en.workspaceSaved)).toBeNull()
  })

  it('localizes card refusals and passes Host diagnostics through the alert', () => {
    view({ error: WORKSPACE_INVALID })
    expect(screen.getByRole('alert').textContent).toBe(en.workspaceInvalid)
    cleanup()
    view({ error: 'The bridge refused.' })
    expect(screen.getByRole('alert').textContent).toBe('The bridge refused.')
    cleanup()
    view({ error: '' })
    expect(screen.getByRole('alert').textContent).toBe(en.requestFailed)
  })
})

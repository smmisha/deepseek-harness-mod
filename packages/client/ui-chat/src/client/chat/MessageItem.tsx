import { memo, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { ReactNode, Ref } from 'react'
import type { PendingSubmission } from '@deepseek-ai/dsh-api-session-controller/client'
import type { PropsRenderFactories, PropsRenderSlots } from '@deepseek-ai/dsh-client-ui-slots'
import type { MessageId } from '@deepseek-ai/dsh-llm/brand'
import type { UserTextFacts } from '@deepseek-ai/dsh-client-ui-conversation/client'
import {
  IconEditOutlineRegular, IconTrashOutlineRegular, JsonBlock, StateDot, TextShimmer, Tooltip,
} from '@deepseek-ai/dsh-client-ui-primitives'
import type {
  ChatNodeOwnerProps, ChatNodeViewProps, ChatViewSlotProps, PendingSteerActions, UserContentAttachment, UserContentData,
  UserContentInput,
} from '../contract/slots.ts'
import type { ModelRetryNode, TurnErrorNode, TurnReasoningLimitNode, UserMessageNode } from '../contract/snapshot.ts'
import { CompactionItem } from './CompactionItem.tsx'
import { ContextInjectionRow } from './ContextInjectionRow.tsx'
import { EditMessageEditor } from './EditMessageEditor.tsx'
import { MessageIconActions } from './MessageIconActions.tsx'
import iconCss from './MessageIconActions.module.css'
import css from './MessageItem.module.css'

const EMPTY_TEXT_FACTS: Readonly<Partial<UserTextFacts>> = {}

/**
 * Boolean `inert` attribute for read-only context beside an active editor.
 * React 18's element props do not declare it; an empty value still sets the
 * HTML attribute that removes the subtree from focus and hit testing.
 */
const INERT = { inert: '' } as const

type UserImage = Extract<UserMessageNode['content'][number], { type: 'image' }>
type UserFile = Extract<UserMessageNode['content'][number], { type: 'file' }>
function contentParts(content: readonly unknown[]): {
  text: string
  attachments: UserContentAttachment[]
  rest: unknown[]
} {
  const texts: string[] = []
  const attachments: UserContentAttachment[] = []
  const rest: unknown[] = []
  for (const block of content) {
    const b = block as { type?: string; text?: string; attachment?: unknown }
    if (b.type === 'text' && typeof b.text === 'string') texts.push(b.text)
    else if (b.type === 'image' && b.attachment !== undefined) {
      attachments.push({ type: 'image', image: { attachment: (b as UserImage).attachment } })
    }
    else if (b.type === 'file' && b.attachment !== undefined) {
      attachments.push({ type: 'file', file: (b as UserFile).attachment })
    }
    else rest.push(block)
  }
  return { text: texts.join(''), attachments, rest }
}

function retrySeconds(milliseconds: number): number {
  return Math.max(1, Math.ceil(milliseconds / 1_000))
}

interface RetryCountdown {
  deadline: number
  seconds: number
}

function failureMessage(
  message: string,
  code: unknown,
  t: ChatViewSlotProps['t'],
): string {
  if (code === 'ACCOUNT_SIGNED_OUT') return t('message.failure.accountSignedOut')
  if (code === 'INTERRUPTED') return t('message.failure.interrupted')
  if (code === 'ACCOUNT_SIGN_IN_REQUIRED') return t('message.failure.accountSignInRequired')
  if (code === 'QUOTA' || code === 'ACCOUNT_QUOTA') return t('message.failure.quota')
  return code === 'AUTH' ? t('message.failure.auth') : message
}

function ModelRetryItem({ node, active, t }: {
  node: ModelRetryNode
  active: boolean
  t: ChatViewSlotProps['t']
}) {
  // Anchor the host-scheduled delay to this browser's first render of the
  // retry node. Host event time and Date.now() may belong to different clocks.
  const deadline = useMemo(() => Date.now() + node.delayMs, [node.delayMs, node.seq])
  const scheduledSeconds = retrySeconds(node.delayMs)
  const maximum = node.mode === 'normal' ? node.maxRetries : '∞'
  const [countdown, setCountdown] = useState<RetryCountdown>(() => ({
    deadline,
    seconds: retrySeconds(deadline - Date.now()),
  }))
  const remainingSeconds = countdown.deadline === deadline
    ? countdown.seconds
    : retrySeconds(deadline - Date.now())

  useEffect(() => {
    if (!active) return
    const updateCountdown = (): number => {
      const next = retrySeconds(deadline - Date.now())
      setCountdown(current => (
        current.deadline === deadline && current.seconds === next
          ? current
          : { deadline, seconds: next }
      ))
      return next
    }
    if (updateCountdown() === 1) return
    const timer = window.setInterval(() => {
      if (updateCountdown() === 1) window.clearInterval(timer)
    }, 250)
    return () => { window.clearInterval(timer) }
  }, [active, deadline])

  const label = active
    ? t('message.retry.active')
    : node.retryState === 'cancelled'
      ? t('message.retry.cancelled')
      : node.retryState === 'started'
        ? t('message.retry.started')
        : t('message.retry.scheduled')
  const seconds = active ? remainingSeconds : scheduledSeconds

  return (
    <details className={css.retryRow} data-active={active || undefined}>
      <summary className={css.retrySummary}>
        <span className={css.retryText} role="status">
          <TextShimmer active={active}>
            {t('message.retry.status', { label, retry: node.retry, maximum, seconds })}
          </TextShimmer>
        </span>
      </summary>
      <div className={css.retryDetails}>
        <div>
          <span className={css.retryDetailLabel}>{t('message.retry.delay')}</span>
          {t('duration.milliseconds', { milliseconds: Math.round(node.delayMs) })}
        </div>
        <div>
          <span className={css.retryDetailLabel}>{t('message.retry.failure')}</span>
          {failureMessage(node.failure.message, node.failure.code, t)}
        </div>
      </div>
    </details>
  )
}

/** Persistent, turn-positioned feedback for a terminal failure. */
function TurnErrorItem({ node, t }: {
  node: TurnErrorNode
  t: ChatViewSlotProps['t']
}) {
  return (
    <div className={css.turnErrorRow} role="status">
      <StateDot state="error" className={css.turnErrorDot} />
      <div className={css.turnErrorCopy}>
        <span className={css.turnErrorTitle}>{node.code === 'ACCOUNT_SIGNED_OUT' || node.code === 'INTERRUPTED' ? t('message.taskStopped') : t('message.turnError')}</span>
        <span className={css.turnErrorMessage}>{failureMessage(node.message, node.code, t)}</span>
      </div>
      {node.code !== undefined && node.code !== 'INTERRUPTED' && <code className={css.turnErrorCode}>{node.code}</code>}
    </div>
  )
}

/** Persistent, turn-positioned notice shell shared by the cap and ceiling notices. */
function TurnNoticeItem({ title, children }: {
  title: string
  children: ReactNode
}) {
  return (
    <div className={css.turnErrorRow} role="status">
      <StateDot state="warning" className={css.turnErrorDot} />
      <div className={css.turnErrorCopy}>
        <span className={css.turnNoticeTitle}>{title}</span>
        {children}
      </div>
    </div>
  )
}

/** Persistent, turn-positioned notice for a turn ended at the output-token cap. */
function TurnMaxTokensItem({ t }: {
  t: ChatViewSlotProps['t']
}) {
  return (
    <TurnNoticeItem title={t('message.maxTokens')}>
      <span className={css.turnErrorMessage}>{t('message.maxTokens.hint')}</span>
    </TurnNoticeItem>
  )
}

/** Persistent, turn-positioned notice for a turn stopped by a reasoning ceiling. */
function TurnReasoningLimitItem({ node, t }: {
  node: TurnReasoningLimitNode
  t: ChatViewSlotProps['t']
}) {
  return (
    <TurnNoticeItem title={t('message.reasoningLimit')}>
      <span className={css.turnErrorMessage}>
        {node.limit === 'seconds'
          ? t('message.reasoningLimit.seconds', { value: node.value })
          : t('message.reasoningLimit.tokens', { value: node.value })}
      </span>
      <span className={css.turnErrorMessage}>{t('message.reasoningLimit.advice')}</span>
    </TurnNoticeItem>
  )
}

/**
 * A row the message-source seat decorates. A durable Chat node satisfies it;
 * pending and local-echo rows pass a source-less stand-in.
 */
interface DecoratedRow {
  readonly kind: 'user' | 'steering'
  readonly data: { readonly source: unknown }
}

/** Pending and local-echo rows carry no durable source for the seat to elect. */
const UNDECORATED_ROW: DecoratedRow = { kind: 'user', data: { source: null } }

/** Occupant used by rows that do not own the message-source seat. */
const NO_MESSAGE_SOURCE: PropsRenderSlots<'conversation.chat.user.before'>['renderSlotChain'] = () => null

/** Right-aligned bubble shared by user and steering rows. */
function UserStyleBubble({
  node, renderSlotChain, content, loadImage, renderFactorySlot, actions,
  pending = false, echo = false, batchStart = false,
  referenceLabels, skillNames, previewAttachments, facts: inputFacts = EMPTY_TEXT_FACTS, interactive = false,
  editor, rowRef,
}: {
  content: readonly unknown[]
  renderFactorySlot: PropsRenderFactories['renderFactorySlot']
  /** Optional IconActions (or similar) below the bubble; receives the joined text. */
  actions?: (text: string) => ReactNode
  /** Replaces the bubble content and its actions while this row is being edited in place. */
  editor?: ReactNode
  /**
   * Row element for a caller that may have to return focus to this message when
   * its edit affordance cannot take it; passing it also makes the row focusable.
   */
  rowRef?: Ref<HTMLDivElement> | undefined
  /** Row whose durable source the message-source seat elects above this bubble. */
  node: DecoratedRow
  /** Seat renderer; rows that do not own the seat pass {@link NO_MESSAGE_SOURCE}. */
  renderSlotChain: PropsRenderSlots<'conversation.chat.user.before'>['renderSlotChain']
  /** Whether this is the Host-authoritative pre-admission steering projection. */
  pending?: boolean
  /** Whether this is a local submission echo (invisible marker; the echo renders exactly like its durable replacement). */
  echo?: boolean
  /** Whether this admitted steering row starts its claim's batch and keeps the Turn tail slot above it. */
  batchStart?: boolean
  /** Exact session mention labels associated by the adjacent recall node. */
  referenceLabels?: readonly string[]
  /** Skill names the step's `skill-invocation` injections loaded for this message. */
  skillNames?: readonly string[]
  /** Local submission-echo attachments replacing the content-derived attachment sequence. */
  previewAttachments?: readonly UserContentAttachment[]
  /** Inputs used by text transforms, separate from row and rendering props. */
  facts?: Readonly<Partial<UserTextFacts>>
} & Pick<ChatNodeOwnerProps, 'loadImage'> & Pick<UserContentInput, 'interactive'>): ReactNode {
  const parts = useMemo(() => contentParts(content), [content])
  const prepared = useMemo<UserContentData>(() => ({
    text: parts.text,
    attachments: previewAttachments ?? parts.attachments,
    extraBlocks: parts.rest,
    ...(referenceLabels === undefined ? {} : { referenceLabels }),
  }), [parts, previewAttachments, referenceLabels])
  const facts = useMemo<Readonly<Partial<UserTextFacts>>>(() => ({
    ...inputFacts,
    ...(referenceLabels === undefined ? {} : { sessionLabels: referenceLabels }),
    ...(skillNames === undefined ? {} : { skillNames }),
  }), [inputFacts, referenceLabels, skillNames])
  return (
    <div
      ref={rowRef}
      className={css.userRow}
      tabIndex={rowRef === undefined ? undefined : -1}
      data-pending-steering={pending || undefined}
      data-submission-echo={echo || undefined}
      data-chat-steering-batch={batchStart ? 'start' : undefined}
    >
      {renderSlotChain('conversation.chat.user.before', { source: node.data.source, kind: node.kind }, { fallback: null })}
      {editor === undefined
        ? renderFactorySlot('conversation.chat.user.content', {
          content: prepared,
          loadImage,
          facts,
          interactive,
        })
        : (
          <div className={css.editBlock} data-message-edit-block="">
            {prepared.attachments.length > 0 && (
              // Editing changes the text only: the message's own attachments
              // stay in view above the editor, rendered by the Content Factory
              // with the text suppressed. They are read-only context for the
              // edit and stay out of the tab order; `inert` is untyped under
              // React 18.
              <div className={css.editAttachments} data-message-edit-attachments="" {...INERT}>
                {renderFactorySlot('conversation.chat.user.content', {
                  content: { ...prepared, text: '', extraBlocks: [] },
                  loadImage,
                  facts,
                  interactive: false,
                })}
              </div>
            )}
            {editor}
          </div>
        )}
      {editor === undefined ? actions?.(prepared.text) : null}
    </div>
  )
}

/**
 * Render one Host-authoritative pending steering item with the same visual
 * language as its eventual durable transcript node. The pencil edits its text
 * in place and the trash removes it, both only while the Host still holds the
 * item; a refused change is reported in the composer.
 * @param props - item identity and content, its Host actions, authorized image loader, and Factory/locale seats.
 * @returns the pending steering bubble.
 */
export function PendingSteeringBubble({ itemId, content, pendingSteer, loadImage, renderFactorySlot, t }: {
  itemId: MessageId
  content: readonly unknown[]
  pendingSteer: PendingSteerActions
  renderFactorySlot: PropsRenderFactories['renderFactorySlot']
  t: ChatViewSlotProps['t']
} & Pick<ChatNodeOwnerProps, 'loadImage'>): ReactNode {
  const [edit, setEdit] = useState<{ readonly text: string } | null>(null)
  const [busy, setBusy] = useState(false)
  // Latest editor state and Host actions for the unmount notice, which must not re-run on re-render.
  const live = useRef({ edit, pendingSteer, t })
  const reported = useRef(false)
  useEffect(() => { live.current = { edit, pendingSteer, t } }, [edit, pendingSteer, t])
  // The running step admits pending steering and unmounts this bubble; an edit still open then is
  // announced in the composer instead of disappearing with the bubble.
  useEffect(() => () => {
    const { edit: open, pendingSteer: steer, t: label } = live.current
    if (open !== null && !reported.current) steer.notify(label('steering.admitted'))
  }, [])
  const update = async (action: { readonly kind: 'edit'; readonly text: string } | { readonly kind: 'remove' }): Promise<boolean> => {
    setBusy(true)
    try {
      await pendingSteer.update(itemId, action)
      return true
    } catch (_refused: unknown) {
      // The Host refuses a change once the running step has admitted the message.
      reported.current = true
      pendingSteer.notify(t('steering.failed'))
      return false
    } finally {
      setBusy(false)
    }
  }
  const save = async (): Promise<void> => {
    if (edit === null || edit.text.trim() === '') return
    if (await update({ kind: 'edit', text: edit.text })) setEdit(null)
  }
  return (
    <UserStyleBubble
      node={UNDECORATED_ROW}
      renderSlotChain={NO_MESSAGE_SOURCE}
      content={content}
      renderFactorySlot={renderFactorySlot}
      loadImage={loadImage}
      pending
      editor={edit === null
        ? undefined
        : (
          <EditMessageEditor
            text={edit.text}
            onChange={(text) => { setEdit({ text }) }}
            onSave={() => { void save() }}
            onCancel={() => { setEdit(null) }}
            t={t}
          />
        )}
      actions={copyText => (
        <MessageIconActions
          text={copyText}
          clock="start"
          className={css.actions}
          extraActions={(
            <>
              <Tooltip portal label={t('message.edit')} side="bottom" delayMs={500}>
                <button
                  type="button"
                  className={iconCss.action}
                  aria-label={t('message.edit')}
                  disabled={busy}
                  onClick={() => {
                    reported.current = false
                    setEdit({ text: contentParts(content).text })
                  }}
                >
                  <IconEditOutlineRegular size={14} />
                </button>
              </Tooltip>
              <Tooltip portal label={t('steering.remove')} side="bottom" delayMs={500}>
                <button
                  type="button"
                  className={iconCss.action}
                  aria-label={t('steering.remove')}
                  disabled={busy}
                  onClick={() => { void update({ kind: 'remove' }) }}
                >
                  <IconTrashOutlineRegular size={14} />
                </button>
              </Tooltip>
            </>
          )}
          t={t}
        />
      )}
    />
  )
}

/**
 * Render one local transcript or steering submission echo with the same
 * visual language and surface marker as the Host occurrence that replaces
 * it: draft text plus object-URL previews, visible from the submit click
 * until the durable `user/message` or steering occurrence renders.
 * @param props - the pending submission, authorized image loader, and render seats.
 * @returns the echoed user bubble.
 */
export function PendingSubmissionBubble({ submission, loadImage, renderFactorySlot, t }: {
  submission: PendingSubmission
  renderFactorySlot: PropsRenderFactories['renderFactorySlot']
  t: ChatViewSlotProps['t']
} & Pick<ChatNodeOwnerProps, 'loadImage'>): ReactNode {
  const content = useMemo(
    () => (submission.text === '' ? [] : [{ type: 'text', text: submission.text }]),
    [submission.text],
  )
  const previewAttachments = useMemo<readonly UserContentAttachment[]>(
    () => submission.attachments.map(attachment => attachment.type === 'image'
      ? {
        type: 'image',
        image: {
          preview: {
            url: attachment.value.previewUrl,
            ...(attachment.value.name === undefined ? {} : { name: attachment.value.name }),
            ...(attachment.value.width === undefined ? {} : { width: attachment.value.width }),
            ...(attachment.value.height === undefined ? {} : { height: attachment.value.height }),
          },
        },
      }
      : { type: 'file', file: attachment.value }),
    [submission.attachments],
  )
  return (
    <UserStyleBubble
      node={UNDECORATED_ROW}
      renderSlotChain={NO_MESSAGE_SOURCE}
      content={content}
      previewAttachments={previewAttachments}
      renderFactorySlot={renderFactorySlot}
      loadImage={loadImage}
      pending={submission.placement === 'steering'}
      echo
      actions={text => (
        <MessageIconActions
          text={text}
          time={submission.time}
          clock="start"
          className={css.actions}
          t={t}
        />
      )}
    />
  )
}

/** Text and save state of one open sent-message editor. */
interface EditState {
  readonly text: string
  /** The Host is applying this text. */
  readonly busy?: true
  /** The Host refused the last save. */
  readonly error?: string
}

/**
 * Read the Host's stated reason from a refused edit.
 * @param error - rejection from the Session's edit action.
 * @returns the message after the stable code prefix, or the whole message.
 */
function refusalReason(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error)
  const match = /: [\w/-]+: (.*)$/su.exec(message)
  return match?.[1] ?? message
}

/**
 * Official durable user keyed Chat renderer.
 *
 * Renders the durable-message chain seat above the bubble, the user-action row
 * below it, or the row's own editor while an edit is open. Opening the editor
 * touches neither the composer nor the transcript; saving asks the Host to
 * rewind the Session to this message and send the edited text as a new Turn,
 * which retracts this Turn and every later one from the transcript. A refused
 * save keeps the editor open with the Host's reason. Closing the editor returns
 * the keyboard to the pencil (the row when the entry offers no trigger), never
 * to `<body>`, and never scrolls the transcript.
 */
export const UserMessageNodeView = memo(function UserMessageNodeView({
  node, renderFactorySlot, loadImage, renderSlotChain, editMessage, inputActions, useSession, t,
}: ChatNodeViewProps<'user'> & {
  /** Bound by the `user` keyed registration, the only entry that declares the seat. */
  renderSlotChain: PropsRenderSlots<'conversation.chat.user.before'>['renderSlotChain']
}) {
  const data = node.data
  // Saving rewinds the whole Session, so every run blocks the edit, not only this
  // message's own Turn; a queued message has its own QueueDock editor.
  const running = useSession(snapshot => snapshot.running)
  const [edit, setEdit] = useState<EditState | null>(null)
  // The pencil unmounts with the rest of the action row while the editor is
  // open, so the closed editor hands back both the row and the affordance that
  // replaced it; the refs are re-attached before this commit's layout effects.
  const row = useRef<HTMLDivElement>(null)
  const editTrigger = useRef<HTMLButtonElement>(null)
  const returningFocus = useRef(false)
  // A run that starts elsewhere hides the open editor instead of discarding what
  // was already typed; the editor returns when the run settles.
  const editing = running ? null : edit
  const closeEdit = (): void => {
    returningFocus.current = true
    setEdit(null)
  }
  const saveEdit = async (text: string): Promise<void> => {
    setEdit({ text, busy: true })
    try {
      await editMessage(data.seq, text)
    } catch (error: unknown) {
      setEdit({ text, error: t('message.editFailed', { reason: refusalReason(error) }) })
      return
    }
    // The retraction removes this row and the new Turn's message replaces it,
    // so the keyboard moves to the composer rather than to a vanished pencil;
    // the pencil only catches a focus the composer could not claim.
    inputActions.focus()
    returningFocus.current = true
    setEdit(null)
  }
  useLayoutEffect(() => {
    if (!returningFocus.current || editing !== null) return
    returningFocus.current = false
    // Save hands the keyboard to the composer; only a focus that fell out of the
    // document (cancel, or a hand-off that could not claim it) needs restoring,
    // and preventScroll keeps the transcript where the reader left it.
    const active = document.activeElement
    if (active !== null && active !== document.body && active.isConnected) return
    const trigger = editTrigger.current
    if (trigger !== null && !trigger.disabled) trigger.focus({ preventScroll: true })
    else row.current?.focus({ preventScroll: true })
  }, [editing])
  return (
    <UserStyleBubble
      node={node}
      renderSlotChain={renderSlotChain}
      content={data.content}
      interactive
      renderFactorySlot={renderFactorySlot}
      loadImage={loadImage}
      rowRef={row}
      {...data.referenceLabels === undefined ? {} : { referenceLabels: data.referenceLabels }}
      {...data.skillNames === undefined ? {} : { skillNames: data.skillNames }}
      editor={editing === null
        ? undefined
        : (
          <EditMessageEditor
            text={editing.text}
            onChange={(text) => { setEdit({ text }) }}
            onSave={() => { void saveEdit(editing.text) }}
            onCancel={closeEdit}
            saveLabel={t('message.editSend')}
            note={t('message.editNote')}
            {...editing.error === undefined ? {} : { error: editing.error }}
            busy={editing.busy === true}
            t={t}
          />
        )}
      actions={text => (
        <MessageIconActions
          text={text}
          time={data.time}
          clock="start"
          className={css.actions}
          extraActions={renderFactorySlot('conversation.chat.user.actions', {
            beginEdit: () => { setEdit({ text }) },
            editUnavailable: running,
            editTriggerRef: editTrigger,
          })}
          t={t}
        />
      )}
    />
  )
})

/** Admitted-steering keyed Chat renderer: the same bubble without the seat or user actions. */
export const SteeringMessageNodeView = memo(function SteeringMessageNodeView({
  node, renderFactorySlot, loadImage, t,
}: ChatNodeViewProps<'steering'>) {
  const data = node.data
  return (
    <UserStyleBubble
      node={node}
      renderSlotChain={NO_MESSAGE_SOURCE}
      content={data.content}
      interactive
      batchStart={data.batchStart === true}
      renderFactorySlot={renderFactorySlot}
      loadImage={loadImage}
      {...data.referenceLabels === undefined ? {} : { referenceLabels: data.referenceLabels }}
      {...data.skillNames === undefined ? {} : { skillNames: data.skillNames }}
      actions={text => (
        <MessageIconActions text={text} time={data.time} clock="start" className={css.actions} t={t} />
      )}
    />
  )
})

/** Injected-context keyed Chat renderer. */
export const ContextMessageNodeView = memo(function ContextMessageNodeView({ node, t }: ChatNodeViewProps<'context'>) {
  const data = node.data
  return (
    <ContextInjectionRow
      content={data.content}
      source={data.source}
      producer={data.producer}
      form={data.form}
      t={t}
    />
  )
})

/** Automatic compaction keyed Chat renderer. */
export const CompactionNodeView = memo(function CompactionNodeView({ node, t }: ChatNodeViewProps<'compaction'>) {
  return <CompactionItem node={node.data} t={t} />
})

/** Correlated retry-chain keyed Chat renderer. */
export const RetryNodeView = memo(function RetryNodeView({ node, t }: ChatNodeViewProps<'model-retry'>) {
  const data = node.data
  return <ModelRetryItem node={data.current} active={data.current.retryState === 'scheduled'} t={t} />
})

/** Terminal turn-error keyed Chat renderer. */
export const TurnErrorNodeView = memo(function TurnErrorNodeView({ node, t }: ChatNodeViewProps<'turn-error'>) {
  return <TurnErrorItem node={node.data} t={t} />
})

/** Max-tokens turn-end notice keyed Chat renderer. */
export const TurnMaxTokensNodeView = memo(function TurnMaxTokensNodeView({ t }: ChatNodeViewProps<'turn-max-tokens'>) {
  return <TurnMaxTokensItem t={t} />
})

/** Reasoning-limit turn-end notice keyed Chat renderer. */
export const TurnReasoningLimitNodeView = memo(function TurnReasoningLimitNodeView({ node, t }: ChatNodeViewProps<'turn-reasoning-limit'>) {
  return <TurnReasoningLimitItem node={node.data} t={t} />
})

/** Explicit unknown-surface keyed Chat renderer. */
export const UnknownNodeView = memo(function UnknownNodeView({ node, t }: ChatNodeViewProps<'unknown'>) {
  const data = node.data
  return (
    <div className={css.contextRow}>
      <JsonBlock
        label={t('message.unknownSurface', { type: data.type })}
        payload={data.data}
        truncatedLabel={total => t('json.truncated', { total })}
      />
    </div>
  )
})

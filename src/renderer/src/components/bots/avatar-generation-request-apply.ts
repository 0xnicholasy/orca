// What a generation run knows, and the toasts for one that ends with its picker closed. See
// avatar-generation-requests.ts.
import { toast } from 'sonner'
import { translate } from '@/i18n/i18n'
import { botRefKey, type BotRef } from '@/lib/bot-hosts'
import { isMainWindow } from '@/lib/workspace/ownership/window-ownership-client'
import type { Bot } from '../../../../shared/bot-types'
import type {
  AvatarGenerationFailure,
  AvatarImageAgent
} from '../../../../shared/avatar-generation/avatar-generation-contract'
import { openBotSettings, openBotSettingsPage } from './bot-settings-open'
import { askBotSettingsLeave } from './settings-view/bot-settings-leave-guard'

/** The last picture made: the square 512 px PNG an upload would save, and what it was asked for. */
export type GeneratedAvatar = { png: string; description: string }

/** The picker (or its host) that asked, while it is mounted. */
export type AvatarRequestHost = {
  /** The picture made now waits for its owner. */
  landed: () => void
  failed: (failure: AvatarGenerationFailure, agent: AvatarImageAgent) => void
  /** Back to idle with nothing made (canceled). */
  ended: () => void
}

/** Who a picture is for, as a run starts: a bot not yet made (`key` names its dialog), or a bot that
 *  exists. */
export type AvatarRequestOwner = { kind: 'draft'; key: string } | { kind: 'bot'; bot: Bot }

export type Owner =
  | { kind: 'draft'; key: string }
  | { kind: 'creating'; key: string; name: string }
  | { kind: 'bot'; ref: BotRef; name: string }

export type Request = {
  id: string
  description: string
  agent: AvatarImageAgent
  status: 'running' | 'landed' | 'failed'
  made: GeneratedAvatar | null
  failure: AvatarGenerationFailure | null
  owner: Owner
  host: AvatarRequestHost | null
}

export function failedForToast(name: string): void {
  toast.error(
    translate('bots.avatar.generate.failedFor', "Couldn't generate a picture for {{name}}.", {
      name
    })
  )
}

// The picture waits in this window only, and Settings shows in the main one, so others open the bot's panel.
async function reviewPicture(botId: string): Promise<void> {
  if (await askBotSettingsLeave()) {
    const open = isMainWindow() ? openBotSettingsPage : openBotSettings
    open(botId)
  }
}

export function readyForToast(ref: BotRef, name: string): void {
  toast(translate('bots.avatar.generate.readyFor', 'New picture ready for {{name}}', { name }), {
    id: `avatar-ready:${botRefKey(ref)}`,
    duration: 10_000,
    action: {
      label: translate('bots.avatar.generate.review', 'Review'),
      onClick: () => void reviewPicture(ref.id)
    }
  })
}

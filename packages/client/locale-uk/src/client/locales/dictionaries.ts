/**
 * Every Ukrainian namespace dictionary, keyed by the locale namespace string
 * its owner registers. Each dictionary keeps the ownerвЂ™s English keys and
 * falls back to English per key; see README.
 */

import { ukAccountNotifications } from './account-notifications.ts'
import { ukActionCards } from './action-cards.ts'
import { ukAgentTeam } from './agent-team.ts'
import { ukApproval } from './approval.ts'
import { ukBrowserPermissions } from './browser-permissions.ts'
import { ukChat } from './chat.ts'
import { ukClaudeCodeMods } from './claude-code-mods.ts'
import { ukCommand } from './command.ts'
import { ukCommon } from './common.ts'
import { ukConnectors } from './connectors.ts'
import { ukContextMenu } from './context-menu.ts'
import { ukConversation } from './conversation.ts'
import { ukCordis } from './cordis.ts'
import { ukCotTranslation } from './cot-translation.ts'
import { ukCreationRecommendations } from './creation-recommendations.ts'
import { ukCuaPermissions } from './cua-permissions.ts'
import { ukDeliverables } from './deliverables.ts'
import { ukDirectoryBrowser } from './directory-browser.ts'
import { ukDocumentHtml } from './document-html.ts'
import { ukDocumentMarkdown } from './document-markdown.ts'
import { ukEntryCustomization } from './entry-customization.ts'
import { ukFeedback } from './feedback.ts'
import { ukFileActions } from './file-actions.ts'
import { ukFileDrag } from './file-drag.ts'
import { ukForgePanel } from './forge-panel.ts'
import { ukGoal } from './goal.ts'
import { ukInspectorPanel } from './inspector-panel.ts'
import { ukJob } from './job.ts'
import { ukIm } from './im.ts'
import { ukLiveshare } from './liveshare.ts'
import { ukMessageQuotes } from './message-quotes.ts'
import { ukModel } from './model.ts'
import { ukOpenInApp } from './open-in-app.ts'
import { ukPermissionAccess } from './permission-access.ts'
import { ukPlan } from './plan.ts'
import { ukPluginManager } from './plugin-manager.ts'
import { ukPluginMarket } from './plugin-market.ts'
import { ukPluginRecommendations } from './plugin-recommendations.ts'
import { ukQuestion } from './question.ts'
import { ukReference } from './reference.ts'
import { ukScheduleCatalog } from './schedule-catalog.ts'
import { ukScheduleManager } from './schedule-manager.ts'
import { ukSecretMask } from './secret-mask.ts'
import { ukSessionInspector } from './session-inspector.ts'
import { ukSessionLogDownload } from './session-log-download.ts'
import { ukSettings } from './settings.ts'
import { ukSettingsAccount } from './settings-account.ts'
import { ukSettingsAgentLoop } from './settings-agent-loop.ts'
import { ukSettingsAgentPreset } from './settings-agent-preset.ts'
import { ukSettingsFreechat } from './settings-freechat.ts'
import { ukSettingsLocale } from './settings-locale.ts'
import { ukSettingsModels } from './settings-models.ts'
import { ukSettingsPermission } from './settings-permission.ts'
import { ukSettingsPluginInventory } from './settings-plugin-inventory.ts'
import { ukSettingsPlugins } from './settings-plugins.ts'
import { ukSettingsSessionLog } from './settings-session-log.ts'
import { ukSettingsShell } from './settings-shell.ts'
import { ukSettingsSubagent } from './settings-subagent.ts'
import { ukSettingsTheme } from './settings-theme.ts'
import { ukSettingsUsage } from './settings-usage.ts'
import { ukSettingsWebSearch } from './settings-web-search.ts'
import { ukShortcuts } from './shortcuts.ts'
import { ukShortcutsLayout } from './shortcuts-layout.ts'
import { ukSidebar } from './sidebar.ts'
import { ukSidebarBrowser } from './sidebar-browser.ts'
import { ukSidebarCodePreview } from './sidebar-code-preview.ts'
import { ukSidebarDocumentPreview } from './sidebar-document-preview.ts'
import { ukSidebarExcel } from './sidebar-excel.ts'
import { ukSidebarFiles } from './sidebar-files.ts'
import { ukSidebarImage } from './sidebar-image.ts'
import { ukSidebarOffice } from './sidebar-office.ts'
import { ukSidebarPdf } from './sidebar-pdf.ts'
import { ukSidebarRight } from './sidebar-right.ts'
import { ukSidebarTerminal } from './sidebar-terminal.ts'
import { ukSkill } from './skill.ts'
import { ukSkills } from './skills.ts'
import { ukSlashMenu } from './slash-menu.ts'
import { ukStats } from './stats.ts'
import { ukSubagent } from './subagent.ts'
import { ukTrajectory } from './trajectory.ts'
import { ukVoiceInput } from './voice-input.ts'
import { ukWorkMode } from './work-mode.ts'
import { ukWorkflowRun } from './workflow-run.ts'
import { ukWorkspace } from './workspace.ts'

/** One translated namespace: keys identical to the owner's English dictionary. */
export type UkDictionary = Readonly<Record<string, string>>

/** Ukrainian dictionaries by locale namespace. */
export const UK_DICTIONARIES: Readonly<Record<string, UkDictionary>> = {
  'account.notifications': ukAccountNotifications,
  'actionCards': ukActionCards,
  'agent-team': ukAgentTeam,
  'approval': ukApproval,
  'browserPermissions': ukBrowserPermissions,
  'chat': ukChat,
  'claude-code-mods': ukClaudeCodeMods,
  'command': ukCommand,
  'common': ukCommon,
  'connectors': ukConnectors,
  'contextMenu': ukContextMenu,
  'conversation': ukConversation,
  'cordis': ukCordis,
  'cotTranslation': ukCotTranslation,
  'creationRecommendations': ukCreationRecommendations,
  'cuaPermissions': ukCuaPermissions,
  'deliverables': ukDeliverables,
  'directory-browser': ukDirectoryBrowser,
  'documentHtml': ukDocumentHtml,
  'documentMarkdown': ukDocumentMarkdown,
  'entryCustomization': ukEntryCustomization,
  'feedback': ukFeedback,
  'fileActions': ukFileActions,
  'fileDrag': ukFileDrag,
  'forgePanel': ukForgePanel,
  'goal': ukGoal,
  'inspectorPanel': ukInspectorPanel,
  'job': ukJob,
  'im': ukIm,
  'liveshare': ukLiveshare,
  'messageQuotes': ukMessageQuotes,
  'model': ukModel,
  'open-in-app': ukOpenInApp,
  'permission.access': ukPermissionAccess,
  'plan': ukPlan,
  'pluginManager': ukPluginManager,
  'pluginMarket': ukPluginMarket,
  'pluginRecommendations': ukPluginRecommendations,
  'question': ukQuestion,
  'reference': ukReference,
  'schedule.catalog': ukScheduleCatalog,
  'schedule.manager': ukScheduleManager,
  'secretMask': ukSecretMask,
  'session-inspector': ukSessionInspector,
  'session-log-download': ukSessionLogDownload,
  'settings': ukSettings,
  'settings.account': ukSettingsAccount,
  'settings.agentLoop': ukSettingsAgentLoop,
  'settings.agentPreset': ukSettingsAgentPreset,
  'settings.freechat': ukSettingsFreechat,
  'settings.locale': ukSettingsLocale,
  'settings.models': ukSettingsModels,
  'settings.permission': ukSettingsPermission,
  'settings.pluginInventory': ukSettingsPluginInventory,
  'settings.plugins': ukSettingsPlugins,
  'settings.sessionLog': ukSettingsSessionLog,
  'settings.shell': ukSettingsShell,
  'settings.subagent': ukSettingsSubagent,
  'settings.theme': ukSettingsTheme,
  'settings.usage': ukSettingsUsage,
  'settings.webSearch': ukSettingsWebSearch,
  'shortcuts': ukShortcuts,
  'shortcuts.layout': ukShortcutsLayout,
  'sidebar': ukSidebar,
  'sidebarBrowser': ukSidebarBrowser,
  'sidebarCodePreview': ukSidebarCodePreview,
  'sidebarDocumentPreview': ukSidebarDocumentPreview,
  'sidebarExcel': ukSidebarExcel,
  'sidebarFiles': ukSidebarFiles,
  'sidebarImage': ukSidebarImage,
  'sidebarOffice': ukSidebarOffice,
  'sidebarPdf': ukSidebarPdf,
  'sidebarRight': ukSidebarRight,
  'sidebarTerminal': ukSidebarTerminal,
  'skill': ukSkill,
  'skills': ukSkills,
  'slash.menu': ukSlashMenu,
  'stats': ukStats,
  'subagent': ukSubagent,
  'trajectory': ukTrajectory,
  'voice-input': ukVoiceInput,
  'workMode': ukWorkMode,
  'workflowRun': ukWorkflowRun,
  'workspace': ukWorkspace,
}

import {
  isNativeSendFailureCode,
  type NativeSendFailureCode,
  nativeSendFailureCode,
  nativeSendFailureCodes,
} from './native-send-failure.js'

export { isNativeSendFailureCode, type NativeSendFailureCode, nativeSendFailureCode, nativeSendFailureCodes }

const ZH_NATIVE_SEND_FAILURES: Readonly<Record<NativeSendFailureCode, string>> = {
  'CX-SEND-INTENT':
    '未发出：无法识别或暂不支持当前入口的提交方式。请核对当前输入内容，改用常规发送入口。（CX-SEND-INTENT）',
  'CX-SEND-BUSY': '已有发送或切换正在进行，请稍候，无需重复点击。（CX-SEND-BUSY）',
  'CX-SEND-READ-TIMEOUT': '读取模型状态超时，请检查当前会话与模型服务状态后再试。（CX-SEND-READ-TIMEOUT）',
  'CX-SEND-CONFIG-TIMEOUT':
    '未发出：Codex Desktop 配置读取（config/read）超时无响应，暂无法核实模型配置。请稍候重试或重启 Codex Desktop。（CX-SEND-CONFIG-TIMEOUT）',
  'CX-SEND-PROJECTION': '路由或模型状态尚未就绪，请检查或刷新模型服务状态后再试。（CX-SEND-PROJECTION）',
  'CX-SEND-CONTROLS': '消息未发送，输入框当前的模型设置已不匹配或无法读取，请核对后重试。（CX-SEND-CONTROLS）',
  'CX-SEND-SCOPE': '当前会话或输入框已改变，请确认所在对话后再提交。（CX-SEND-SCOPE）',
  'CX-SEND-MODEL':
    '未发出：当前有效模型、推理强度或控件状态与本次提交不一致。请核对模型与推理强度设置后再提交。（CX-SEND-MODEL）',
  'CX-SEND-SYNC': '本地显示与运行时状态尚未同步一致，请核对当前模型选择或刷新状态后再试。（CX-SEND-SYNC）',
  'CX-SEND-ADMISSION':
    '未发出：本次发送凭证已过期，或与当前会话或模型上下文不再一致。请核对当前状态后再提交。（CX-SEND-ADMISSION）',
  'CX-SEND-EXACT-AUTH':
    '未发出：Host 未能将本次提交关联到当前会话的发送上下文。请按此错误码查看 Host 日志，或先检查当前会话与连接状态。（CX-SEND-EXACT-AUTH）',
  'CX-SEND-CONFIRM': '运行时切换待核对，结果尚未确认，请先检查会话状态，不要自动重发。（CX-SEND-CONFIRM）',
  'CX-SEND-SWITCH': '未发出：当前会话不支持所选切换。请选回原服务，或另开新对话使用目标服务。（CX-SEND-SWITCH）',
  'CX-SEND-UNKNOWN': '根据当前记录无法确认本次操作结果，请先核对当前会话状态，不要自动重试。（CX-SEND-UNKNOWN）',
  'CX-SEND-PROVIDER':
    '未发出：目标运行时或模型服务准备失败，当前输入未派发。请检查服务与运行时状态后再试。（CX-SEND-PROVIDER）',
  'CX-SEND-EXECUTION-STATE': '未发出：当前会话的执行设置状态待协调。（CX-SEND-EXECUTION-STATE）',
  'CX-SEND-IMAGE': '图片消息未发送；当前模型不支持图片，或暂时无法核实。请检查模型后重试。（CX-SEND-IMAGE）',
}

const EN_NATIVE_SEND_FAILURES: Readonly<Record<NativeSendFailureCode, string>> = {
  'CX-SEND-INTENT':
    'Not sent: the submission mode for this entry point could not be identified or is not supported. Check your current text and use the standard send entry. (CX-SEND-INTENT)',
  'CX-SEND-BUSY': 'Another send or switch is already in progress. Please wait without clicking again. (CX-SEND-BUSY)',
  'CX-SEND-READ-TIMEOUT':
    'Timed out reading model status. Check the current conversation and model service status before trying again. (CX-SEND-READ-TIMEOUT)',
  'CX-SEND-CONFIG-TIMEOUT':
    'Not sent: Codex Desktop config/read timed out and is unresponsive, so model configuration could not be verified. Wait a moment and retry, or restart Codex Desktop. (CX-SEND-CONFIG-TIMEOUT)',
  'CX-SEND-PROJECTION':
    'Routing or model state is not ready. Check or refresh model service status before trying again. (CX-SEND-PROJECTION)',
  'CX-SEND-CONTROLS':
    "Message not sent because the composer's current model settings no longer match or could not be read. Check the current settings and try again. (CX-SEND-CONTROLS)",
  'CX-SEND-SCOPE':
    'The active conversation or composer changed. Confirm you are in the intended chat before submitting. (CX-SEND-SCOPE)',
  'CX-SEND-MODEL':
    'Not sent: the effective model, reasoning effort, or control state did not match this submission. Verify the model and reasoning effort settings before submitting. (CX-SEND-MODEL)',
  'CX-SEND-SYNC':
    'Local selection is not in sync with the runtime state. Check the selected model or refresh status before trying again. (CX-SEND-SYNC)',
  'CX-SEND-ADMISSION':
    'Not sent: this send ticket expired or no longer matches the current conversation or model context. Check the current state before submitting. (CX-SEND-ADMISSION)',
  'CX-SEND-EXACT-AUTH':
    'Not sent: the Host could not correlate this submission with the current conversation send context. Check the Host log with this code or inspect the current conversation and connection status. (CX-SEND-EXACT-AUTH)',
  'CX-SEND-CONFIRM':
    'Runtime switch needs verification and its outcome is unconfirmed. Check the conversation state first and do not resend automatically. (CX-SEND-CONFIRM)',
  'CX-SEND-SWITCH':
    'Not sent: this conversation does not support the selected switch. Reselect the current service, or start a separate conversation for the target service. (CX-SEND-SWITCH)',
  'CX-SEND-UNKNOWN':
    'The outcome could not be confirmed from current records. Check the conversation state first and do not retry automatically. (CX-SEND-UNKNOWN)',
  'CX-SEND-PROVIDER':
    'Not sent: failed to prepare the target runtime or model service; your input was not dispatched. Check the service and runtime status before trying again. (CX-SEND-PROVIDER)',
  'CX-SEND-EXECUTION-STATE':
    'Not sent: execution settings state for this conversation needs reconciliation. (CX-SEND-EXECUTION-STATE)',
  'CX-SEND-IMAGE':
    'Image message not sent; the current model does not support images or could not be verified right now. Check the model and try again. (CX-SEND-IMAGE)',
}

export function modelProviderCopy(locale: string) {
  return locale.toLowerCase().startsWith('zh')
    ? {
      providers: '模型服务',
      official: 'Codex 官方',
      models: '模型',
      reasoningEffort: '思考强度',
      enableFastMode: '开启 Fast 模式',
      disableFastMode: '关闭 Fast 模式',
      reasoningEffortLabel: (effort?: string) =>
        ({
          none: '无',
          minimal: '最低',
          low: '轻度',
          medium: '中等',
          high: '高',
          xhigh: '超高',
          max: '最高',
          ultra: '极高',
        })[effort ?? ''] ?? effort ?? '选择强度',
      search: '搜索服务或模型',
      searchProviders: '搜索模型服务',
      searchModels: '搜索模型',
      clearSearch: '清空搜索',
      noProviderMatches: '没有匹配的模型服务',
      noMatches: '没有匹配的模型',
      refresh: '刷新',
      empty: '暂无可用的模型服务',
      emptyModels: '暂无可用模型',
      loading: '正在加载…',
      loadFailed: '加载失败，请重试',
      unavailable: '模型服务暂不可用',
      configReadTimeout:
        'Codex Desktop 配置读取（config/read）超时无响应，暂无法确认模型状态；请稍候重试或重启 Codex Desktop。',
      sourceUnavailable: '无法打开关联会话，请检查当前账号和对话状态。',
      choose: '选择模型',
      back: '返回服务列表',
      actions: '服务操作',
      unsupportedIntent: ZH_NATIVE_SEND_FAILURES['CX-SEND-INTENT'],
      submitRejected: ZH_NATIVE_SEND_FAILURES['CX-SEND-UNKNOWN'],
      switchUnsupported: ZH_NATIVE_SEND_FAILURES['CX-SEND-SWITCH'],
      switchReconciliation: ZH_NATIVE_SEND_FAILURES['CX-SEND-CONFIRM'],
      nativeSendFailures: ZH_NATIVE_SEND_FAILURES,
      switching: '正在切换模型服务…',
      accepted: '正在同步模型服务…',
      switched: '模型服务已切换',
      updated: '思考强度已更新',
      nextSend: '下次发送时使用',
      busy: '正在提交或同步选择，请稍候',
      failed: '切换未完成，请检查服务状态后重试',
      actionFailed: '操作未完成，请重试',
      active: '当前',
      unknown: '选择服务',
      defaultBadge: '默认',
      setDefault: '设为默认',
      currentDefault: '当前默认模型',
      pinModel: '置顶',
      unpinModel: '取消置顶',
      pinnedBadge: '已置顶',
      favoriteModel: '收藏',
      unfavoriteModel: '取消收藏',
      favoritedBadge: '已收藏',
      hideModel: '隐藏',
      unhideModel: '取消隐藏',
      hiddenBadge: '已隐藏',
      showHiddenModels: (count: number) => `显示已隐藏 (${count})`,
      hideHiddenModels: '收起已隐藏',
      allModelsHidden: '所有模型均已隐藏',
      copyModelId: (modelId: string) => `复制模型 ID ${modelId}`,
      copiedModelId: (modelId: string) => `已复制 ${modelId}`,
    }
    : {
      providers: 'Model services',
      official: 'Codex',
      models: 'Models',
      reasoningEffort: 'Reasoning effort',
      enableFastMode: 'Enable Fast mode',
      disableFastMode: 'Disable Fast mode',
      reasoningEffortLabel: (effort?: string) =>
        ({
          none: 'None',
          minimal: 'Minimal',
          low: 'Light',
          medium: 'Medium',
          high: 'High',
          xhigh: 'Extra High',
          max: 'Max',
          ultra: 'Ultra',
        })[effort ?? ''] ?? effort ?? 'Choose effort',
      search: 'Search services or models',
      searchProviders: 'Search model services',
      searchModels: 'Search models',
      clearSearch: 'Clear search',
      noProviderMatches: 'No matching model services',
      noMatches: 'No matching models',
      refresh: 'Refresh',
      empty: 'No model services available',
      emptyModels: 'No models available',
      loading: 'Loading…',
      loadFailed: 'Could not load. Try again.',
      unavailable: 'Model services unavailable',
      configReadTimeout:
        'Codex Desktop config/read timed out and is unresponsive, so model state could not be verified. Wait a moment and retry, or restart Codex Desktop.',
      sourceUnavailable: 'Could not open the related session. Check the current account and conversation state.',
      choose: 'Choose model',
      back: 'Back to providers',
      actions: 'Service actions',
      unsupportedIntent: EN_NATIVE_SEND_FAILURES['CX-SEND-INTENT'],
      submitRejected: EN_NATIVE_SEND_FAILURES['CX-SEND-UNKNOWN'],
      switchUnsupported: EN_NATIVE_SEND_FAILURES['CX-SEND-SWITCH'],
      switchReconciliation: EN_NATIVE_SEND_FAILURES['CX-SEND-CONFIRM'],
      nativeSendFailures: EN_NATIVE_SEND_FAILURES,
      switching: 'Switching model service…',
      accepted: 'Synchronizing model service…',
      switched: 'Model service switched',
      updated: 'Reasoning effort updated',
      nextSend: 'Use on next Send',
      busy: 'Submission or selection synchronization in progress',
      failed: 'Switch incomplete. Check the service and retry.',
      actionFailed: 'Action failed. Please retry.',
      active: 'Current',
      unknown: 'Choose provider',
      defaultBadge: 'Default',
      setDefault: 'Set as default',
      currentDefault: 'Current default model',
      pinModel: 'Pin',
      unpinModel: 'Unpin',
      pinnedBadge: 'Pinned',
      favoriteModel: 'Favorite',
      unfavoriteModel: 'Unfavorite',
      favoritedBadge: 'Favorited',
      hideModel: 'Hide',
      unhideModel: 'Unhide',
      hiddenBadge: 'Hidden',
      showHiddenModels: (count: number) => `Show hidden (${count})`,
      hideHiddenModels: 'Hide hidden models',
      allModelsHidden: 'All models are hidden',
      copyModelId: (modelId: string) => `Copy model ID ${modelId}`,
      copiedModelId: (modelId: string) => `Copied ${modelId}`,
    }
}

export function nativeSubmissionFeedback(copy: ReturnType<typeof modelProviderCopy>, reason?: unknown): string {
  return copy.nativeSendFailures[nativeSendFailureCode(reason)]
}

export function clearNativeSubmissionFeedback(
  copy: ReturnType<typeof modelProviderCopy>,
  current?: string | undefined,
): string | undefined {
  if (!current) return current
  const known = new Set<string>([
    ...Object.values(copy.nativeSendFailures),
    copy.unsupportedIntent,
    copy.submitRejected,
    copy.switchUnsupported,
    copy.switchReconciliation,
  ])
  return known.has(current) ? undefined : current
}

import type { CordisXLocaleCatalog } from './contracts.js'
import { HOST_CAPABILITY_RISK_ENTRIES } from './capability-risk-catalog.js'
import type { CordisXPermissionCapabilityV5 } from './permission-contracts.js'

export const CORDISX_PERMISSION_NAMESPACE = 'permission'

const ZH_AGENT_RUNTIME_NAMES: Partial<Record<CordisXPermissionCapabilityV5, string>> = Object.freeze({
  'agents.create': '创建 Agent',
  'agents.resume': '恢复 Agent',
  'agents.get': '查看 Agent',
  'agents.message.submit': '向 Agent 发送消息',
  'agents.message.cancel': '撤回 Agent 消息',
  'agents.cancel': '停止 Agent',
  'agents.live.subscribe': '订阅 Agent 实时状态',
  'sessions.get': '查看会话',
  'sessions.read': '读取会话内容',
  'sessions.subscribe': '订阅会话',
  'approvals.request': '发起审批',
  'approvals.answer': '处理审批',
})

const EN_UI_MESSAGES = Object.freeze({
  'agent-runtime.create-new-sessions': 'Allow this plugin to create new Agent Sessions.',
  'agent-runtime.approvals.answer': 'The plugin can approve or reject actions requested in this Session.',
  'permission.usage.available': 'Validated local Token usage is available with a generation-scoped grant.',
  'permission.usage.unavailable': 'The local usage bridge is unavailable.',
  'permission.usage.read.name': 'Read local usage totals',
  'permission.usage.read.description':
    'Read validated input and output Token totals observed in the current local profile.',
  'permission.usage.read.risk': 'The plugin can use aggregate local usage for its own features.',
  'permission.usage.read.limitation':
    'No messages, credentials, raw paths or account billing totals. This access lasts for the current plugin generation.',
  'permission.ui.extension-points.interact.name': 'Interact with visual extension points',
  'permission.ui.extension-points.interact.description':
    'Receive the declared pointer position, drag displacement and activation signals in the listed visual seats.',
  'permission.ui.extension-points.interact.risk':
    'The plugin can react to declared interactions while its visual is active.',
  'permission.ui.extension-points.interact.limitation':
    'Drag and activation apply only to local overlay hit regions. No input text, raw events, native handlers or native action control. Permission lasts for this plugin generation.',

  'dialog.install-title': 'Review permissions before installing',
  'dialog.update-title': 'Review permission changes',
  'dialog.enable-title': 'Review permissions before enabling',
  'dialog.runtime-title': 'Permission request',
  'dialog.plugin-source': 'Source',
  'dialog.plugin-trust': 'Trust',
  'dialog.trust.native': 'Built into the Host',
  'dialog.trust.configured': 'Configured source',
  'dialog.trust.unverified': 'Unverified source',
  'dialog.required': 'Required',
  'dialog.optional': 'Optional',
  'dialog.sensitivity.low': 'Low risk',
  'dialog.sensitivity.general': 'General access',
  'dialog.sensitivity.sensitive': 'Sensitive',
  'dialog.sensitivity.high-risk': 'High risk',
  'dialog.review-mode.batch-eligible': 'Batch review',
  'dialog.review-mode.explicit': 'Explicit review',
  'dialog.plugin-rationale': 'Plugin-provided explanation',
  'dialog.plugin-feature': 'Feature',
  'dialog.plugin-denied-behavior': 'If denied',
  'dialog.can-do': 'What it can do',
  'dialog.cannot-do': 'What it cannot do',
  'dialog.scope': 'Scope',
  'dialog.availability': 'Runtime availability',
  'dialog.availability.supported': 'Available',
  'dialog.availability.degraded': 'Degraded',
  'dialog.availability.unavailable': 'Unavailable now',
  'dialog.authorization-method': 'Authorization method',
  'dialog.decision.allow-once': 'Allow only this time',
  'dialog.decision.allow-persistent': 'Always allow',
  'dialog.decision.deny-once': 'Do not allow this time',
  'dialog.decision.deny-persistent': 'Always deny',
  'dialog.required-denied': 'The plugin will be blocked because this permission is required.',
  'dialog.optional-denied': 'The related feature will remain unavailable; the plugin can continue.',
  'dialog.technical-details': 'Technical details',
  'dialog.capability-id': 'Capability ID',
  'dialog.provider': 'Provider',
  'dialog.runtime-generation': 'Runtime generation',
  'dialog.module-generation': 'Plugin generation',
  'dialog.request-source': 'Request source',
  'dialog.cancel': 'Cancel',
  'dialog.confirm': 'Confirm',
  'dialog.manage-permissions': 'Manage plugin permissions',
})

const ZH_UI_MESSAGES = Object.freeze({
  'agent-runtime.create-new-sessions': '允许此插件新建 Agent 会话，不包含读取已有会话或批准操作。',
  'agent-runtime.approvals.answer': '插件可以批准或拒绝该会话请求执行的操作。',
  'permission.usage.available': '本地 Token 用量可用；允许后仅对当前插件实例授予读取权限。',
  'permission.usage.unavailable': '本地用量服务暂不可用。',
  'permission.usage.read.name': '读取本地用量汇总',
  'permission.usage.read.description': '读取当前本地配置档案内经过校验的输入与输出 Token 用量。',
  'permission.usage.read.risk': '插件可以使用本地用量汇总实现其功能。',
  'permission.usage.read.limitation': '不含消息、凭据、原始路径或账号账单；权限仅对当前插件版本实例有效。',
  'permission.ui.extension-points.interact.name': '与视觉点位交互',
  'permission.ui.extension-points.interact.description': '接收所列视觉点位内已声明的指针位置、拖拽位移和点击响应信号。',
  'permission.ui.extension-points.interact.risk': '插件可在视觉激活期间响应已声明的交互。',
  'permission.ui.extension-points.interact.limitation':
    '拖拽和点击响应仅适用于覆盖视觉的局部命中区域。不提供输入正文、原始事件、原生处理器或操作控制；授权仅在当前插件代次内有效。',

  'dialog.install-title': '安装前确认权限',
  'dialog.update-title': '确认权限变更',
  'dialog.enable-title': '启用前确认权限',
  'dialog.runtime-title': '权限请求',
  'dialog.plugin-source': '来源',
  'dialog.plugin-trust': '可信状态',
  'dialog.trust.native': '宿主内置',
  'dialog.trust.configured': '已配置来源',
  'dialog.trust.unverified': '未验证来源',
  'dialog.required': '必需',
  'dialog.optional': '可选',
  'dialog.sensitivity.low': '低风险',
  'dialog.sensitivity.general': '一般访问',
  'dialog.sensitivity.sensitive': '敏感',
  'dialog.sensitivity.high-risk': '高风险',
  'dialog.review-mode.batch-eligible': '批量确认',
  'dialog.review-mode.explicit': '单独确认',
  'dialog.plugin-rationale': '插件提供的说明',
  'dialog.plugin-feature': '用于功能',
  'dialog.plugin-denied-behavior': '拒绝后',
  'dialog.can-do': '可以做什么',
  'dialog.cannot-do': '不能做什么',
  'dialog.scope': '范围',
  'dialog.availability': '运行时可用性',
  'dialog.availability.supported': '可用',
  'dialog.availability.degraded': '部分可用',
  'dialog.availability.unavailable': '当前不可用',
  'dialog.authorization-method': '授权方式',
  'dialog.decision.allow-once': '仅此次允许',
  'dialog.decision.allow-persistent': '始终允许',
  'dialog.decision.deny-once': '本次不允许',
  'dialog.decision.deny-persistent': '始终拒绝',
  'dialog.required-denied': '这是必需权限；拒绝后插件会被阻止。',
  'dialog.optional-denied': '相关功能将不可用，插件其余功能仍可继续。',
  'dialog.technical-details': '技术详情',
  'dialog.capability-id': 'Capability ID',
  'dialog.provider': 'Provider',
  'dialog.runtime-generation': 'Runtime generation',
  'dialog.module-generation': '插件 generation',
  'dialog.request-source': '请求来源',
  'dialog.cancel': '取消',
  'dialog.confirm': '确认',
  'dialog.manage-permissions': '管理插件权限',
})

const ZH_PREFIXED_CAPABILITY_MESSAGES: Readonly<Record<string, string>> = Object.freeze({
  'permission.models.read.name': '读取可用模型',
  'permission.models.read.description': '列出允许范围内 Provider 提供的模型。',
  'permission.models.read.risk': '会暴露已配置模型的可用情况。',
  'permission.models.read.limitation': '不能读取会话或凭据。',
  'permission.tasks.catalog.read.name': '列出任务',
  'permission.tasks.catalog.read.description': '列出允许的 Provider 与工作区中的任务摘要。',
  'permission.tasks.catalog.read.risk': '可能看到任务标题和工作区元数据。',
  'permission.tasks.catalog.read.limitation': '不能读取任务正文。',
  'permission.tasks.content.read.name': '读取任务内容',
  'permission.tasks.content.read.description': '读取允许任务中的消息与结果。',
  'permission.tasks.content.read.risk': '任务内容可能含有私密或敏感文本。',
  'permission.tasks.content.read.limitation': '只能读取明确允许的任务。',
  'permission.tasks.create.name': '创建任务',
  'permission.tasks.create.description': '创建任务，并可提交首条消息。',
  'permission.tasks.create.risk': '初始任务内容会发送给所选 Provider。',
  'permission.tasks.create.limitation': 'Provider、模型与工作区仍由宿主校验。',
  'permission.tasks.control.name': '控制任务',
  'permission.tasks.control.description': '继续、分叉、归档、恢复或删除允许的任务。',
  'permission.tasks.control.risk': '破坏性操作可能移除或替换任务状态。',
  'permission.tasks.control.limitation': '每个目标与操作仍由宿主校验。',
  'permission.turns.submit.name': '提交 Turn',
  'permission.turns.submit.description': '向允许的任务发送新消息。',
  'permission.turns.submit.risk': '提交内容会发送给所选 Provider。',
  'permission.turns.submit.limitation': '只能向允许的任务发送。',
  'permission.turns.control.name': '控制活动 Turn',
  'permission.turns.control.description': 'Steer 或 interrupt 活动 Turn。',
  'permission.turns.control.risk': '可能改变或停止正在进行的工作。',
  'permission.turns.control.limitation': '只影响明确指定的 Turn。',
  'permission.turns.introduce.name': '请求成员自我介绍',
  'permission.turns.introduce.description': '请求允许的 Agent 任务介绍一个 Room 成员 run。',
  'permission.turns.introduce.risk': '结构化的自我介绍意图会发送给 Provider。',
  'permission.turns.introduce.limitation': '宿主将请求绑定到唯一成员 run 与任务。',
  'permission.approvals.decide.name': '决定 Agent 审批',
  'permission.approvals.decide.description': '批准、拒绝或取消允许的 Agent 任务中的待处理操作。',
  'permission.approvals.decide.risk': '批准可能授权外部操作或文件变更。',
  'permission.approvals.decide.limitation': '宿主将决定绑定到唯一待处理审批。',
  'permission.agent.events.read.name': '读取 Agent 事件',
  'permission.agent.events.read.description': '读取允许 Agent 会话的结构化事件。',
  'permission.agent.events.read.risk': '事件可能暴露任务活动和工具元数据。',
  'permission.agent.events.read.limitation': '不能访问原始 bridge 或文件系统。',
  'permission.agent.history.read.name': '读取 Agent 历史',
  'permission.agent.history.read.description': '读取脱敏后的 Agent 历史投影。',
  'permission.agent.history.read.risk': '历史活动可能包含敏感上下文。',
  'permission.agent.history.read.limitation': '原始存储与路径仍由宿主保密。',
  'permission.agent.messages.append.name': '追加 Agent 消息',
  'permission.agent.messages.append.description': '向允许的 Agent 会话追加带来源的内容。',
  'permission.agent.messages.append.risk': '新增内容可能影响后续模型输入。',
  'permission.agent.messages.append.limitation': '来源归属与顺序由宿主保留。',
  'permission.agent.steps.reject.name': '拒绝 Agent Step',
  'permission.agent.steps.reject.description': '在 Agent Step 继续前拒绝它。',
  'permission.agent.steps.reject.risk': '可能停止或改变 Agent 执行。',
  'permission.agent.steps.reject.limitation': '只能拒绝当前允许的 Step。',
  'permission.agent.messages.transform.name': '转换 Agent 消息',
  'permission.agent.messages.transform.description': '在模型使用前转换带来源的消息。',
  'permission.agent.messages.transform.risk': '可能实质改变模型输入。',
  'permission.agent.messages.transform.limitation': '原始顺序与来源归属仍由宿主控制。',
  'permission.agent.prompt.section.name': '添加 Prompt Section',
  'permission.agent.prompt.section.description': '向模型输入添加带来源的 Section。',
  'permission.agent.prompt.section.risk': '新增文本可能影响模型行为。',
  'permission.agent.prompt.section.limitation': '顺序与来源归属由宿主控制。',
  'permission.agent.prompt.context.name': '添加 Prompt Context',
  'permission.agent.prompt.context.description': '向模型输入添加带来源的 Context。',
  'permission.agent.prompt.context.risk': '新增上下文可能影响模型行为。',
  'permission.agent.prompt.context.limitation': '顺序与来源归属由宿主控制。',
  'permission.channel.accounts.read.name': '读取 Channel 账号',
  'permission.channel.accounts.read.description': '列出已配置 Channel 账号的描述信息。',
  'permission.channel.accounts.read.risk': '可能看到账号身份与就绪状态。',
  'permission.channel.accounts.read.limitation': '凭据和 secret reference 仍为私有。',
  'permission.channel.accounts.connect.name': '连接 Channel 账号',
  'permission.channel.accounts.connect.description': '启动由宿主管理的 Channel 账号连接。',
  'permission.channel.accounts.connect.risk': '外部账号可能开始接收事件。',
  'permission.channel.accounts.connect.limitation': '凭据和传输仍由宿主拥有。',
  'permission.channel.events.receive.name': '接收 Channel 事件',
  'permission.channel.events.receive.description': '接收允许 Channel 身份来源的事件。',
  'permission.channel.events.receive.risk': '事件可能包含私密的外部会话内容。',
  'permission.channel.events.receive.limitation': '宿主强制校验账号、租户和会话范围。',
  'permission.channel.events.subscribe.name': '订阅 Channel 事件',
  'permission.channel.events.subscribe.description': '持续订阅允许范围内的 Channel 事件。',
  'permission.channel.events.subscribe.risk': '订阅可能持续暴露外部活动。',
  'permission.channel.events.subscribe.limitation': '取消和连接生命周期由宿主拥有。',
  'permission.channel.messages.send.name': '发送 Channel 消息',
  'permission.channel.messages.send.description': '向外部 Channel 会话发送内容。',
  'permission.channel.messages.send.risk': '会以已连接账号执行外部操作。',
  'permission.channel.messages.send.limitation': '每个账号与会话都必须明确限定。',
  'permission.channel.bindings.read.name': '读取 Channel 绑定',
  'permission.channel.bindings.read.description': '读取 Channel 会话与 Platform 任务的映射。',
  'permission.channel.bindings.read.risk': '绑定会暴露跨系统身份关系。',
  'permission.channel.bindings.read.limitation': '不包含消息内容与凭据。',
  'permission.channel.bindings.write.name': '修改 Channel 绑定',
  'permission.channel.bindings.write.description': '创建或替换会话到任务的映射。',
  'permission.channel.bindings.write.risk': '错误绑定可能把后续消息路由到错误任务。',
  'permission.channel.bindings.write.limitation': '每个绑定的两端均由宿主校验。',
  'permission.channel.attachments.read.name': '读取 Channel 附件',
  'permission.channel.attachments.read.description': '读取允许 Channel 会话中的附件。',
  'permission.channel.attachments.read.risk': '附件可能包含私密文件或敏感数据。',
  'permission.channel.attachments.read.limitation': '只能读取宿主获取且在声明范围内的内容。',
  'permission.ui.extension-points.render.name': '渲染受控界面贡献',
  'permission.ui.extension-points.render.description': '在允许的宿主扩展点渲染结构化贡献。',
  'permission.ui.extension-points.render.risk': '贡献会改变宿主界面中的可见内容。',
  'permission.ui.extension-points.render.limitation': '不能访问原始 DOM selector、节点、脚本、样式或 bridge。',
  'permission.ui.host-dom.read.name': '读取受控宿主界面',
  'permission.ui.host-dom.read.description': '从允许的宿主界面根读取限量且脱敏的状态。',
  'permission.ui.host-dom.read.risk': '可能暴露可见的用户文本与界面状态。',
  'permission.ui.host-dom.read.limitation': '仅提供目录根、封闭操作、限量投影和不透明节点引用。',
  'permission.ui.host-dom.modify.name': '修改受控宿主界面',
  'permission.ui.host-dom.modify.description': '通过封闭且可回收的操作修改允许的宿主界面根。',
  'permission.ui.host-dom.modify.risk': '可能改变可见内容、安全属性、自有子项或焦点。',
  'permission.ui.host-dom.modify.limitation':
    '不提供原始 HTML、selector、样式、脚本、事件处理器、节点、回调或私有 bridge。',
})

const ZH_CAPABILITY_MESSAGES = Object.freeze(Object.fromEntries(HOST_CAPABILITY_RISK_ENTRIES.flatMap(entry => (
  Object.values(entry.presentation).map(message => [
    message.key,
    ZH_PREFIXED_CAPABILITY_MESSAGES[`permission.${message.key}`],
  ])
))))

const EN_CAPABILITY_MESSAGES = Object.freeze(Object.fromEntries(HOST_CAPABILITY_RISK_ENTRIES.flatMap(entry => [
  [entry.presentation.name.key, entry.presentation.name.fallback ?? entry.capability],
  [entry.presentation.description.key, entry.presentation.description.fallback ?? entry.capability],
  [entry.presentation.risk.key, entry.presentation.risk.fallback ?? entry.capability],
  [entry.presentation.limitation.key, entry.presentation.limitation.fallback ?? entry.capability],
])))

export const CORDISX_PERMISSION_LOCALE_CATALOGS: readonly CordisXLocaleCatalog[] = Object.freeze([
  Object.freeze({
    namespace: CORDISX_PERMISSION_NAMESPACE,
    locale: 'en',
    default: true,
    messages: Object.freeze({ ...EN_UI_MESSAGES, ...EN_CAPABILITY_MESSAGES }),
  }),
  Object.freeze({
    namespace: CORDISX_PERMISSION_NAMESPACE,
    locale: 'zh-CN',
    messages: Object.freeze({ ...ZH_UI_MESSAGES, ...ZH_CAPABILITY_MESSAGES }),
  }),
])

/** Resolve the Host-owned capability name from the same catalogs used by permission review. */
export function projectPermissionCapabilityName(
  capability: CordisXPermissionCapabilityV5 | 'ui.extension-points.interact' | 'usage.read',
  locale: string,
): string {
  if (new Intl.Locale(locale).language === 'zh' && capability in ZH_AGENT_RUNTIME_NAMES) {
    return ZH_AGENT_RUNTIME_NAMES[capability as CordisXPermissionCapabilityV5]!
  }
  if (capability === 'usage.read') {
    return new Intl.Locale(locale).language === 'zh'
      ? ZH_UI_MESSAGES['permission.usage.read.name']
      : EN_UI_MESSAGES['permission.usage.read.name']
  }
  if (capability === 'ui.extension-points.interact') {
    return new Intl.Locale(locale).language === 'zh'
      ? ZH_UI_MESSAGES['permission.ui.extension-points.interact.name']
      : EN_UI_MESSAGES['permission.ui.extension-points.interact.name']
  }
  const presentation = HOST_CAPABILITY_RISK_ENTRIES.find(entry => entry.capability === capability)?.presentation.name
  if (presentation === undefined) return capability
  const messages = new Intl.Locale(locale).language === 'zh' ? ZH_CAPABILITY_MESSAGES : EN_CAPABILITY_MESSAGES
  return messages[presentation.key] ?? presentation.fallback ?? capability
}

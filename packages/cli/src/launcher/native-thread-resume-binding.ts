import type {
  NativeSubmissionController,
  NativeSubmissionControllerOptions,
} from './native-submission-controller-contracts.js'
import {
  type ActiveBinding,
  bindingKey,
  type PreparedThreadResume,
  type SubmissionLease,
  validText,
} from './native-submission-records.js'

export async function completeNativeThreadResume(
  input: Parameters<NativeSubmissionController['completeThreadResume']>[0],
  ports: {
    resumes: Map<string, PreparedThreadResume>
    disposed(): boolean
    validateLease(lease: SubmissionLease): Promise<boolean>
    replaceBinding(binding: ActiveBinding): Promise<void>
  },
) {
  const { resumes: threadResumes, validateLease, replaceBinding } = ports
  const resume = threadResumes.get(input.resumeToken)
  if (resume === undefined || resume.threadId !== input.threadId) return false
  threadResumes.delete(resume.token)
  if (!input.succeeded || ports.disposed()) {
    await resume.credential.dispose()
    return !ports.disposed()
  }
  if (!await validateLease(resume.credential)) {
    await resume.credential.dispose()
    return false
  }
  if (input.createdThreadId !== undefined && !validText(input.createdThreadId, 512)) {
    await resume.credential.dispose()
    return false
  }
  await replaceBinding({ ...resume, threadId: input.createdThreadId ?? resume.threadId })
  return true
}

export async function validateNativeRemoteBinding(
  input: Parameters<NativeSubmissionController['validateRemoteBinding']>[0],
  ports: {
    bindings: Map<string, ActiveBinding>
    disposed(): boolean
    providerSource: NativeSubmissionControllerOptions['providerSource']
    validateLease(lease: SubmissionLease): Promise<boolean>
  },
) {
  const { bindings, validateLease } = ports
  const binding = bindings.get(input.threadId)
  if (
    ports.disposed() || ports.providerSource?.(input.providerId) !== 'remote' || !binding
    || binding.selection.providerId !== input.providerId || binding.selection.model !== input.model
    || !/^[0-9a-f]{64}$/u.test(input.serviceFingerprint)
    || binding.credential.serviceFingerprint !== input.serviceFingerprint
  ) return false
  return await validateLease(binding.credential) && !ports.disposed() && bindings.get(input.threadId) === binding
    && binding.credential.serviceFingerprint === input.serviceFingerprint
}

export async function releaseNativeThreadBinding(threadId: string, ports: {
  preparations: Map<AbortController, import('./native-submission-controller-contracts.js').NativeSubmissionScope>
  bindings: Map<string, ActiveBinding>
}) {
  const { preparations, bindings } = ports
  for (const [abort, owner] of preparations) if (owner.threadId === threadId) abort.abort()
  const key = bindingKey(threadId)
  const binding = bindings.get(key)
  if (binding === undefined) return
  bindings.delete(key)
  await binding.credential.dispose()
}

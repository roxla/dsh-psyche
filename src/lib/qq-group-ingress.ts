import { groupPartsText } from 'dsh-psyche-core'
import { groupMessageForCapture as prepareGroupMessage } from 'dsh-psyche-qq/business/qq-group-ingress'

export { groupRoomPolicies } from 'dsh-psyche-core'
export { groupCapturePolicies, resolveGroupCaptureMode } from 'dsh-psyche-qq/business/qq-group-ingress'

export function groupMessageForCapture(
  event: unknown, policies: Parameters<typeof prepareGroupMessage>[1], text: string, at: string, eventAt: string | null = null,
) {
  return prepareGroupMessage(event, policies, text, at, eventAt, groupPartsText)
}

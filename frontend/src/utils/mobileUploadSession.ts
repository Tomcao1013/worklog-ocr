import type { MobileUploadInfo, MobileUploadTokenResponse } from '../api/types'

export type MobileSession = MobileUploadTokenResponse & {
  qr: string
  date: string
  expires: number
  uploaded_count: number
  lastSeenVersion: number
  lastSeenLatestImageId: number
}

export function restoreMobileQrSession(session: MobileSession | null | undefined, submissionId: number | null, now: number) {
  return session && session.submission_id === submissionId && session.expires > now ? session : null
}

export function mobilePollStatus(session: MobileSession | null, hidden: boolean, now: number) {
  if (!session || !(session.expires > now)) return 'stop'
  return hidden ? 'pause' : 'poll'
}

export function mobileUploadRefresh(
  session: MobileSession,
  info: Pick<MobileUploadInfo, 'submission_id' | 'uploaded_count' | 'submission_version' | 'latest_image_id'>,
) {
  const { submission_id, uploaded_count } = info
  if (!submission_id) return null
  const changed = submission_id !== session.submission_id || uploaded_count !== session.uploaded_count ||
    (info.submission_version != null && info.submission_version > (session.lastSeenVersion ?? 0)) ||
    (info.latest_image_id != null && info.latest_image_id !== session.lastSeenLatestImageId)
  if (!changed) return null
  return {
    ...session, submission_id, uploaded_count,
    lastSeenVersion: info.submission_version ?? session.lastSeenVersion,
    lastSeenLatestImageId: info.latest_image_id ?? session.lastSeenLatestImageId,
  }
}

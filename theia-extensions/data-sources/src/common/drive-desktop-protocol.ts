export const DriveDesktopService = Symbol('DriveDesktopService')
export const DRIVE_DESKTOP_SERVICE_PATH = '/services/rockit-drive-desktop'

export type DriveDesktopInstallStatus = 'installed' | 'absent' | 'unknown' | 'unsupported'

/** A best-effort OS application registration check, never a cloud connection check. */
export interface DriveDesktopService {
  detectInstallation(): Promise<DriveDesktopInstallStatus>
  /** Existing local Drive folders that can be used as the picker's starting folder. */
  findMountedFolders(): Promise<string[]>
}
